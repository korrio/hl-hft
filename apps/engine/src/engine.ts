import {
  BasisCarryStrategy,
  DEFAULT_RUNTIME_CONFIG,
  LeadLagStrategy,
  RiskGuard,
  RollingQuantiles,
  SRGridStrategy,
  SimBroker,
  TrendBreakoutStrategy,
  calcAtrPct,
  classifyBtcTrend,
  createRiskEvent,
  type BboTick,
  type BtcTrend,
  type Candle,
  type EngineTelemetry,
  type EngineToApiMessage,
  type FundingCtx,
  type RuntimeConfig,
} from "@hl-hft/core";
import { BinanceFuturesFeed } from "./feeds/binance";
import { HyperliquidFeed } from "./feeds/hyperliquid";
import { TickRecorder } from "./recorder";
import { HyperliquidLiveAdapter } from "./adapters/hl-live";

export class HftEngine {
  private config: RuntimeConfig = structuredClone(DEFAULT_RUNTIME_CONFIG);
  private readonly leadLag = new LeadLagStrategy();
  private readonly basis = new BasisCarryStrategy();
  private readonly trendBreakout = new TrendBreakoutStrategy();
  private readonly srGrid = new SRGridStrategy();
  private readonly risk = new RiskGuard(DEFAULT_RUNTIME_CONFIG.globalRisk.rateLimitPerSec);
  private btcTrend: BtcTrend = "NEUTRAL";
  private btcEma20 = 0;
  private btcEma50 = 0;
  private atr5mPctBySymbol: Record<string, number> = {};
  private readonly broker: SimBroker;
  private readonly recorder = new TickRecorder();
  private readonly liveAdapter: HyperliquidLiveAdapter;
  private readonly bnFeed: BinanceFuturesFeed;
  private readonly hlFeed: HyperliquidFeed;

  private readonly bnLatency = new RollingQuantiles(256);
  private readonly hlLatency = new RollingQuantiles(256);
  private readonly execLatency = new RollingQuantiles(256);

  private readonly lastBboByVenueSymbol = new Map<string, BboTick>();
  private readonly startedAt = Date.now();
  private bnConnected = false;
  private hlConnected = false;
  private bnTickWindow = 0;
  private hlTickWindow = 0;
  private bnTicksPerSec = 0;
  private hlTicksPerSec = 0;
  private positionsDirty = false;
  private lastRiskEmitByCode = new Map<string, number>();

  private tickRateTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly emit: (msg: EngineToApiMessage) => void) {
    this.broker = new SimBroker({
      onFill: (fill) => {
        this.execLatency.push(fill.latencyMs);
        this.positionsDirty = true;
        this.emit({ type: "fill", data: fill });
      },
      onMarkout: (update) => {
        this.emit({ type: "markout", data: update });
      },
    });

    const hlNet = process.env.HL_NETWORK === "testnet" ? "testnet" : "mainnet";
    const execMode = process.env.HL_EXECUTION_MODE === "live" ? "live" : "paper";
    const transport = process.env.HL_TRANSPORT === "http" ? "http" : "ws";

    this.liveAdapter = new HyperliquidLiveAdapter(
      {
        network: hlNet,
        executionMode: execMode,
        transport,
        accountAddress: process.env.HL_ACCOUNT_ADDRESS,
        apiWalletKey: process.env.HL_API_WALLET_KEY,
        deadManWindowMs: Number(process.env.HL_DEADMAN_MS || 15_000),
        allowMainnetLive: process.env.HL_ALLOW_MAINNET_LIVE === "YES",
      },
      {
        onLiveFill: (fill) => {
          this.execLatency.push(fill.latencyMs);
          this.emit({ type: "fill", data: fill });
        },
        onRiskEvent: (severity, code, message, meta) => {
          this.emitRisk(severity, "hl-live", code, message, meta ?? {}, severity === "critical");
        },
        onActionLatency: (ms) => {
          this.execLatency.push(ms);
        },
      },
    );

    this.bnFeed = new BinanceFuturesFeed({
      onBbo: (tick) => this.handleBbo(tick),
      onStatus: (connected) => {
        this.bnConnected = connected;
        this.emitRisk(
          connected ? "info" : "warn",
          "feed:binance",
          connected ? "FEED_CONNECTED" : "FEED_DISCONNECTED",
          connected ? "Binance Futures bookTicker connected" : "Binance Futures WS disconnected",
        );
      },
    });

    this.hlFeed = new HyperliquidFeed(
      {
        onBbo: (tick) => this.handleBbo(tick),
        onFunding: (ctx) => this.handleFunding(ctx),
        onCandles: (symbol, interval, closed) => this.handleCandles(symbol, interval, closed),
        onStatus: (connected) => {
          this.hlConnected = connected;
          this.emitRisk(
            connected ? "info" : "warn",
            "feed:hyperliquid",
            connected ? "FEED_CONNECTED" : "FEED_DISCONNECTED",
            connected ? `Hyperliquid ${hlNet} BBO connected` : "Hyperliquid WS disconnected",
          );
        },
      },
      hlNet,
    );
  }

  start() {
    if (process.env.RECORD_TICKS === "true") {
      this.recorder.start();
    }
    this.bnFeed.start();
    this.hlFeed.start();
    void this.liveAdapter.start();

    this.tickRateTimer = setInterval(() => {
      this.bnTicksPerSec = this.bnTickWindow;
      this.hlTicksPerSec = this.hlTickWindow;
      this.bnTickWindow = 0;
      this.hlTickWindow = 0;
    }, 1000);

    // Flush simulated latency queue smoothly even if book is quiet
    this.flushTimer = setInterval(() => {
      this.broker.flush(Date.now(), this.config.globalRisk);
      if (this.positionsDirty) {
        this.positionsDirty = false;
        this.emit({ type: "positions", data: Array.from(this.broker.positions.values()) });
      }
    }, 100);

    // Emit 4Hz non-blocking telemetry snapshot to Control Plane
    this.telemetryTimer = setInterval(() => {
      this.emit({ type: "telemetry", data: this.getTelemetry() });
    }, 250);
  }

  stop() {
    this.recorder.stop();
    this.bnFeed.stop();
    this.hlFeed.stop();
    this.liveAdapter.stop();
    if (this.tickRateTimer) clearInterval(this.tickRateTimer);
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
  }

  applyConfig(next: RuntimeConfig) {
    const wasKill = this.config.killSwitch;
    this.config = next;
    this.risk.rateLimiter.setRate(next.globalRisk.rateLimitPerSec);
    if (!wasKill && next.killSwitch) {
      this.engageKillSwitch("Triggered via Control Plane config sync");
    }
  }

  engageKillSwitch(reason: string) {
    this.config.killSwitch = true;
    const cancelled = this.broker.cancelAll();
    if (this.liveAdapter.armed) {
      void this.liveAdapter.cancelAllExchangeOrders();
    }
    this.emitRisk(
      "critical",
      "risk:kill_switch",
      "KILL_SWITCH_ENGAGED",
      `Kill switch ENGAGED (${reason}). Cancelled ${cancelled} sim orders${this.liveAdapter.armed ? " + sent exchange cancelAll" : ""}.`,
      { cancelled, liveArmed: this.liveAdapter.armed },
      true,
    );
    this.emit({ type: "telemetry", data: this.getTelemetry() });
  }

  async pingDeadMan() {
    const res = await this.liveAdapter.pingDeadManNow();
    this.emitRisk(
      res.ok ? "info" : "warn",
      "hl-live:deadman",
      res.ok ? "DEADMAN_ACK" : "DEADMAN_ERR",
      res.ok
        ? `Dead-Man's Switch extended until ${new Date(res.nextCancelTs!).toLocaleTimeString()}`
        : `Dead-Man's Switch ping failed: ${res.error}`,
      {},
      true,
    );
    this.emit({ type: "telemetry", data: this.getTelemetry() });
    return res;
  }

  async cancelAllExchange() {
    const res = await this.liveAdapter.cancelAllExchangeOrders();
    this.emit({ type: "telemetry", data: this.getTelemetry() });
    return res;
  }

  resetKillSwitch(reason: string) {
    this.config.killSwitch = false;
    this.emitRisk("info", "risk:kill_switch", "KILL_SWITCH_CLEARED", `Kill switch cleared (${reason})`, {}, true);
    this.emit({ type: "telemetry", data: this.getTelemetry() });
  }

  toggleRecorder(active: boolean) {
    if (active) {
      const path = this.recorder.start();
      this.emitRisk("info", "recorder", "RECORDER_STARTED", `Recording ticks to ${path.split("/").pop()}`, {}, true);
    } else {
      this.recorder.stop();
      this.emitRisk("info", "recorder", "RECORDER_STOPPED", "Tick recording stopped", {}, true);
    }
    this.emit({ type: "telemetry", data: this.getTelemetry() });
  }

  resetPaper() {
    this.broker.reset();
    this.leadLag.reset();
    this.basis.reset();
    this.trendBreakout.reset();
    this.srGrid.reset();
    this.risk.reset();
    this.execLatency.reset();
    this.emit({ type: "positions", data: [] });
    this.emitRisk("info", "engine", "PAPER_RESET", "Paper broker positions, fills, and EWMA reset", {}, true);
    this.emit({ type: "telemetry", data: this.getTelemetry() });
  }

  getTelemetry(): EngineTelemetry {
    const now = Date.now();
    const totals = this.broker.getTotals();
    return {
      ts: now,
      mode: this.config.mode,
      killSwitch: this.config.killSwitch,
      uptimeSec: Math.floor((now - this.startedAt) / 1000),
      feeds: {
        binanceConnected: this.bnConnected,
        hlConnected: this.hlConnected,
        binanceTicksPerSec: this.bnTicksPerSec,
        hlTicksPerSec: this.hlTicksPerSec,
      },
      recorder: this.recorder.status(),
      latency: {
        binanceFeedMs: this.bnLatency.stats(),
        hlFeedMs: this.hlLatency.stats(),
        orderExecMs: this.execLatency.stats(),
      },
      totals: {
        ...totals,
        fillCount: this.broker.fills.length,
        openOrders: this.broker.openOrderCount + this.liveAdapter.getStatus().openExchangeOrders,
        rateLimitRemaining: this.risk.rateLimiter.remaining(now),
      },
      live: this.liveAdapter.getStatus(),
      regime: {
        btcTrend: this.btcTrend,
        btcEma20: this.btcEma20,
        btcEma50: this.btcEma50,
        ...this.risk.getCircuitStatus(),
        atr5mPctBySymbol: { ...this.atr5mPctBySymbol },
      },
      leadLag: this.leadLag.getViews(this.config.leadLag.symbols, this.broker.positions, now),
      basis: this.basis.getSnapshots(
        this.config.globalRisk.takerFeeBps,
        this.config.globalRisk.spotTakerFeeBps,
        this.config.basisCarry,
      ),
      trendBreakout: this.trendBreakout.getViews(this.config.trendBreakout.symbols),
      srGrid: this.srGrid.getViews(this.config.srGrid.symbols, this.config.srGrid.maxOrders),
    };
  }

  private handleCandles(symbol: string, interval: "5m" | "1h", closed: Candle[]) {
    const now = Date.now();
    if (interval === "1h") {
      if (symbol === "BTC") {
        const res = classifyBtcTrend(closed);
        this.btcTrend = res.trend;
        this.btcEma20 = res.ema20;
        this.btcEma50 = res.ema50;
      }
      const orders = this.trendBreakout.onClosedCandles(
        symbol,
        closed,
        this.config.trendBreakout,
        !this.config.killSwitch && this.config.trendBreakoutEnabled,
        now,
      );
      if (orders.length > 0) this.submitOrdersWithRisk(orders, now);
    } else if (interval === "5m") {
      const atrPct = calcAtrPct(closed, 14);
      if (atrPct > 0) this.atr5mPctBySymbol[symbol] = atrPct;

      const orders = this.srGrid.onClosed5mCandles(
        symbol,
        closed,
        this.config.srGrid,
        this.btcTrend,
        this.config.globalRisk.atrMinPct,
        this.config.globalRisk.atrMaxPct,
        this.config.globalRisk.btcFilterPenaltyPct,
        this.config.globalRisk.makerFeeBps,
        !this.config.killSwitch && this.config.srGridEnabled,
        now,
      );
      if (orders.length > 0) this.submitOrdersWithRisk(orders, now);
    }
  }

  private handleBbo(tick: BboTick) {
    this.recorder.record({ kind: "bbo", data: tick });
    this.lastBboByVenueSymbol.set(`${tick.venue}:${tick.symbol}`, tick);

    const feedLag = Math.max(0, tick.recvTs - tick.exchangeTs);
    if (tick.venue === "binance_futures") {
      this.bnTickWindow += 1;
      if (feedLag < 10_000) this.bnLatency.push(feedLag);
    } else {
      this.hlTickWindow += 1;
      if (feedLag < 10_000) this.hlLatency.push(feedLag);
    }

    this.broker.onBookUpdate(tick, this.config.globalRisk);
    this.basis.onBbo(tick);

    const pos = this.broker.positions.get(`lead_lag:${tick.symbol}:perp`);
    const orders = this.leadLag.onTick(
      tick,
      this.config.leadLag,
      this.config.globalRisk.takerFeeBps,
      this.config.globalRisk.makerFeeBps,
      pos,
      !this.config.killSwitch && this.config.leadLagEnabled,
    );

    for (const order of orders) {
      this.submitWithRisk(order, tick.recvTs);
    }

    // Live tick exits & DCA fills for TrendBreakout and SRGrid
    const tbExits = this.trendBreakout.onLiveTick(tick, this.config.trendBreakout);
    if (tbExits.length > 0) this.submitOrdersWithRisk(tbExits, tick.recvTs);

    const gridOrders = this.srGrid.onLiveTick(
      tick,
      this.config.srGrid,
      this.config.globalRisk.makerFeeBps,
    );
    if (gridOrders.length > 0) this.submitOrdersWithRisk(gridOrders, tick.recvTs);
  }

  private handleFunding(ctx: FundingCtx) {
    this.recorder.record({ kind: "funding", data: ctx });
    this.broker.onFundingUpdate(ctx);

    const { snapshot, orders } = this.basis.onFunding(
      ctx,
      this.config.basisCarry,
      this.config.globalRisk.takerFeeBps,
      this.config.globalRisk.spotTakerFeeBps,
      this.broker.positions,
      !this.config.killSwitch && this.config.basisCarryEnabled,
    );

    this.emit({ type: "funding_snapshots", data: [snapshot] });

    if (orders.length > 0) {
      this.submitOrdersWithRisk(orders, ctx.ts);
    }
  }

  private submitOrdersWithRisk(
    orders: Array<Parameters<RiskGuard["evaluateOrder"]>[0]>,
    now: number,
  ) {
    const approved: Array<Parameters<RiskGuard["evaluateOrder"]>[0]> = [];
    for (const order of orders) {
      const book = this.lastBboByVenueSymbol.get(`${order.venue}:${order.symbol}`);
      const midPx = book?.mid ?? order.limitPx;
      const feedAgeMs = book ? Math.max(0, now - book.recvTs) : 0;

      const decision = this.risk.evaluateOrder(order, {
        config: this.config,
        positions: this.broker.positions,
        midPx,
        feedAgeMs,
        netPnlUsd: this.broker.getNetPnlUsd(),
        atrPct: this.atr5mPctBySymbol[order.symbol] ?? null,
        btcTrend: this.btcTrend,
        now,
      });

      if (!decision.ok) {
        if (decision.triggerKillSwitch) {
          this.engageKillSwitch(decision.reason || "Risk breach");
          return;
        }
        if (decision.code && decision.code !== "STRATEGY_DISABLED") {
          this.emitRisk("warn", `risk:${order.strategy}`, decision.code, decision.reason || "Order rejected", {
            symbol: order.symbol,
            side: order.side,
          });
        }
        continue;
      }
      approved.push(order);
    }

    if (approved.length === 0) return;

    if (this.config.mode === "live" && this.liveAdapter.armed) {
      // Atomic multi-leg batch submission for live execution
      void this.liveAdapter.submitBatchOrders(approved);
    } else {
      for (const order of approved) {
        this.broker.submitOrder(order, this.config.globalRisk.simulatedLatencyMs);
      }
    }
  }

  private submitWithRisk(order: Parameters<RiskGuard["evaluateOrder"]>[0], now: number) {
    this.submitOrdersWithRisk([order], now);
  }

  private emitRisk(
    severity: "info" | "warn" | "critical",
    source: string,
    code: string,
    message: string,
    meta: Record<string, unknown> = {},
    force = false,
  ) {
    // Throttle repetitive risk warnings (max 1 per code every 10s unless forced)
    const now = Date.now();
    const key = `${source}:${code}`;
    const prev = this.lastRiskEmitByCode.get(key) ?? 0;
    if (!force && now - prev < 10_000) return;
    this.lastRiskEmitByCode.set(key, now);

    this.emit({
      type: "risk_event",
      data: createRiskEvent(severity, source, code, message, meta, now),
    });
  }
}
