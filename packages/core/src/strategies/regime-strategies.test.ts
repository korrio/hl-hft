import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RUNTIME_CONFIG,
  DEFAULT_SR_GRID,
  DEFAULT_TREND_BREAKOUT,
  RiskGuard,
  SRGridStrategy,
  TrendBreakoutStrategy,
  btcTrendPenalty,
  detectSRLevels,
  type Candle,
} from "../index";

function makeUptrendCandles(count: number, startPx = 50): Candle[] {
  const out: Candle[] = [];
  let px = startPx;
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < count; i++) {
    // Gentle climb then sharp breakout on final bar
    const step = i === count - 1 ? 3.5 : 0.15;
    const open = px;
    const close = px + step;
    const high = Math.max(open, close) + 0.25;
    const low = Math.min(open, close) - 0.15;
    out.push({
      openTime: t0 + i * 3_600_000,
      closeTime: t0 + (i + 1) * 3_600_000 - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
    });
    px = close;
  }
  return out;
}

function makeBounceNearSupportCandles(count = 70): Candle[] {
  const out: Candle[] = [];
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < count; i++) {
    // Oscillate between 58 (support) and 62 (resistance), finishing with oversold bounce off 58.1
    let close = 60 + Math.sin(i / 4) * 2.0;
    if (i === count - 3) close = 58.3;
    if (i === count - 2) close = 58.05;
    if (i === count - 1) close = 58.2;
    const open = i === 0 ? close : out[i - 1].close;
    out.push({
      openTime: t0 + i * 300_000,
      closeTime: t0 + (i + 1) * 300_000 - 1,
      open,
      high: Math.max(open, close) + 0.35,
      low: Math.min(open, close) - 0.25,
      close,
      volume: 500,
    });
  }
  return out;
}

describe("Phase 2.5 Regime RiskGuard, TrendBreakout & SRGrid", () => {
  test("Symmetric BTC 1h trend filter penalizes both counter-trend LONG and SHORT", () => {
    expect(btcTrendPenalty("LONG", "BEARISH", 15)).toBe(15);
    expect(btcTrendPenalty("SHORT", "BULLISH", 15)).toBe(15);
    expect(btcTrendPenalty("LONG", "BULLISH", 15)).toBe(0);
    expect(btcTrendPenalty("SHORT", "BEARISH", 15)).toBe(0);
    expect(btcTrendPenalty("LONG", "NEUTRAL", 15)).toBe(0);
  });

  test("RiskGuard enforces Daily Loss % Stop, Peak Drawdown Circuit Breaker, and ATR Band", () => {
    const risk = new RiskGuard(18, 1_000);
    const sampleOrder = {
      cloid: "0x00000000000000000000000000000001",
      strategy: "sr_grid" as const,
      symbol: "HYPE",
      venue: "hyperliquid_perp" as const,
      leg: "perp" as const,
      side: "buy" as const,
      orderType: "alo" as const,
      limitPx: 60,
      size: 5,
      edgeBps: 70,
      reason: "test",
      submitTs: 1_000,
    };

    // Dead chop ATR too low
    const lowAtr = risk.evaluateOrder(sampleOrder, {
      config: DEFAULT_RUNTIME_CONFIG,
      positions: new Map(),
      midPx: 60,
      feedAgeMs: 10,
      netPnlUsd: 0,
      atrPct: 0.05,
      now: 1_000,
    });
    expect(lowAtr.ok).toBe(false);
    expect(lowAtr.code).toBe("ATR_TOO_LOW");

    // 3.5% daily loss triggers DAILY_LOSS_STOP (equity = 10000, loss = -350)
    const dailyStop = risk.evaluateOrder(sampleOrder, {
      config: DEFAULT_RUNTIME_CONFIG,
      positions: new Map(),
      midPx: 60,
      feedAgeMs: 10,
      netPnlUsd: -350,
      atrPct: 0.8,
      now: 2_000,
    });
    expect(dailyStop.ok).toBe(false);
    expect(dailyStop.code).toBe("DAILY_LOSS_STOP");

    // 5.5% drawdown triggers DRAWDOWN_CIRCUIT_BREAKER + kill switch
    const ddTrip = risk.evaluateOrder(sampleOrder, {
      config: DEFAULT_RUNTIME_CONFIG,
      positions: new Map(),
      midPx: 60,
      feedAgeMs: 10,
      netPnlUsd: -550,
      atrPct: 0.8,
      now: 3_000,
    });
    expect(ddTrip.ok).toBe(false);
    expect(ddTrip.code).toBe("DRAWDOWN_CIRCUIT_BREAKER");
    expect(ddTrip.triggerKillSwitch).toBe(true);
  });

  test("TrendBreakoutStrategy enters on 1h breakout and ratchets ATR trailing stop", () => {
    const strat = new TrendBreakoutStrategy();
    const bars = makeUptrendCandles(160, 50);
    const orders = strat.onClosedCandles("HYPE", bars, DEFAULT_TREND_BREAKOUT, true, 10_000);
    expect(orders.length).toBe(1);
    expect(orders[0].side).toBe("buy");
    expect(orders[0].strategy).toBe("trend_breakout");

    const viewBefore = strat.getViews(["HYPE"])[0];
    expect(viewBefore.activeSide).toBe("LONG");
    expect(viewBefore.trailingStopPx).not.toBeNull();
    const stop0 = viewBefore.trailingStopPx!;

    // Price rallies sharply -> trailing stop must ratchet UP
    const noExit = strat.onLiveTick(
      {
        venue: "hyperliquid_perp",
        symbol: "HYPE",
        bid: viewBefore.entryPx! + 10,
        bidSz: 10,
        ask: viewBefore.entryPx! + 10.02,
        askSz: 10,
        mid: viewBefore.entryPx! + 10.01,
        exchangeTs: 20_000,
        recvTs: 20_000,
      },
      DEFAULT_TREND_BREAKOUT,
    );
    expect(noExit.length).toBe(0);
    const stop1 = strat.getViews(["HYPE"])[0].trailingStopPx!;
    expect(stop1).toBeGreaterThan(stop0);

    // Price drops below trailing stop -> immediate reduceOnly stop-out
    const exitOrders = strat.onLiveTick(
      {
        venue: "hyperliquid_perp",
        symbol: "HYPE",
        bid: stop1 - 0.5,
        bidSz: 10,
        ask: stop1 - 0.48,
        askSz: 10,
        mid: stop1 - 0.49,
        exchangeTs: 30_000,
        recvTs: 30_000,
      },
      DEFAULT_TREND_BREAKOUT,
    );
    expect(exitOrders.length).toBe(1);
    expect(exitOrders[0].reduceOnly).toBe(true);
    expect(exitOrders[0].side).toBe("sell");
  });

  test("SRGridStrategy detects S/R, opens Maker ALO order, adds DCA, and shifts fee-aware TP", () => {
    const candles = makeBounceNearSupportCandles(70);
    const sr = detectSRLevels(candles);
    expect(sr.nearestSupport).not.toBeNull();
    expect(sr.nearestResistance).not.toBeNull();

    const strat = new SRGridStrategy();
    const orders = strat.onClosed5mCandles(
      "HYPE",
      candles,
      { ...DEFAULT_SR_GRID, minConfidence: 55, sizeMultiplier: 1.0 },
      "BULLISH",
      0.1,
      5.0,
      15.0,
      1.5,
      true,
      50_000,
    );

    expect(orders.length).toBe(1);
    expect(orders[0].orderType).toBe("alo");
    expect(orders[0].side).toBe("buy");

    const v1 = strat.getViews(["HYPE"], 4)[0];
    expect(v1.ordersFilled).toBe(1);
    expect(v1.ladder.length).toBe(4);
    const level2Px = v1.ladder[1].price;
    const tpBefore = v1.tpPrice!;

    // Price dips to DCA level #2 -> triggers Maker ALO DCA & shifts TP lower
    const dcaOrders = strat.onLiveTick(
      {
        venue: "hyperliquid_perp",
        symbol: "HYPE",
        bid: level2Px - 0.01,
        bidSz: 10,
        ask: level2Px,
        askSz: 10,
        mid: level2Px - 0.005,
        exchangeTs: 60_000,
        recvTs: 60_000,
      },
      DEFAULT_SR_GRID,
      1.5,
    );
    expect(dcaOrders.length).toBe(1);
    expect(dcaOrders[0].orderType).toBe("alo");
    const v2 = strat.getViews(["HYPE"], 4)[0];
    expect(v2.ordersFilled).toBe(2);
    expect(v2.tpPrice!).toBeLessThan(tpBefore);

    // Price rebounds to dynamic TP -> closes full cycle
    const tpOrders = strat.onLiveTick(
      {
        venue: "hyperliquid_perp",
        symbol: "HYPE",
        bid: v2.tpPrice! + 0.05,
        bidSz: 10,
        ask: v2.tpPrice! + 0.06,
        askSz: 10,
        mid: v2.tpPrice! + 0.055,
        exchangeTs: 70_000,
        recvTs: 70_000,
      },
      DEFAULT_SR_GRID,
      1.5,
    );
    expect(tpOrders.length).toBe(1);
    expect(tpOrders[0].reduceOnly).toBe(true);
    expect(tpOrders[0].orderType).toBe("alo");
  });
});
