import { readFileSync } from "node:fs";
import {
  BasisCarryStrategy,
  DEFAULT_RUNTIME_CONFIG,
  LeadLagStrategy,
  RiskGuard,
  SimBroker,
  round,
  type RecordedEvent,
  type ReplayLatencyResult,
  type RuntimeConfig,
} from "@hl-hft/core";

export function runReplayFile(
  filePath: string,
  latenciesMs: number[] = [0, 40, 80, 150, 250],
  config: RuntimeConfig = DEFAULT_RUNTIME_CONFIG,
): ReplayLatencyResult[] {
  const raw = readFileSync(filePath, "utf8");
  const events: RecordedEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as RecordedEvent);
    } catch {
      // Skip partial last line if engine was stopped mid-write
    }
  }

  return latenciesMs.map((latencyMs) => simulateOnce(events, latencyMs, config));
}

function simulateOnce(
  events: RecordedEvent[],
  latencyMs: number,
  baseConfig: RuntimeConfig,
): ReplayLatencyResult {
  const cfg: RuntimeConfig = {
    ...baseConfig,
    killSwitch: false,
    globalRisk: {
      ...baseConfig.globalRisk,
      simulatedLatencyMs: latencyMs,
      maxFeedStaleMs: 60_000, // Relax stale check in offline replay gaps
    },
  };

  const leadLag = new LeadLagStrategy();
  const basis = new BasisCarryStrategy();
  const risk = new RiskGuard(cfg.globalRisk.rateLimitPerSec, events[0]?.data ? eventTs(events[0]) : 0);
  const broker = new SimBroker();

  const lastMidByVenueSymbol = new Map<string, number>();

  for (const ev of events) {
    if (ev.kind === "bbo") {
      const tick = ev.data;
      lastMidByVenueSymbol.set(`${tick.venue}:${tick.symbol}`, tick.mid);
      broker.onBookUpdate(tick, cfg.globalRisk);
      basis.onBbo(tick);

      const pos = broker.positions.get(`lead_lag:${tick.symbol}:perp`);
      const orders = leadLag.onTick(
        tick,
        cfg.leadLag,
        cfg.globalRisk.takerFeeBps,
        cfg.globalRisk.makerFeeBps,
        pos,
        cfg.leadLagEnabled,
      );

      for (const order of orders) {
        const mid = lastMidByVenueSymbol.get(`${order.venue}:${order.symbol}`) ?? order.limitPx;
        const decision = risk.evaluateOrder(order, {
          config: cfg,
          positions: broker.positions,
          midPx: mid,
          feedAgeMs: 0,
          netPnlUsd: broker.getNetPnlUsd(),
          now: tick.recvTs,
        });
        if (decision.ok) {
          broker.submitOrder(order, latencyMs);
        }
      }
    } else if (ev.kind === "funding") {
      const ctx = ev.data;
      broker.onFundingUpdate(ctx);
      const { orders } = basis.onFunding(
        ctx,
        cfg.basisCarry,
        cfg.globalRisk.takerFeeBps,
        cfg.globalRisk.spotTakerFeeBps,
        broker.positions,
        cfg.basisCarryEnabled,
      );
      for (const order of orders) {
        const mid =
          order.leg === "spot"
            ? ctx.spotMid || order.limitPx
            : ctx.perpMid || order.limitPx;
        const decision = risk.evaluateOrder(order, {
          config: cfg,
          positions: broker.positions,
          midPx: mid,
          feedAgeMs: 0,
          netPnlUsd: broker.getNetPnlUsd(),
          now: ctx.ts,
        });
        if (decision.ok) {
          broker.submitOrder(order, latencyMs);
        }
      }
    }
  }

  const lastTs = events.length > 0 ? eventTs(events[events.length - 1]) + latencyMs + 1 : Date.now();
  broker.flush(lastTs, cfg.globalRisk);

  const totals = broker.getTotals();
  const fills = broker.fills;
  const leadLagFills = fills.filter((f) => f.strategy === "lead_lag").length;
  const basisFills = fills.filter((f) => f.strategy === "basis_carry").length;

  const avg = (nums: number[]): number | null =>
    nums.length === 0 ? null : round(nums.reduce((a, b) => a + b, 0) / nums.length, 2);

  const m1 = fills.map((f) => f.markout1sBps).filter((v): v is number => typeof v === "number");
  const m5 = fills.map((f) => f.markout5sBps).filter((v): v is number => typeof v === "number");
  const m30 = fills.map((f) => f.markout30sBps).filter((v): v is number => typeof v === "number");
  const closingFills = fills.filter((f) => f.pnlUsd !== -f.feeUsd);
  const wins = closingFills.filter((f) => f.pnlUsd > 0).length;

  return {
    latencyMs,
    eventsProcessed: events.length,
    fillCount: fills.length,
    leadLagFills,
    basisFills,
    grossPnlUsd: round(totals.realizedPnl + totals.unrealizedPnl, 4),
    feesUsd: totals.totalFees,
    fundingPnlUsd: totals.fundingPnl,
    netPnlUsd: totals.netPnl,
    avgEdgeBps: avg(fills.map((f) => f.edgeBps)) ?? 0,
    avgMarkout1sBps: avg(m1),
    avgMarkout5sBps: avg(m5),
    avgMarkout30sBps: avg(m30),
    winRatePct: closingFills.length > 0 ? round((wins / closingFills.length) * 100, 1) : 0,
  };
}

function eventTs(ev: RecordedEvent): number {
  return ev.kind === "bbo" ? ev.data.recvTs : ev.data.ts;
}
