import { round } from "./math";
import type { BtcTrend, Candle } from "./types";

export function emaSeries(values: number[], span: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (span + 1);
  const out = new Array<number>(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function atrSeries(candles: Candle[], period = 14): number[] {
  const n = candles.length;
  if (n === 0) return [];
  const tr = new Array<number>(n);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    tr[i] = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose),
    );
  }
  const atr = new Array<number>(n).fill(0);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += tr[i];
    if (i >= period) sum -= tr[i - period];
    atr[i] = i >= period - 1 ? sum / period : sum / (i + 1);
  }
  return atr;
}

export function calcAtrPct(candles: Candle[], period = 14): number {
  if (candles.length < period + 1) return 0;
  const atr = atrSeries(candles, period);
  const lastAtr = atr[atr.length - 1];
  const lastClose = candles[candles.length - 1].close;
  if (!lastClose) return 0;
  return round((lastAtr / lastClose) * 100, 3);
}

/**
 * Matches hype-lite-v2 trend_breakout.py ADX(14) calculation.
 */
export function calcAdx(candles: Candle[], period = 14): number {
  const n = candles.length;
  if (n < period * 2 + 1) return 0;

  const atr = atrSeries(candles, period);
  const pdm = new Array<number>(n).fill(0);
  const ndm = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upm = candles[i].high - candles[i - 1].high;
    const dnm = candles[i - 1].low - candles[i].low;
    if (upm > dnm && upm > 0) pdm[i] = upm;
    if (dnm > upm && dnm > 0) ndm[i] = dnm;
  }

  const dx = new Array<number>(n).fill(0);
  let sumPdm = 0;
  let sumNdm = 0;
  for (let i = 0; i < n; i++) {
    sumPdm += pdm[i];
    sumNdm += ndm[i];
    if (i >= period) {
      sumPdm -= pdm[i - period];
      sumNdm -= ndm[i - period];
    }
    if (i >= period - 1) {
      const denom = atr[i] + 1e-12;
      const pdi = (100 * (sumPdm / period)) / denom;
      const ndi = (100 * (sumNdm / period)) / denom;
      dx[i] = (100 * Math.abs(pdi - ndi)) / (pdi + ndi + 1e-12);
    }
  }

  let adxSum = 0;
  for (let i = n - period; i < n; i++) {
    adxSum += dx[i];
  }
  return round(adxSum / period, 2);
}

/**
 * Stochastic(14, 3, 3) matching hype_bot.py
 */
export function calcStochastic(
  candles: Candle[],
  kPeriod = 14,
  smoothK = 3,
  dPeriod = 3,
): { k: number; d: number; prevK: number; prevD: number } {
  const n = candles.length;
  if (n < kPeriod + smoothK + dPeriod) {
    return { k: 50, d: 50, prevK: 50, prevD: 50 };
  }

  const rawK: number[] = [];
  for (let i = kPeriod - 1; i < n; i++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      if (candles[j].low < lo) lo = candles[j].low;
      if (candles[j].high > hi) hi = candles[j].high;
    }
    const denom = hi - lo;
    rawK.push(denom > 1e-12 ? ((candles[i].close - lo) / denom) * 100 : 50);
  }

  const sma = (arr: number[], win: number): number[] => {
    const res: number[] = [];
    let s = 0;
    for (let i = 0; i < arr.length; i++) {
      s += arr[i];
      if (i >= win) s -= arr[i - win];
      if (i >= win - 1) res.push(s / win);
    }
    return res;
  };

  const kArr = sma(rawK, smoothK);
  const dArr = sma(kArr, dPeriod);
  const k = kArr[kArr.length - 1] ?? 50;
  const prevK = kArr[kArr.length - 2] ?? k;
  const d = dArr[dArr.length - 1] ?? 50;
  const prevD = dArr[dArr.length - 2] ?? d;
  return {
    k: round(k, 1),
    d: round(d, 1),
    prevK: round(prevK, 1),
    prevD: round(prevD, 1),
  };
}

export interface SRCluster {
  price: number;
  touches: number;
  distancePct: number;
}

/**
 * Pure-TS port of hype-lite-v2 sr_detector.py:
 * Finds local extrema (window=3) over last 50 bars and clusters levels within 1% tolerance.
 */
export function detectSRLevels(
  candles: Candle[],
  lookback = 50,
  tolerance = 0.01,
  window = 3,
): { nearestSupport: SRCluster | null; nearestResistance: SRCluster | null } {
  const slice = candles.slice(-lookback);
  if (slice.length < window * 2 + 2) {
    return { nearestSupport: null, nearestResistance: null };
  }
  const currentPx = slice[slice.length - 1].close;
  const lows = slice.map((c) => c.low);
  const highs = slice.map((c) => c.high);

  const localMins: number[] = [];
  const localMaxs: number[] = [];

  for (let i = window; i < slice.length - window; i++) {
    let isMin = true;
    let isMax = true;
    for (let j = 1; j <= window; j++) {
      if (lows[i] > lows[i - j] || lows[i] > lows[i + j]) isMin = false;
      if (highs[i] < highs[i - j] || highs[i] < highs[i + j]) isMax = false;
    }
    if (isMin) localMins.push(lows[i]);
    if (isMax) localMaxs.push(highs[i]);
  }

  const cluster = (vals: number[]): Array<{ price: number; touches: number }> => {
    const used = new Set<number>();
    const out: Array<{ price: number; touches: number }> = [];
    for (let i = 0; i < vals.length; i++) {
      if (used.has(i)) continue;
      used.add(i);
      const group = [vals[i]];
      for (let j = i + 1; j < vals.length; j++) {
        if (!used.has(j) && Math.abs(vals[j] - vals[i]) / vals[i] < tolerance) {
          used.add(j);
          group.push(vals[j]);
        }
      }
      const avg = group.reduce((a, b) => a + b, 0) / group.length;
      out.push({ price: avg, touches: group.length });
    }
    return out;
  };

  const supports = cluster(localMins)
    .filter((c) => c.price < currentPx)
    .map((c) => ({
      price: round(c.price, 5),
      touches: c.touches,
      distancePct: round(((currentPx - c.price) / currentPx) * 100, 2),
    }))
    .sort((a, b) => b.price - a.price);

  const resistances = cluster(localMaxs)
    .filter((c) => c.price > currentPx)
    .map((c) => ({
      price: round(c.price, 5),
      touches: c.touches,
      distancePct: round(((c.price - currentPx) / currentPx) * 100, 2),
    }))
    .sort((a, b) => a.price - b.price);

  return {
    nearestSupport: supports[0] ?? null,
    nearestResistance: resistances[0] ?? null,
  };
}

/**
 * Symmetric BTC 1h trend classifier (EMA20 vs EMA50 + 0.15% deadband)
 */
export function classifyBtcTrend(btc1hCandles: Candle[]): {
  trend: BtcTrend;
  ema20: number;
  ema50: number;
} {
  if (btc1hCandles.length < 55) {
    return { trend: "NEUTRAL", ema20: 0, ema50: 0 };
  }
  const closes = btc1hCandles.map((c) => c.close);
  const e20 = emaSeries(closes, 20);
  const e50 = emaSeries(closes, 50);
  const last20 = e20[e20.length - 1];
  const last50 = e50[e50.length - 1];
  const diffPct = ((last20 - last50) / last50) * 100;

  let trend: BtcTrend = "NEUTRAL";
  if (diffPct > 0.15) trend = "BULLISH";
  else if (diffPct < -0.15) trend = "BEARISH";

  return {
    trend,
    ema20: round(last20, 2),
    ema50: round(last50, 2),
  };
}
