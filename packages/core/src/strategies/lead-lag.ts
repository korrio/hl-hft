import { Ewma, bpsDiff, makeCloid, round, roundSize } from "../math";
import {
  PAIR_BY_SYMBOL,
  type BboTick,
  type LeadLagParams,
  type LeadLagSymbolView,
  type OrderRequest,
  type PositionSnapshot,
} from "../types";

interface SymbolState {
  bn?: BboTick;
  hl?: BboTick;
  basisEwma: Ewma;
  lastOrderTs: number;
  positionOpenedTs: number;
  history: number[];
}

export class LeadLagStrategy {
  private states = new Map<string, SymbolState>();

  reset() {
    this.states.clear();
  }

  private getState(symbol: string, alpha: number): SymbolState {
    let st = this.states.get(symbol);
    if (!st) {
      st = {
        basisEwma: new Ewma(alpha),
        lastOrderTs: 0,
        positionOpenedTs: 0,
        history: [],
      };
      this.states.set(symbol, st);
    } else {
      st.basisEwma.setAlpha(alpha);
    }
    return st;
  }

  onTick(
    tick: BboTick,
    params: LeadLagParams,
    takerFeeBps: number,
    makerFeeBps: number,
    position: PositionSnapshot | undefined,
    enabled: boolean,
  ): OrderRequest[] {
    if (tick.venue !== "binance_futures" && tick.venue !== "hyperliquid_perp") {
      return [];
    }
    if (!params.symbols.includes(tick.symbol)) return [];

    const st = this.getState(tick.symbol, params.ewmaAlpha);
    if (tick.venue === "binance_futures") {
      st.bn = tick;
    } else {
      st.hl = tick;
    }

    if (!st.bn || !st.hl) return [];

    const now = tick.recvTs;
    // Update EWMA basis whenever either side updates (hl_mid - bn_mid)
    const rawBasis = st.hl.mid - st.bn.mid;
    const basis = st.basisEwma.update(rawBasis);
    const fairHl = st.bn.mid + basis;

    const longEdgeBps = bpsDiff(fairHl, st.hl.ask);
    const shortEdgeBps = bpsDiff(st.hl.bid, fairHl);

    // Record strongest directional edge for UI sparklines
    const signedEdge =
      Math.abs(longEdgeBps) >= Math.abs(shortEdgeBps) ? longEdgeBps : -shortEdgeBps;
    st.history.push(round(signedEdge, 2));
    if (st.history.length > 48) st.history.shift();

    if (!enabled) return [];
    if (st.basisEwma.samples < params.minWarmupTicks) return [];

    const spec = PAIR_BY_SYMBOL.get(tick.symbol);
    if (!spec) return [];

    const posQty = position?.qty ?? 0;
    const posAvg = position?.avgEntry ?? 0;
    const posNotional = Math.abs(posQty * st.hl.mid);

    if (Math.abs(posQty) < 1e-12) {
      st.positionOpenedTs = 0;
    } else if (st.positionOpenedTs === 0) {
      st.positionOpenedTs = now;
    }

    // Respect per-symbol cooldown
    if (now - st.lastOrderTs < params.cooldownMs) return [];

    const orders: OrderRequest[] = [];

    // 1. Check Inventory Exit (Take-Profit, Stop-Loss, or Max-Hold Time Stop)
    if (Math.abs(posQty) > 0 && posAvg > 0) {
      const isLong = posQty > 0;
      const exitPx = isLong ? st.hl.bid : st.hl.ask;
      const pnlBps = isLong ? bpsDiff(exitPx, posAvg) : bpsDiff(posAvg, exitPx);
      const heldMs = st.positionOpenedTs > 0 ? now - st.positionOpenedTs : 0;

      const hitTp = pnlBps >= params.takeProfitBps;
      const hitSl = pnlBps <= -params.stopLossBps;
      const hitTime = heldMs >= params.maxHoldMs;

      if (hitTp || hitSl || hitTime) {
        const size = roundSize(Math.abs(posQty), spec.szDecimals);
        if (size > 0) {
          st.lastOrderTs = now;
          const reason = hitTp
            ? `TP +${pnlBps.toFixed(1)}bps`
            : hitSl
              ? `SL ${pnlBps.toFixed(1)}bps`
              : `TIME_STOP ${(heldMs / 1000).toFixed(0)}s`;
          orders.push({
            cloid: makeCloid(),
            strategy: "lead_lag",
            symbol: tick.symbol,
            venue: "hyperliquid_perp",
            leg: "perp",
            side: isLong ? "sell" : "buy",
            orderType: "ioc",
            limitPx: isLong ? st.hl.bid * 0.9995 : st.hl.ask * 1.0005,
            size,
            edgeBps: round(pnlBps, 2),
            reason,
            submitTs: now,
            reduceOnly: true,
          });
          return orders;
        }
      }
    }

    // 2. Entry Signal on Binance Lead Impulse
    // Trigger only on Binance updates (or fresh ticks) so we react to leader moves
    if (tick.venue !== "binance_futures") return [];

    const isMaker = params.executionStyle === "maker_alo";
    const feeThreshold = isMaker ? makerFeeBps : takerFeeBps;
    // Allow user minEdgeBps to act as net alpha buffer above half/full fee
    const triggerThreshold = isMaker
      ? params.minEdgeBps
      : params.minEdgeBps + feeThreshold * 0.5;

    const orderSize = roundSize(params.orderSizeUsd / st.hl.mid, spec.szDecimals);
    if (orderSize <= 0) return [];

    // Inventory skew penalty (discourage adding in same direction as existing inventory)
    const invRatio = Math.min(1, posNotional / Math.max(1, params.maxInventoryUsd));
    const longPenalty = posQty > 0 ? invRatio * 2.5 : 0;
    const shortPenalty = posQty < 0 ? invRatio * 2.5 : 0;

    if (longEdgeBps - longPenalty >= triggerThreshold && posNotional + params.orderSizeUsd <= params.maxInventoryUsd) {
      st.lastOrderTs = now;
      orders.push({
        cloid: makeCloid(),
        strategy: "lead_lag",
        symbol: tick.symbol,
        venue: "hyperliquid_perp",
        leg: "perp",
        side: "buy",
        orderType: isMaker ? "alo" : "ioc",
        // Maker joins best bid; Taker crosses ask with small slippage buffer
        limitPx: isMaker ? st.hl.bid : st.hl.ask * 1.0004,
        size: orderSize,
        edgeBps: round(longEdgeBps, 2),
        reason: `BN_LEAD_LONG +${longEdgeBps.toFixed(2)}bps`,
        submitTs: now,
      });
    } else if (
      shortEdgeBps - shortPenalty >= triggerThreshold &&
      posNotional + params.orderSizeUsd <= params.maxInventoryUsd
    ) {
      st.lastOrderTs = now;
      orders.push({
        cloid: makeCloid(),
        strategy: "lead_lag",
        symbol: tick.symbol,
        venue: "hyperliquid_perp",
        leg: "perp",
        side: "sell",
        orderType: isMaker ? "alo" : "ioc",
        limitPx: isMaker ? st.hl.ask : st.hl.bid * 0.9996,
        size: orderSize,
        edgeBps: round(shortEdgeBps, 2),
        reason: `BN_LEAD_SHORT +${shortEdgeBps.toFixed(2)}bps`,
        submitTs: now,
      });
    }

    return orders;
  }

  getViews(
    symbols: string[],
    positions: Map<string, PositionSnapshot>,
    now: number,
  ): LeadLagSymbolView[] {
    return symbols.map((symbol) => {
      const st = this.states.get(symbol);
      const pos = positions.get(`lead_lag:${symbol}:perp`);
      const bnMid = st?.bn?.mid ?? 0;
      const hlMid = st?.hl?.mid ?? 0;
      const ewmaBasis = st?.basisEwma.current ?? 0;
      const fairHl = bnMid > 0 ? bnMid + ewmaBasis : hlMid;
      const longEdge = st?.hl && bnMid > 0 ? bpsDiff(fairHl, st.hl.ask) : 0;
      const shortEdge = st?.hl && bnMid > 0 ? bpsDiff(st.hl.bid, fairHl) : 0;
      const rawSpread = bnMid > 0 && hlMid > 0 ? bpsDiff(hlMid, bnMid) : 0;

      return {
        symbol,
        bnBid: st?.bn?.bid ?? 0,
        bnAsk: st?.bn?.ask ?? 0,
        bnMid,
        hlBid: st?.hl?.bid ?? 0,
        hlAsk: st?.hl?.ask ?? 0,
        hlMid,
        rawSpreadBps: round(rawSpread, 2),
        ewmaBasis: round(ewmaBasis, 4),
        fairHlPx: round(fairHl, 4),
        longEdgeBps: round(longEdge, 2),
        shortEdgeBps: round(shortEdge, 2),
        warmupCount: st?.basisEwma.samples ?? 0,
        bnAgeMs: st?.bn ? Math.max(0, now - st.bn.recvTs) : -1,
        hlAgeMs: st?.hl ? Math.max(0, now - st.hl.recvTs) : -1,
        positionQty: round(pos?.qty ?? 0, 5),
        positionNotionalUsd: round(Math.abs((pos?.qty ?? 0) * hlMid), 2),
        history: st ? [...st.history] : [],
      };
    });
  }
}
