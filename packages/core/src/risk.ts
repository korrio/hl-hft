import { bpsDiff, round } from "./math";
import type {
  BtcTrend,
  OrderRequest,
  PositionSnapshot,
  RiskEventRecord,
  RuntimeConfig,
} from "./types";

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
  atrPct?: number | null;
  btcTrend?: BtcTrend;
  now: number;
}

export interface RiskDecision {
  ok: boolean;
  code?: string;
  reason?: string;
  triggerKillSwitch?: boolean;
}

/**
 * Symmetric BTC 1h trend filter (fixes hype-lite-v2's LONG-only asymmetry):
 * Penalizes LONG entries when BTC 1h is BEARISH and SHORT entries when BTC 1h is BULLISH.
 */
export function btcTrendPenalty(
  direction: "LONG" | "SHORT",
  btcTrend: BtcTrend,
  penaltyPct = 15.0,
): number {
  if (direction === "LONG" && btcTrend === "BEARISH") return penaltyPct;
  if (direction === "SHORT" && btcTrend === "BULLISH") return penaltyPct;
  return 0;
}

export class RiskGuard {
  public readonly rateLimiter: RateLimiter;
  private peakEquityUsd = 0;
  private dailyStartEquityUsd = 0;
  private currentDayKey = "";
  private dailyStopActive = false;
  private emergencyStopActive = false;
  private lastDailyLossPct = 0;
  private lastDrawdownPct = 0;

  constructor(ratePerSec = 18, now = Date.now()) {
    this.rateLimiter = new RateLimiter(ratePerSec, now);
  }

  reset(now = Date.now()) {
    this.peakEquityUsd = 0;
    this.dailyStartEquityUsd = 0;
    this.currentDayKey = "";
    this.dailyStopActive = false;
    this.emergencyStopActive = false;
    this.lastDailyLossPct = 0;
    this.lastDrawdownPct = 0;
    this.rateLimiter.setRate(18);
    void now;
  }

  getCircuitStatus() {
    return {
      dailyLossPct: round(this.lastDailyLossPct, 3),
      drawdownPct: round(this.lastDrawdownPct, 3),
      dailyStopActive: this.dailyStopActive,
      emergencyStopActive: this.emergencyStopActive,
    };
  }

  updateEquityMetrics(startingEquityUsd: number, netPnlUsd: number, now: number) {
    const equity = Math.max(1, startingEquityUsd + netPnlUsd);
    const dayKey = new Date(now).toISOString().slice(0, 10);

    if (dayKey !== this.currentDayKey || this.dailyStartEquityUsd <= 0) {
      this.currentDayKey = dayKey;
      this.dailyStartEquityUsd = equity;
      this.dailyStopActive = false;
    }

    if (equity > this.peakEquityUsd) {
      this.peakEquityUsd = equity;
    }

    this.lastDrawdownPct =
      this.peakEquityUsd > 0 ? Math.max(0, ((this.peakEquityUsd - equity) / this.peakEquityUsd) * 100) : 0;
    this.lastDailyLossPct =
      this.dailyStartEquityUsd > 0
        ? Math.max(0, ((this.dailyStartEquityUsd - equity) / this.dailyStartEquityUsd) * 100)
        : 0;
  }

  evaluateOrder(order: OrderRequest, ctx: RiskCheckContext): RiskDecision {
    const { config, positions, midPx, feedAgeMs, netPnlUsd, atrPct, now } = ctx;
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
    if (order.strategy === "trend_breakout" && !config.trendBreakoutEnabled) {
      return { ok: false, code: "STRATEGY_DISABLED", reason: "Trend Breakout strategy is paused" };
    }
    if (order.strategy === "sr_grid" && !config.srGridEnabled) {
      return { ok: false, code: "STRATEGY_DISABLED", reason: "S/R Grid strategy is paused" };
    }

    // Update equity % drawdown & daily loss circuit breakers
    this.updateEquityMetrics(gr.startingEquityUsd, netPnlUsd, now);

    if (!order.reduceOnly) {
      // 1. Peak-to-trough % circuit breaker (default 5%)
      if (this.emergencyStopActive || this.lastDrawdownPct >= gr.drawdownLimitPct) {
        this.emergencyStopActive = true;
        return {
          ok: false,
          code: "DRAWDOWN_CIRCUIT_BREAKER",
          reason: `Peak drawdown ${this.lastDrawdownPct.toFixed(2)}% >= ${gr.drawdownLimitPct}% circuit limit`,
          triggerKillSwitch: true,
        };
      }

      // 2. Daily loss % stop (default 3%)
      if (this.dailyStopActive || this.lastDailyLossPct >= gr.dailyLossLimitPct) {
        this.dailyStopActive = true;
        return {
          ok: false,
          code: "DAILY_LOSS_STOP",
          reason: `Daily loss ${this.lastDailyLossPct.toFixed(2)}% >= ${gr.dailyLossLimitPct}% daily cap`,
        };
      }

      // 3. Dollar drawdown breaker
      const dollarDd = Math.max(0, this.peakEquityUsd - (gr.startingEquityUsd + netPnlUsd));
      if (dollarDd >= gr.maxDailyDrawdownUsd) {
        return {
          ok: false,
          code: "MAX_DRAWDOWN_BREACH",
          reason: `Drawdown $${dollarDd.toFixed(2)} exceeded limit $${gr.maxDailyDrawdownUsd}`,
          triggerKillSwitch: true,
        };
      }

      // 4. Optional ATR volatility band guard (protects directional entries against dead chop & spikes)
      if (
        typeof atrPct === "number" &&
        atrPct > 0 &&
        (order.strategy === "lead_lag" || order.strategy === "sr_grid")
      ) {
        if (atrPct > gr.atrMaxPct) {
          return {
            ok: false,
            code: "ATR_TOO_HIGH",
            reason: `${order.symbol} ATR ${atrPct.toFixed(2)}% > ${gr.atrMaxPct}% cap`,
          };
        }
        if (atrPct < gr.atrMinPct) {
          return {
            ok: false,
            code: "ATR_TOO_LOW",
            reason: `${order.symbol} ATR ${atrPct.toFixed(2)}% < ${gr.atrMinPct}% dead-chop floor`,
          };
        }
      }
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
