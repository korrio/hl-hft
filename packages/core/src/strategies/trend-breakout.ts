import { atrSeries, calcAdx, emaSeries } from "../indicators";
import { makeCloid, round, roundSize } from "../math";
import {
  PAIR_BY_SYMBOL,
  type BboTick,
  type Candle,
  type OrderRequest,
  type TrendBreakoutParams,
  type TrendBreakoutSymbolView,
} from "../types";

interface ActiveBreakoutPos {
  side: 1 | -1; // +1 LONG, -1 SHORT
  entryPx: number;
  size: number;
  atr0: number;
  trailingStopPx: number;
  extremePx: number;
  openedTs: number;
}

interface BreakoutSymbolState {
  lastClosedBarTs: number;
  cooldownBarsLeft: number;
  active: ActiveBreakoutPos | null;
  view: TrendBreakoutSymbolView;
}

/**
 * Pure-TS port of Chonlakant/hype-lite-v2 `bot/src/trend_breakout.py`:
 * 1h Trend-Breakout with EMA20/EMA100 + slope + ADX >= 20 + 20-bar Donchian breakout,
 * initial stop = 2.0 * ATR, ratcheting trailing stop = 3.0 * ATR behind extreme price,
 * zero DCA / zero Martingale, asymmetric cooldown after win vs loss.
 */
export class TrendBreakoutStrategy {
  private states = new Map<string, BreakoutSymbolState>();

  reset() {
    this.states.clear();
  }

  private getState(symbol: string): BreakoutSymbolState {
    let st = this.states.get(symbol);
    if (!st) {
      st = {
        lastClosedBarTs: 0,
        cooldownBarsLeft: 0,
        active: null,
        view: {
          symbol,
          barsLoaded: 0,
          close: 0,
          emaFast: 0,
          emaSlow: 0,
          slopeDir: "FLAT",
          adx: 0,
          atr: 0,
          priorHigh: 0,
          priorLow: 0,
          signal: "WAIT",
          reason: "Waiting for 1h candles...",
          activeSide: null,
          entryPx: null,
          trailingStopPx: null,
          extremePx: null,
        },
      };
      this.states.set(symbol, st);
    }
    return st;
  }

  onClosedCandles(
    symbol: string,
    closedCandles: Candle[],
    params: TrendBreakoutParams,
    enabled: boolean,
    now = Date.now(),
  ): OrderRequest[] {
    if (!params.symbols.includes(symbol)) return [];
    const st = this.getState(symbol);
    const minBars = Math.max(params.emaSlow + params.slopeBars + 5, 120);

    if (closedCandles.length < minBars) {
      st.view.barsLoaded = closedCandles.length;
      st.view.reason = `Need ${minBars} closed 1h bars (have ${closedCandles.length})`;
      return [];
    }

    const lastBar = closedCandles[closedCandles.length - 1];
    const isNewBar = lastBar.closeTime > st.lastClosedBarTs;

    const closes = closedCandles.map((c) => c.close);
    const ef = emaSeries(closes, params.emaFast);
    const es = emaSeries(closes, params.emaSlow);
    const atrArr = atrSeries(closedCandles, 14);
    const adx = calcAdx(closedCandles, 14);

    const lastIdx = closedCandles.length - 1;
    const emaFast = ef[lastIdx];
    const emaSlow = es[lastIdx];
    const slope = emaSlow - es[lastIdx - params.slopeBars];
    const atr = atrArr[lastIdx];
    const close = lastBar.close;

    const priorSlice = closedCandles.slice(lastIdx - params.lookback, lastIdx);
    const priorHigh = Math.max(...priorSlice.map((c) => c.high));
    const priorLow = Math.min(...priorSlice.map((c) => c.low));

    let signal: "LONG" | "SHORT" | "WAIT" = "WAIT";
    let reason = "No breakout";

    if (!(atr > 0) || adx < params.adxMin) {
      reason = `ADX ${adx.toFixed(1)} < ${params.adxMin} (weak trend)`;
    } else if (emaFast > emaSlow && slope > 0 && close > priorHigh) {
      signal = "LONG";
      reason = `LONG breakout > ${priorHigh.toFixed(4)} (ADX ${adx.toFixed(1)})`;
    } else if (emaFast < emaSlow && slope < 0 && close < priorLow) {
      signal = "SHORT";
      reason = `SHORT breakdown < ${priorLow.toFixed(4)} (ADX ${adx.toFixed(1)})`;
    } else {
      reason = `Range [${priorLow.toFixed(3)}, ${priorHigh.toFixed(3)}] · ADX ${adx.toFixed(1)}`;
    }

    st.view = {
      symbol,
      barsLoaded: closedCandles.length,
      close: round(close, 5),
      emaFast: round(emaFast, 5),
      emaSlow: round(emaSlow, 5),
      slopeDir: slope > 0 ? "UP" : slope < 0 ? "DOWN" : "FLAT",
      adx,
      atr: round(atr, 5),
      priorHigh: round(priorHigh, 5),
      priorLow: round(priorLow, 5),
      signal,
      reason,
      activeSide: st.active ? (st.active.side === 1 ? "LONG" : "SHORT") : null,
      entryPx: st.active ? round(st.active.entryPx, 5) : null,
      trailingStopPx: st.active ? round(st.active.trailingStopPx, 5) : null,
      extremePx: st.active ? round(st.active.extremePx, 5) : null,
    };

    if (!isNewBar) return [];
    st.lastClosedBarTs = lastBar.closeTime;

    const orders: OrderRequest[] = [];

    // 1. Update trailing stop on active position using closed bar H/L
    if (st.active) {
      this.ratchetTrail(st.active, lastBar.high, lastBar.low, params.trailAtr);
      st.view.trailingStopPx = round(st.active.trailingStopPx, 5);
      st.view.extremePx = round(st.active.extremePx, 5);
      return orders;
    }

    // 2. Cooldown tick-down
    if (st.cooldownBarsLeft > 0) {
      st.cooldownBarsLeft -= 1;
      st.view.reason = `Cooldown (${st.cooldownBarsLeft} bars left)`;
      return orders;
    }

    // 3. Enter on breakout signal
    if (!enabled || signal === "WAIT") return orders;

    const spec = PAIR_BY_SYMBOL.get(symbol);
    if (!spec || close <= 0) return orders;
    const size = roundSize(params.orderSizeUsd / close, spec.szDecimals);
    if (size <= 0) return orders;

    const sideNum: 1 | -1 = signal === "LONG" ? 1 : -1;
    st.active = {
      side: sideNum,
      entryPx: close,
      size,
      atr0: atr,
      trailingStopPx: close - sideNum * params.slAtr * atr,
      extremePx: close,
      openedTs: now,
    };
    st.view.activeSide = signal;
    st.view.entryPx = round(close, 5);
    st.view.trailingStopPx = round(st.active.trailingStopPx, 5);
    st.view.extremePx = round(close, 5);

    orders.push({
      cloid: makeCloid(),
      strategy: "trend_breakout",
      symbol,
      venue: "hyperliquid_perp",
      leg: "perp",
      side: signal === "LONG" ? "buy" : "sell",
      orderType: "ioc",
      limitPx: signal === "LONG" ? close * 1.0015 : close * 0.9985,
      size,
      edgeBps: round((atr / close) * 10_000, 1),
      reason,
      submitTs: now,
    });

    return orders;
  }

  /**
   * Real-time tick evaluation: ratchets trailing stop smoothly and fires stop exit immediately
   * when live Hyperliquid BBO crosses the trailing stop (no waiting for next 1h bar!).
   */
  onLiveTick(tick: BboTick, params: TrendBreakoutParams): OrderRequest[] {
    if (tick.venue !== "hyperliquid_perp") return [];
    const st = this.states.get(tick.symbol);
    if (!st?.active) return [];

    const pos = st.active;
    this.ratchetTrail(pos, tick.mid, tick.mid, params.trailAtr);
    st.view.trailingStopPx = round(pos.trailingStopPx, 5);
    st.view.extremePx = round(pos.extremePx, 5);

    const stoppedOut =
      (pos.side === 1 && tick.bid <= pos.trailingStopPx) ||
      (pos.side === -1 && tick.ask >= pos.trailingStopPx);

    if (!stoppedOut) return [];

    const exitPx = pos.side === 1 ? tick.bid : tick.ask;
    const pnlSign = (exitPx - pos.entryPx) * pos.side;
    st.cooldownBarsLeft = pnlSign < 0 ? params.cooldownLossBars : params.cooldownWinBars;
    st.active = null;
    st.view.activeSide = null;
    st.view.entryPx = null;
    st.view.trailingStopPx = null;
    st.view.extremePx = null;

    return [
      {
        cloid: makeCloid(),
        strategy: "trend_breakout",
        symbol: tick.symbol,
        venue: "hyperliquid_perp",
        leg: "perp",
        side: pos.side === 1 ? "sell" : "buy",
        orderType: "ioc",
        limitPx: pos.side === 1 ? tick.bid * 0.9985 : tick.ask * 1.0015,
        size: pos.size,
        edgeBps: round(((exitPx - pos.entryPx) * pos.side * 10_000) / pos.entryPx, 2),
        reason: pnlSign >= 0 ? "TRAIL_STOP_WIN" : "ATR_STOP_LOSS",
        submitTs: tick.recvTs,
        reduceOnly: true,
      },
    ];
  }

  getViews(symbols: string[]): TrendBreakoutSymbolView[] {
    return symbols.map((s) => this.getState(s).view);
  }

  private ratchetTrail(pos: ActiveBreakoutPos, highPx: number, lowPx: number, trailAtr: number) {
    if (pos.side === 1) {
      if (highPx > pos.extremePx) pos.extremePx = highPx;
      const nextStop = pos.extremePx - trailAtr * pos.atr0;
      if (nextStop > pos.trailingStopPx) pos.trailingStopPx = nextStop;
    } else {
      if (lowPx < pos.extremePx) pos.extremePx = lowPx;
      const nextStop = pos.extremePx + trailAtr * pos.atr0;
      if (nextStop < pos.trailingStopPx) pos.trailingStopPx = nextStop;
    }
  }
}
