import { calcAtrPct, calcStochastic, detectSRLevels, emaSeries } from "../indicators";
import { makeCloid, round, roundSize } from "../math";
import { btcTrendPenalty } from "../risk";
import {
  PAIR_BY_SYMBOL,
  type BboTick,
  type BtcTrend,
  type Candle,
  type OrderRequest,
  type SRGridLevelView,
  type SRGridParams,
  type SRGridSymbolView,
} from "../types";

interface ActiveGridCycle {
  side: 1 | -1; // +1 LONG, -1 SHORT
  openedTs: number;
  totalQty: number;
  avgEntry: number;
  ordersFilled: number;
  cycleFeesUsd: number;
  tpPrice: number;
  slPrice: number;
  ladder: SRGridLevelView[];
}

interface GridSymbolState {
  lastClosedBarTs: number;
  lastExitTs: number;
  active: ActiveGridCycle | null;
  view: SRGridSymbolView;
}

/**
 * Pure-TS port of Chonlakant/hype-lite-v2 `hype_bot.py` + `sr_detector.py` (without PyTorch/ViT bloat):
 * - 5m Local-Extrema S/R Clustering + Stochastic(14,3,3) + EMA20/50 + Symmetric BTC 1h Trend Filter
 * - Dynamic ATR step_scale (1.1x - 1.5x) for passive Maker ALO DCA grid
 * - Safe flat 1.0x sizing default (configurable up to Martingale multiplier for side-by-side testing)
 * - Dynamic Fee-Aware Take Profit: max(targetProfitUsd, feeProfitMultiplier * cumulativeFeesUsd)
 */
export class SRGridStrategy {
  private states = new Map<string, GridSymbolState>();

  reset() {
    this.states.clear();
  }

  private getState(symbol: string, maxOrders: number): GridSymbolState {
    let st = this.states.get(symbol);
    if (!st) {
      st = {
        lastClosedBarTs: 0,
        lastExitTs: 0,
        active: null,
        view: {
          symbol,
          barsLoaded: 0,
          mid: 0,
          atrPct: 0,
          stepScale: 1.1,
          stoK: 50,
          stoD: 50,
          nearestSupport: null,
          nearestResistance: null,
          srSignal: "NEUTRAL",
          confidence: 0,
          signal: "WAIT",
          reason: "Waiting for 5m candles...",
          activeSide: null,
          ordersFilled: 0,
          maxOrders,
          avgEntry: null,
          tpPrice: null,
          slPrice: null,
          cycleFeesUsd: 0,
          ladder: [],
        },
      };
      this.states.set(symbol, st);
    }
    return st;
  }

  onClosed5mCandles(
    symbol: string,
    candles: Candle[],
    params: SRGridParams,
    btcTrend: BtcTrend,
    atrMinPct: number,
    atrMaxPct: number,
    btcPenaltyPct: number,
    makerFeeBps: number,
    enabled: boolean,
    now = Date.now(),
  ): OrderRequest[] {
    if (!params.symbols.includes(symbol)) return [];
    const st = this.getState(symbol, params.maxOrders);

    if (candles.length < 55) {
      st.view.barsLoaded = candles.length;
      st.view.reason = `Need 55 closed 5m bars (have ${candles.length})`;
      return [];
    }

    const lastBar = candles[candles.length - 1];
    const isNewBar = lastBar.closeTime > st.lastClosedBarTs;
    const mid = lastBar.close;

    const atrPct = calcAtrPct(candles, 14);
    const stepScale = round(Math.max(1.1, Math.min(1.5, 1.1 + Math.max(0, atrPct - 0.5) * 0.2)), 2);
    const sto = calcStochastic(candles, 14, 3, 3);
    const sr = detectSRLevels(candles, 50, 0.01, 3);

    const closes = candles.map((c) => c.close);
    const ema20 = emaSeries(closes, 20);
    const ema50 = emaSeries(closes, 50);
    const bullishEma = ema20[ema20.length - 1] >= ema50[ema50.length - 1];

    const nearSup = sr.nearestSupport && sr.nearestSupport.distancePct <= 0.8;
    const nearRes = sr.nearestResistance && sr.nearestResistance.distancePct <= 0.8;
    const srSignal = nearSup ? "NEAR_SUPPORT" : nearRes ? "NEAR_RESISTANCE" : "MID_RANGE";

    // Compute clean pure-math directional confidence (0-100)
    let longScore = 35;
    let shortScore = 35;

    // Stochastic(14,3,3) oversold/overbought & crossover
    if (sto.k <= 28 && sto.k >= sto.prevK) longScore += 25;
    else if (sto.k <= 35 && sto.k > sto.d) longScore += 15;

    if (sto.k >= 72 && sto.k <= sto.prevK) shortScore += 25;
    else if (sto.k >= 65 && sto.k < sto.d) shortScore += 15;

    // S/R proximity confirmation (and penalty if trading directly into opposing S/R!)
    if (nearSup) {
      longScore += 22;
      shortScore -= 15;
    }
    if (nearRes) {
      shortScore += 22;
      longScore -= 15;
    }

    // EMA20/50 alignment
    if (bullishEma) longScore += 10;
    else shortScore += 10;

    // Symmetric BTC 1h Trend Filter (fixes hype-lite-v2's LONG-only asymmetry!)
    if (params.useBtcFilter) {
      longScore -= btcTrendPenalty("LONG", btcTrend, btcPenaltyPct);
      shortScore -= btcTrendPenalty("SHORT", btcTrend, btcPenaltyPct);
    }

    let signal: "LONG" | "SHORT" | "WAIT" = "WAIT";
    let confidence = Math.max(0, Math.round(Math.max(longScore, shortScore)));
    let reason = `Stoch ${sto.k}/${sto.d} · ${srSignal}`;

    if (params.useAtrBand && (atrPct < atrMinPct || atrPct > atrMaxPct)) {
      reason = `ATR ${atrPct.toFixed(2)}% outside [${atrMinPct}%, ${atrMaxPct}%]`;
    } else if (longScore >= params.minConfidence && longScore > shortScore) {
      signal = "LONG";
      confidence = Math.min(98, Math.round(longScore));
      reason = `LONG conf=${confidence}% (Stoch ${sto.k}, ${srSignal}, BTC=${btcTrend})`;
    } else if (shortScore >= params.minConfidence && shortScore > longScore) {
      signal = "SHORT";
      confidence = Math.min(98, Math.round(shortScore));
      reason = `SHORT conf=${confidence}% (Stoch ${sto.k}, ${srSignal}, BTC=${btcTrend})`;
    } else {
      reason = `Conf ${confidence}% < ${params.minConfidence}% (${srSignal}, BTC=${btcTrend})`;
    }

    st.view = {
      symbol,
      barsLoaded: candles.length,
      mid: round(mid, 5),
      atrPct,
      stepScale,
      stoK: sto.k,
      stoD: sto.d,
      nearestSupport: sr.nearestSupport?.price ?? null,
      nearestResistance: sr.nearestResistance?.price ?? null,
      srSignal,
      confidence,
      signal,
      reason,
      activeSide: st.active ? (st.active.side === 1 ? "LONG" : "SHORT") : null,
      ordersFilled: st.active?.ordersFilled ?? 0,
      maxOrders: params.maxOrders,
      avgEntry: st.active ? round(st.active.avgEntry, 5) : null,
      tpPrice: st.active ? round(st.active.tpPrice, 5) : null,
      slPrice: st.active ? round(st.active.slPrice, 5) : null,
      cycleFeesUsd: st.active ? round(st.active.cycleFeesUsd, 4) : 0,
      ladder: st.active ? st.active.ladder : [],
    };

    if (!isNewBar) return [];
    st.lastClosedBarTs = lastBar.closeTime;

    if (!enabled || st.active || signal === "WAIT") return [];
    if (st.lastExitTs > 0 && now - st.lastExitTs < params.cooldownSec * 1000) return [];

    const spec = PAIR_BY_SYMBOL.get(symbol);
    if (!spec || mid <= 0) return [];
    const baseSz = roundSize(params.initialSizeUsd / mid, spec.szDecimals);
    if (baseSz <= 0) return [];

    const sideNum: 1 | -1 = signal === "LONG" ? 1 : -1;

    // Build passive DCA grid levels (matches hype_bot.py _build_grid_orders with ATR step_scale)
    const ladder: SRGridLevelView[] = [];
    let curSize = baseSz;
    let curStepPct = params.priceDropPct;
    let cumDropPct = 0;

    for (let i = 0; i < params.maxOrders; i++) {
      const levelPx =
        i === 0 ? mid : round(mid * (1 - sideNum * (cumDropPct / 100)), 5);
      ladder.push({
        level: i + 1,
        price: levelPx,
        size: roundSize(curSize, spec.szDecimals),
        filled: i === 0,
      });
      cumDropPct += curStepPct;
      curStepPct *= stepScale;
      curSize *= params.sizeMultiplier;
    }

    const entryFee = (baseSz * mid * makerFeeBps) / 10_000;
    const cycle: ActiveGridCycle = {
      side: sideNum,
      openedTs: now,
      totalQty: baseSz,
      avgEntry: mid,
      ordersFilled: 1,
      cycleFeesUsd: entryFee,
      tpPrice: 0,
      slPrice: 0,
      ladder,
    };
    this.recalcTargets(cycle, params, makerFeeBps);
    st.active = cycle;
    this.syncCycleView(st);

    return [
      {
        cloid: makeCloid(),
        strategy: "sr_grid",
        symbol,
        venue: "hyperliquid_perp",
        leg: "perp",
        side: sideNum === 1 ? "buy" : "sell",
        orderType: "alo", // Maker-first entry!
        limitPx: mid,
        size: baseSz,
        edgeBps: round(confidence, 1),
        reason: `GRID_OPEN_${signal} #1/${params.maxOrders} (mult=${params.sizeMultiplier}x)`,
        submitTs: now,
      },
    ];
  }

  /**
   * Live tick handler: triggers Maker ALO DCA grid levels as price moves against us,
   * updates Dynamic Fee-Aware TP & SL, and executes TP / SL / Max-Hold exits.
   */
  onLiveTick(
    tick: BboTick,
    params: SRGridParams,
    makerFeeBps: number,
  ): OrderRequest[] {
    if (tick.venue !== "hyperliquid_perp") return [];
    const st = this.states.get(tick.symbol);
    if (!st?.active) return [];

    const c = st.active;
    st.view.mid = round(tick.mid, 5);
    const orders: OrderRequest[] = [];

    // 1. Check next unfilled DCA grid level
    const nextLevel = c.ladder.find((l) => !l.filled);
    if (nextLevel && nextLevel.size > 0) {
      const hitDca =
        (c.side === 1 && tick.mid <= nextLevel.price) ||
        (c.side === -1 && tick.mid >= nextLevel.price);

      if (hitDca) {
        nextLevel.filled = true;
        const fillPx = nextLevel.price;
        const newQty = c.totalQty + nextLevel.size;
        c.avgEntry = (c.avgEntry * c.totalQty + fillPx * nextLevel.size) / newQty;
        c.totalQty = round(newQty, 6);
        c.ordersFilled += 1;
        c.cycleFeesUsd += (nextLevel.size * fillPx * makerFeeBps) / 10_000;
        this.recalcTargets(c, params, makerFeeBps);
        this.syncCycleView(st);

        orders.push({
          cloid: makeCloid(),
          strategy: "sr_grid",
          symbol: tick.symbol,
          venue: "hyperliquid_perp",
          leg: "perp",
          side: c.side === 1 ? "buy" : "sell",
          orderType: "alo",
          limitPx: fillPx,
          size: nextLevel.size,
          edgeBps: 0,
          reason: `GRID_DCA #${c.ordersFilled}/${params.maxOrders} newAvg=${c.avgEntry.toFixed(4)}`,
          submitTs: tick.recvTs,
        });
        return orders;
      }
    }

    // 2. Check Dynamic Fee-Aware TP, Hard SL, or Max-Hold Timeout
    const hitTp =
      (c.side === 1 && tick.bid >= c.tpPrice) ||
      (c.side === -1 && tick.ask <= c.tpPrice);
    const hitSl =
      (c.side === 1 && tick.bid <= c.slPrice) ||
      (c.side === -1 && tick.ask >= c.slPrice);
    const hitTimeout = tick.recvTs - c.openedTs >= params.maxHoldHours * 3_600_000;

    if (hitTp || hitSl || hitTimeout) {
      const closeQty = c.totalQty;
      const closeSide = c.side === 1 ? "sell" : "buy";
      const exitPx = c.side === 1 ? tick.bid : tick.ask;
      const pnlBps = round(((exitPx - c.avgEntry) * c.side * 10_000) / c.avgEntry, 2);

      st.lastExitTs = tick.recvTs;
      st.active = null;
      this.syncCycleView(st);

      orders.push({
        cloid: makeCloid(),
        strategy: "sr_grid",
        symbol: tick.symbol,
        venue: "hyperliquid_perp",
        leg: "perp",
        side: closeSide,
        orderType: hitTp ? "alo" : "ioc", // Maker TP exit vs Taker SL emergency exit
        limitPx: hitTp ? exitPx : closeSide === "sell" ? tick.bid * 0.998 : tick.ask * 1.002,
        size: closeQty,
        edgeBps: pnlBps,
        reason: hitTp
          ? `GRID_TP_HIT (${c.ordersFilled} orders)`
          : hitSl
            ? `GRID_SL_HIT (${c.ordersFilled} orders)`
            : "GRID_MAX_HOLD_EXIT",
        submitTs: tick.recvTs,
        reduceOnly: true,
      });
    }

    return orders;
  }

  getViews(symbols: string[], maxOrders: number): SRGridSymbolView[] {
    return symbols.map((s) => this.getState(s, maxOrders).view);
  }

  private recalcTargets(c: ActiveGridCycle, params: SRGridParams, makerFeeBps: number) {
    // Estimated closing maker fee + cumulative entry fees
    const estExitFee = (c.totalQty * c.avgEntry * makerFeeBps) / 10_000;
    const totalEstFees = c.cycleFeesUsd + estExitFee;
    // Dynamic TP = max(targetProfitUsd, feeProfitMultiplier * totalEstFees)
    const desiredProfitUsd = Math.max(
      params.targetProfitUsd,
      params.feeProfitMultiplier * totalEstFees,
    );
    const pxMove = c.totalQty > 0 ? desiredProfitUsd / c.totalQty : 0;
    c.tpPrice = round(c.avgEntry + c.side * pxMove, 5);
    c.slPrice = round(c.avgEntry * (1 - (c.side * params.stopLossPct) / 100), 5);
  }

  private syncCycleView(st: GridSymbolState) {
    if (!st.active) {
      st.view.activeSide = null;
      st.view.ordersFilled = 0;
      st.view.avgEntry = null;
      st.view.tpPrice = null;
      st.view.slPrice = null;
      st.view.cycleFeesUsd = 0;
      st.view.ladder = [];
    } else {
      st.view.activeSide = st.active.side === 1 ? "LONG" : "SHORT";
      st.view.ordersFilled = st.active.ordersFilled;
      st.view.avgEntry = round(st.active.avgEntry, 5);
      st.view.tpPrice = round(st.active.tpPrice, 5);
      st.view.slPrice = round(st.active.slPrice, 5);
      st.view.cycleFeesUsd = round(st.active.cycleFeesUsd, 4);
      st.view.ladder = st.active.ladder.map((l) => ({ ...l }));
    }
  }
}
