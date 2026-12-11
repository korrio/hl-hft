import { bpsDiff, round } from "./math";
import type {
  BboTick,
  FillEvent,
  FundingCtx,
  GlobalRiskParams,
  MarkoutUpdate,
  OrderRequest,
  PositionSnapshot,
} from "./types";

interface PendingOrder {
  req: OrderRequest;
  activateTs: number;
  resting: boolean;
}

interface PendingMarkout {
  fillId: string;
  symbol: string;
  venue: "hyperliquid_perp" | "hyperliquid_spot";
  side: "buy" | "sell";
  fillPx: number;
  fillTs: number;
  done1s: boolean;
  done5s: boolean;
  done30s: boolean;
}

export interface BrokerCallbacks {
  onFill?: (fill: FillEvent) => void;
  onMarkout?: (update: MarkoutUpdate) => void;
}

export class SimBroker {
  private books = new Map<string, BboTick>(); // `${venue}:${symbol}`
  private pendingOrders: PendingOrder[] = [];
  private markouts: PendingMarkout[] = [];
  public readonly positions = new Map<string, PositionSnapshot>();
  public readonly fills: FillEvent[] = [];
  public totalFeesUsd = 0;
  public totalFundingPnlUsd = 0;
  public totalRealizedPnlUsd = 0;
  private lastFundingTs = new Map<string, number>();

  constructor(private callbacks: BrokerCallbacks = {}) {}

  reset() {
    this.pendingOrders = [];
    this.markouts = [];
    this.positions.clear();
    this.fills.length = 0;
    this.totalFeesUsd = 0;
    this.totalFundingPnlUsd = 0;
    this.totalRealizedPnlUsd = 0;
    this.lastFundingTs.clear();
  }

  get openOrderCount(): number {
    return this.pendingOrders.length;
  }

  cancelAll(): number {
    const n = this.pendingOrders.length;
    this.pendingOrders = [];
    return n;
  }

  submitOrder(req: OrderRequest, latencyMs: number) {
    this.pendingOrders.push({
      req,
      activateTs: req.submitTs + Math.max(0, latencyMs),
      resting: false,
    });
  }

  onBookUpdate(tick: BboTick, fees: Pick<GlobalRiskParams, "makerFeeBps" | "takerFeeBps" | "spotTakerFeeBps">) {
    if (tick.venue !== "hyperliquid_perp" && tick.venue !== "hyperliquid_spot") return;

    const bookKey = `${tick.venue}:${tick.symbol}`;
    this.books.set(bookKey, tick);

    // Update mark price & unrealized PnL on matching positions
    for (const pos of this.positions.values()) {
      if (pos.venue === tick.venue && pos.symbol === tick.symbol) {
        pos.markPx = tick.mid;
        pos.unrealizedPnl = round((tick.mid - pos.avgEntry) * pos.qty, 4);
        pos.updatedAt = tick.recvTs;
      }
    }

    // Evaluate any in-flight or resting orders ready at tick.recvTs
    this.processOrders(tick.recvTs, fees);

    // Evaluate pending post-fill markouts (+1s, +5s, +30s)
    this.processMarkouts(tick);
  }

  onFundingUpdate(ctx: FundingCtx) {
    // Pro-rate hourly funding based on elapsed time since last funding tick
    const prevTs = this.lastFundingTs.get(ctx.symbol);
    this.lastFundingTs.set(ctx.symbol, ctx.ts);
    if (!prevTs || ctx.ts <= prevTs) return;

    const elapsedHours = Math.min(1, (ctx.ts - prevTs) / 3_600_000);
    for (const pos of this.positions.values()) {
      if (pos.leg === "perp" && pos.symbol === ctx.symbol && Math.abs(pos.qty) > 0) {
        // Short perp (qty < 0) receives positive funding: -qty * markPx * funding1h * elapsedHours
        const payment = -pos.qty * ctx.markPx * ctx.funding1h * elapsedHours;
        pos.fundingPnl = round(pos.fundingPnl + payment, 5);
        pos.updatedAt = ctx.ts;
        this.totalFundingPnlUsd = round(this.totalFundingPnlUsd + payment, 5);
      }
    }
  }

  flush(now: number, fees: Pick<GlobalRiskParams, "makerFeeBps" | "takerFeeBps" | "spotTakerFeeBps">) {
    this.processOrders(now, fees);
  }

  getNetPnlUsd(): number {
    let unrealized = 0;
    for (const pos of this.positions.values()) {
      unrealized += pos.unrealizedPnl;
    }
    return round(
      this.totalRealizedPnlUsd + unrealized + this.totalFundingPnlUsd - this.totalFeesUsd,
      4,
    );
  }

  getTotals() {
    let unrealizedPnl = 0;
    let grossNotionalUsd = 0;
    for (const pos of this.positions.values()) {
      unrealizedPnl += pos.unrealizedPnl;
      grossNotionalUsd += Math.abs(pos.qty * pos.markPx);
    }
    const netPnl =
      this.totalRealizedPnlUsd + unrealizedPnl + this.totalFundingPnlUsd - this.totalFeesUsd;
    return {
      realizedPnl: round(this.totalRealizedPnlUsd, 4),
      unrealizedPnl: round(unrealizedPnl, 4),
      fundingPnl: round(this.totalFundingPnlUsd, 4),
      totalFees: round(this.totalFeesUsd, 4),
      netPnl: round(netPnl, 4),
      grossNotionalUsd: round(grossNotionalUsd, 2),
    };
  }

  private processOrders(
    now: number,
    fees: Pick<GlobalRiskParams, "makerFeeBps" | "takerFeeBps" | "spotTakerFeeBps">,
  ) {
    const stillPending: PendingOrder[] = [];

    for (const item of this.pendingOrders) {
      if (now < item.activateTs) {
        stillPending.push(item);
        continue;
      }

      const book = this.books.get(`${item.req.venue}:${item.req.symbol}`);
      if (!book) {
        // Drop IOC if no book; keep ALO waiting
        if (item.req.orderType === "alo") stillPending.push(item);
        continue;
      }

      const { req } = item;

      if (req.orderType === "ioc") {
        // IOC executes immediately against current top-of-book at arrival time
        const crossed =
          (req.side === "buy" && req.limitPx >= book.ask) ||
          (req.side === "sell" && req.limitPx <= book.bid);
        if (crossed) {
          const fillPx = req.side === "buy" ? book.ask : book.bid;
          const feeBps =
            req.venue === "hyperliquid_spot" ? fees.spotTakerFeeBps : fees.takerFeeBps;
          this.executeFill(req, fillPx, feeBps, now);
        }
        // Unfilled IOC cancels immediately
      } else {
        // ALO (Post-Only): if immediately crosses on arrival, cancel (post-only reject)
        if (!item.resting) {
          const immediatelyCrosses =
            (req.side === "buy" && req.limitPx >= book.ask) ||
            (req.side === "sell" && req.limitPx <= book.bid);
          if (immediatelyCrosses) {
            continue; // Post-only rejected
          }
          item.resting = true;
          stillPending.push(item);
        } else {
          // Resting ALO fills if opposite side trades through our limit price
          const passiveFilled =
            (req.side === "buy" && book.ask <= req.limitPx) ||
            (req.side === "sell" && book.bid >= req.limitPx);
          if (passiveFilled) {
            this.executeFill(req, req.limitPx, fees.makerFeeBps, now);
          } else if (now - req.submitTs < 15_000) {
            // Auto-expire resting maker quotes after 15s
            stillPending.push(item);
          }
        }
      }
    }

    this.pendingOrders = stillPending;
  }

  private executeFill(req: OrderRequest, fillPx: number, feeBps: number, fillTs: number) {
    const notionalUsd = Math.abs(req.size * fillPx);
    const feeUsd = round((notionalUsd * feeBps) / 10_000, 5);
    this.totalFeesUsd = round(this.totalFeesUsd + feeUsd, 5);

    const posKey = `${req.strategy}:${req.symbol}:${req.leg}`;
    let pos = this.positions.get(posKey);
    if (!pos) {
      pos = {
        key: posKey,
        strategy: req.strategy,
        symbol: req.symbol,
        venue: req.venue,
        leg: req.leg,
        qty: 0,
        avgEntry: 0,
        markPx: fillPx,
        unrealizedPnl: 0,
        realizedPnl: 0,
        fundingPnl: 0,
        updatedAt: fillTs,
      };
      this.positions.set(posKey, pos);
    }

    const signedQty = req.side === "buy" ? req.size : -req.size;
    let realizedDelta = 0;

    if (pos.qty === 0 || Math.sign(pos.qty) === Math.sign(signedQty)) {
      // Adding to position
      const newQty = pos.qty + signedQty;
      pos.avgEntry =
        Math.abs(newQty) > 0
          ? (Math.abs(pos.qty) * pos.avgEntry + Math.abs(signedQty) * fillPx) / Math.abs(newQty)
          : 0;
      pos.qty = round(newQty, 6);
    } else {
      // Closing or flipping position
      const closedQty = Math.min(Math.abs(pos.qty), Math.abs(signedQty));
      realizedDelta =
        pos.qty > 0 ? (fillPx - pos.avgEntry) * closedQty : (pos.avgEntry - fillPx) * closedQty;
      pos.realizedPnl = round(pos.realizedPnl + realizedDelta, 4);
      this.totalRealizedPnlUsd = round(this.totalRealizedPnlUsd + realizedDelta, 4);

      const remaining = pos.qty + signedQty;
      if (Math.abs(remaining) < 1e-9) {
        pos.qty = 0;
        pos.avgEntry = 0;
      } else {
        if (Math.sign(remaining) !== Math.sign(pos.qty)) {
          pos.avgEntry = fillPx;
        }
        pos.qty = round(remaining, 6);
      }
    }

    pos.markPx = fillPx;
    pos.unrealizedPnl = pos.qty !== 0 ? round((fillPx - pos.avgEntry) * pos.qty, 4) : 0;
    pos.updatedAt = fillTs;

    const fill: FillEvent = {
      id: `fl_${fillTs}_${Math.random().toString(36).slice(2, 8)}`,
      cloid: req.cloid,
      strategy: req.strategy,
      symbol: req.symbol,
      venue: req.venue,
      leg: req.leg,
      side: req.side,
      orderType: req.orderType,
      price: fillPx,
      size: req.size,
      notionalUsd: round(notionalUsd, 2),
      feeUsd,
      edgeBps: req.edgeBps,
      latencyMs: round(Math.max(0, fillTs - req.submitTs), 1),
      pnlUsd: round(realizedDelta - feeUsd, 4),
      ts: fillTs,
      markout1sBps: null,
      markout5sBps: null,
      markout30sBps: null,
    };

    this.fills.push(fill);
    if (this.fills.length > 500) this.fills.shift();

    this.markouts.push({
      fillId: fill.id,
      symbol: req.symbol,
      venue: req.venue,
      side: req.side,
      fillPx,
      fillTs,
      done1s: false,
      done5s: false,
      done30s: false,
    });

    this.callbacks.onFill?.(fill);
  }

  private processMarkouts(tick: BboTick) {
    const remaining: PendingMarkout[] = [];
    for (const m of this.markouts) {
      if (m.venue !== tick.venue || m.symbol !== tick.symbol) {
        remaining.push(m);
        continue;
      }

      const elapsed = tick.recvTs - m.fillTs;
      const calcBps = () => {
        const raw = bpsDiff(tick.mid, m.fillPx);
        return round(m.side === "buy" ? raw : -raw, 2);
      };

      const targetFill = this.fills.find((f) => f.id === m.fillId);

      if (!m.done1s && elapsed >= 1_000) {
        m.done1s = true;
        const bps = calcBps();
        if (targetFill) targetFill.markout1sBps = bps;
        this.callbacks.onMarkout?.({ fillId: m.fillId, horizon: "1s", markoutBps: bps });
      }
      if (!m.done5s && elapsed >= 5_000) {
        m.done5s = true;
        const bps = calcBps();
        if (targetFill) targetFill.markout5sBps = bps;
        this.callbacks.onMarkout?.({ fillId: m.fillId, horizon: "5s", markoutBps: bps });
      }
      if (!m.done30s && elapsed >= 30_000) {
        m.done30s = true;
        const bps = calcBps();
        if (targetFill) targetFill.markout30sBps = bps;
        this.callbacks.onMarkout?.({ fillId: m.fillId, horizon: "30s", markoutBps: bps });
      }

      if (!m.done30s) remaining.push(m);
    }
    this.markouts = remaining;
  }
}
