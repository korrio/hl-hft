import { bpsDiff } from "./math";
import type { OrderRequest, PositionSnapshot, RiskEventRecord, RuntimeConfig } from "./types";

export class RateLimiter {
  private tokens: number;
  private lastRefillTs: number;

  constructor(private ratePerSec: number, now = Date.now()) {
    this.tokens = ratePerSec;
    this.lastRefillTs = now;
  }

  setRate(ratePerSec: number) {
    this.ratePerSec = Math.max(1, ratePerSec);
    this.tokens = Math.min(this.tokens, this.ratePerSec);
  }

  tryConsume(cost = 1, now = Date.now()): boolean {
    this.refill(now);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  remaining(now = Date.now()): number {
    this.refill(now);
    return Math.floor(this.tokens);
  }

  private refill(now: number) {
    const dtSec = Math.max(0, (now - this.lastRefillTs) / 1000);
    if (dtSec > 0) {
      this.tokens = Math.min(this.ratePerSec, this.tokens + dtSec * this.ratePerSec);
      this.lastRefillTs = now;
    }
  }
}

export interface RiskCheckContext {
  config: RuntimeConfig;
  positions: Map<string, PositionSnapshot>;
  midPx: number;
  feedAgeMs: number;
  netPnlUsd: number;
  now: number;
}

export interface RiskDecision {
  ok: boolean;
  code?: string;
  reason?: string;
  triggerKillSwitch?: boolean;
}

export class RiskGuard {
  public readonly rateLimiter: RateLimiter;
  private peakPnlUsd = 0;

  constructor(ratePerSec = 18, now = Date.now()) {
    this.rateLimiter = new RateLimiter(ratePerSec, now);
  }

  reset(now = Date.now()) {
    this.peakPnlUsd = 0;
    this.rateLimiter.setRate(18);
    void now;
  }

  evaluateOrder(order: OrderRequest, ctx: RiskCheckContext): RiskDecision {
    const { config, positions, midPx, feedAgeMs, netPnlUsd, now } = ctx;
    const gr = config.globalRisk;

    if (config.killSwitch) {
      return { ok: false, code: "KILL_SWITCH_ACTIVE", reason: "Global kill switch is engaged" };
    }

    if (order.strategy === "lead_lag" && !config.leadLagEnabled) {
      return { ok: false, code: "STRATEGY_DISABLED", reason: "Lead-Lag strategy is paused" };
    }

    if (order.strategy === "basis_carry" && !config.basisCarryEnabled) {
      return { ok: false, code: "STRATEGY_DISABLED", reason: "Basis Carry strategy is paused" };
    }

    // Track intraday drawdown from peak
    if (netPnlUsd > this.peakPnlUsd) this.peakPnlUsd = netPnlUsd;
    const drawdown = this.peakPnlUsd - netPnlUsd;
    if (drawdown >= gr.maxDailyDrawdownUsd && !order.reduceOnly) {
      return {
        ok: false,
        code: "MAX_DRAWDOWN_BREACH",
        reason: `Drawdown $${drawdown.toFixed(2)} exceeded limit $${gr.maxDailyDrawdownUsd}`,
        triggerKillSwitch: true,
      };
    }

    // Stale feed protection
    if (feedAgeMs > gr.maxFeedStaleMs && !order.reduceOnly) {
      return {
        ok: false,
        code: "STALE_FEED",
        reason: `Market feed age ${Math.round(feedAgeMs)}ms > ${gr.maxFeedStaleMs}ms`,
      };
    }

    // Price collar protection (fat-finger guard)
    const devBps = Math.abs(bpsDiff(order.limitPx, midPx));
    if (midPx > 0 && devBps > gr.priceCollarBps) {
      return {
        ok: false,
        code: "PRICE_COLLAR",
        reason: `Limit px deviation ${devBps.toFixed(1)} bps > collar ${gr.priceCollarBps} bps`,
      };
    }

    const orderNotional = Math.abs(order.size * order.limitPx);
    if (orderNotional <= 0) {
      return { ok: false, code: "ZERO_SIZE", reason: "Order notional must be positive" };
    }

    if (!order.reduceOnly) {
      if (orderNotional > gr.maxSingleOrderUsd) {
        return {
          ok: false,
          code: "MAX_ORDER_SIZE",
          reason: `Order $${orderNotional.toFixed(0)} > max $${gr.maxSingleOrderUsd}`,
        };
      }

      // Compute post-trade symbol notional and total gross notional
      let totalGross = 0;
      let symbolGross = 0;
      const targetKey = `${order.strategy}:${order.symbol}:${order.leg}`;
      const signedDelta = order.side === "buy" ? order.size : -order.size;

      for (const pos of positions.values()) {
        const nextQty = pos.key === targetKey ? pos.qty + signedDelta : pos.qty;
        const ntl = Math.abs(nextQty * (pos.markPx || midPx));
        totalGross += ntl;
        if (pos.symbol === order.symbol) symbolGross += ntl;
      }
      if (!positions.has(targetKey)) {
        totalGross += orderNotional;
        symbolGross += orderNotional;
      }

      if (symbolGross > gr.maxSymbolNotionalUsd) {
        return {
          ok: false,
          code: "MAX_SYMBOL_NOTIONAL",
          reason: `${order.symbol} notional $${symbolGross.toFixed(0)} > $${gr.maxSymbolNotionalUsd}`,
        };
      }

      if (totalGross > gr.maxTotalNotionalUsd) {
        return {
          ok: false,
          code: "MAX_TOTAL_NOTIONAL",
          reason: `Total gross notional $${totalGross.toFixed(0)} > $${gr.maxTotalNotionalUsd}`,
        };
      }
    }

    this.rateLimiter.setRate(gr.rateLimitPerSec);
    if (!this.rateLimiter.tryConsume(1, now)) {
      return {
        ok: false,
        code: "RATE_LIMIT",
        reason: `Rate limit bucket exhausted (${gr.rateLimitPerSec}/s)`,
      };
    }

    return { ok: true };
  }
}

export function createRiskEvent(
  severity: RiskEventRecord["severity"],
  source: string,
  code: string,
  message: string,
  meta: Record<string, unknown> = {},
  ts = Date.now(),
): RiskEventRecord {
  return {
    id: `re_${ts}_${Math.random().toString(36).slice(2, 8)}`,
    severity,
    source,
    code,
    message,
    meta,
    ts,
  };
}
