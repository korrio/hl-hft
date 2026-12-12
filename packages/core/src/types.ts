export type StrategyId = "lead_lag" | "basis_carry" | "trend_breakout" | "sr_grid";
export type ConfigId = StrategyId | "global_risk";
export type BtcTrend = "BULLISH" | "BEARISH" | "NEUTRAL";

export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
export type ExecutionMode = "paper" | "live";
export type Venue = "binance_futures" | "hyperliquid_perp" | "hyperliquid_spot";
export type LegType = "perp" | "spot";
export type Side = "buy" | "sell";
export type OrderType = "ioc" | "alo";

export interface PairSpec {
  symbol: string;        // Canonical perp symbol on Hyperliquid: BTC, ETH, SOL, HYPE, PURR
  binanceSymbol?: string; // Binance USDT-M futures symbol if available
  hlSpotCoin: string;    // Hyperliquid spot WS/info coin identifier (@142, @107, PURR/USDC)
  hlSpotBase: string;    // Human readable spot token name (UBTC, UETH, USOL, HYPE, PURR)
  szDecimals: number;
}

export const PAIR_CATALOG: PairSpec[] = [
  { symbol: "BTC", binanceSymbol: "BTCUSDT", hlSpotCoin: "@142", hlSpotBase: "UBTC", szDecimals: 5 },
  { symbol: "ETH", binanceSymbol: "ETHUSDT", hlSpotCoin: "@151", hlSpotBase: "UETH", szDecimals: 4 },
  { symbol: "SOL", binanceSymbol: "SOLUSDT", hlSpotCoin: "@156", hlSpotBase: "USOL", szDecimals: 2 },
  { symbol: "HYPE", binanceSymbol: "HYPEUSDT", hlSpotCoin: "@107", hlSpotBase: "HYPE", szDecimals: 2 },
  { symbol: "PURR", hlSpotCoin: "PURR/USDC", hlSpotBase: "PURR", szDecimals: 0 },
];

export const PAIR_BY_SYMBOL = new Map<string, PairSpec>(
  PAIR_CATALOG.map((p) => [p.symbol, p]),
);

export const PAIR_BY_BINANCE = new Map<string, PairSpec>(
  PAIR_CATALOG.filter((p) => p.binanceSymbol).map((p) => [p.binanceSymbol!, p]),
);

export const PAIR_BY_SPOT_COIN = new Map<string, PairSpec>(
  PAIR_CATALOG.map((p) => [p.hlSpotCoin, p]),
);

export interface BboTick {
  venue: Venue;
  symbol: string;      // Canonical symbol (BTC, ETH, SOL, HYPE, PURR)
  bid: number;
  bidSz: number;
  ask: number;
  askSz: number;
  mid: number;
  exchangeTs: number;  // Exchange timestamp ms
  recvTs: number;      // Local Date.now() ms
}

export interface FundingCtx {
  symbol: string;
  spotCoin: string;
  funding1h: number;   // Decimal hourly funding rate (e.g. 0.0000125 = 0.00125%/h)
  premium: number;     // Perp premium decimal
  oraclePx: number;
  markPx: number;
  perpMid: number;
  spotMid: number;
  dayVolUsd: number;
  ts: number;
}

export type RecordedEvent =
  | { kind: "bbo"; data: BboTick }
  | { kind: "funding"; data: FundingCtx };

export interface GlobalRiskParams {
  startingEquityUsd: number;
  maxTotalNotionalUsd: number;
  maxSymbolNotionalUsd: number;
  maxSingleOrderUsd: number;
  maxDailyDrawdownUsd: number;
  dailyLossLimitPct: number;
  drawdownLimitPct: number;
  atrMinPct: number;
  atrMaxPct: number;
  btcFilterPenaltyPct: number;
  maxFeedStaleMs: number;
  priceCollarBps: number;
  simulatedLatencyMs: number;
  makerFeeBps: number;
  takerFeeBps: number;
  spotTakerFeeBps: number;
  rateLimitPerSec: number;
}

export interface TrendBreakoutParams {
  symbols: string[];
  emaFast: number;
  emaSlow: number;
  slopeBars: number;
  adxMin: number;
  lookback: number;
  slAtr: number;
  trailAtr: number;
  cooldownLossBars: number;
  cooldownWinBars: number;
  orderSizeUsd: number;
}

export interface SRGridParams {
  symbols: string[];
  initialSizeUsd: number;
  maxOrders: number;
  priceDropPct: number;
  sizeMultiplier: number; // 1.0 = flat grid (safe), 1.3-2.0 = Martingale
  targetProfitUsd: number;
  feeProfitMultiplier: number; // Dynamic TP >= feeProfitMultiplier * cumulative fees
  stopLossPct: number;
  maxHoldHours: number;
  minConfidence: number;
  useBtcFilter: boolean;
  useAtrBand: boolean;
  cooldownSec: number;
}

export interface LeadLagParams {
  symbols: string[];
  executionStyle: "taker_ioc" | "maker_alo";
  minEdgeBps: number;
  takeProfitBps: number;
  stopLossBps: number;
  maxHoldMs: number;
  ewmaAlpha: number;
  minWarmupTicks: number;
  orderSizeUsd: number;
  maxInventoryUsd: number;
  cooldownMs: number;
}

export interface BasisParams {
  symbols: string[];
  entryAprPct: number;
  exitAprPct: number;
  entryBasisBps: number;
  exitBasisBps: number;
  maxPaybackHours: number;
  legSizeUsd: number;
  maxPairNotionalUsd: number;
  maxDeltaDriftUsd: number;
  rebalanceCooldownMs: number;
}

export interface StrategyConfigRecord {
  id: ConfigId;
  name: string;
  enabled: boolean;
  mode: ExecutionMode;
  kill_switch: boolean;
  params: Record<string, unknown>;
  updated_at?: string;
}

export interface RuntimeConfig {
  killSwitch: boolean;
  mode: ExecutionMode;
  globalRisk: GlobalRiskParams;
  leadLagEnabled: boolean;
  leadLag: LeadLagParams;
  basisCarryEnabled: boolean;
  basisCarry: BasisParams;
  trendBreakoutEnabled: boolean;
  trendBreakout: TrendBreakoutParams;
  srGridEnabled: boolean;
  srGrid: SRGridParams;
}

export const DEFAULT_GLOBAL_RISK: GlobalRiskParams = {
  startingEquityUsd: 10000,
  maxTotalNotionalUsd: 25000,
  maxSymbolNotionalUsd: 8000,
  maxSingleOrderUsd: 2500,
  maxDailyDrawdownUsd: 500,
  dailyLossLimitPct: 3.0,
  drawdownLimitPct: 5.0,
  atrMinPct: 0.2,
  atrMaxPct: 5.0,
  btcFilterPenaltyPct: 15.0,
  maxFeedStaleMs: 3000,
  priceCollarBps: 80,
  simulatedLatencyMs: 65,
  makerFeeBps: 1.5,
  takerFeeBps: 4.5,
  spotTakerFeeBps: 3.5,
  rateLimitPerSec: 18,
};

export const DEFAULT_TREND_BREAKOUT: TrendBreakoutParams = {
  symbols: ["HYPE", "BTC", "ETH", "SOL"],
  emaFast: 20,
  emaSlow: 100,
  slopeBars: 10,
  adxMin: 20.0,
  lookback: 20,
  slAtr: 2.0,
  trailAtr: 3.0,
  cooldownLossBars: 6,
  cooldownWinBars: 1,
  orderSizeUsd: 1000,
};

export const DEFAULT_SR_GRID: SRGridParams = {
  symbols: ["HYPE", "SOL", "ETH", "BTC"],
  initialSizeUsd: 300,
  maxOrders: 4,
  priceDropPct: 1.5,
  sizeMultiplier: 1.0, // Safe flat grid by default; tunable to 1.3x-1.8x Martingale
  targetProfitUsd: 1.5,
  feeProfitMultiplier: 1.5,
  stopLossPct: 3.0,
  maxHoldHours: 24,
  minConfidence: 60,
  useBtcFilter: true,
  useAtrBand: true,
  cooldownSec: 120,
};

export const DEFAULT_LEAD_LAG: LeadLagParams = {
  symbols: ["BTC", "ETH", "SOL", "HYPE"],
  executionStyle: "taker_ioc",
  minEdgeBps: 2.2,
  takeProfitBps: 3.0,
  stopLossBps: 12.0,
  maxHoldMs: 45000,
  ewmaAlpha: 0.04,
  minWarmupTicks: 15,
  orderSizeUsd: 1000,
  maxInventoryUsd: 3000,
  cooldownMs: 1500,
};

export const DEFAULT_BASIS_CARRY: BasisParams = {
  symbols: ["BTC", "ETH", "SOL", "HYPE", "PURR"],
  entryAprPct: 10.0,
  exitAprPct: 2.0,
  entryBasisBps: 8.0,
  exitBasisBps: -5.0,
  maxPaybackHours: 120,
  legSizeUsd: 1500,
  maxPairNotionalUsd: 4500,
  maxDeltaDriftUsd: 150,
  rebalanceCooldownMs: 10000,
};

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  killSwitch: false,
  mode: "paper",
  globalRisk: DEFAULT_GLOBAL_RISK,
  leadLagEnabled: true,
  leadLag: DEFAULT_LEAD_LAG,
  basisCarryEnabled: true,
  basisCarry: DEFAULT_BASIS_CARRY,
  trendBreakoutEnabled: true,
  trendBreakout: DEFAULT_TREND_BREAKOUT,
  srGridEnabled: true,
  srGrid: DEFAULT_SR_GRID,
};

export interface OrderRequest {
  cloid: string;
  strategy: StrategyId;
  symbol: string;
  venue: "hyperliquid_perp" | "hyperliquid_spot";
  leg: LegType;
  side: Side;
  orderType: OrderType;
  limitPx: number;
  size: number;
  edgeBps: number;
  reason: string;
  submitTs: number;
  reduceOnly?: boolean;
}

export interface FillEvent {
  id: string;
  cloid: string;
  strategy: StrategyId;
  symbol: string;
  venue: "hyperliquid_perp" | "hyperliquid_spot";
  leg: LegType;
  side: Side;
  orderType: OrderType;
  price: number;
  size: number;
  notionalUsd: number;
  feeUsd: number;
  edgeBps: number;
  latencyMs: number;
  pnlUsd: number;
  ts: number;
  markout1sBps?: number | null;
  markout5sBps?: number | null;
  markout30sBps?: number | null;
}

export interface MarkoutUpdate {
  fillId: string;
  horizon: "1s" | "5s" | "30s";
  markoutBps: number;
}

export interface PositionSnapshot {
  key: string; // `${strategy}:${symbol}:${leg}`
  strategy: StrategyId;
  symbol: string;
  venue: "hyperliquid_perp" | "hyperliquid_spot";
  leg: LegType;
  qty: number; // + long, - short
  avgEntry: number;
  markPx: number;
  unrealizedPnl: number;
  realizedPnl: number;
  fundingPnl: number;
  updatedAt: number;
}

export interface RiskEventRecord {
  id: string;
  severity: "info" | "warn" | "critical";
  source: string;
  code: string;
  message: string;
  meta: Record<string, unknown>;
  ts: number;
}

export interface FundingSnapshot {
  symbol: string;
  spotCoin: string;
  perpMid: number;
  spotMid: number;
  basisBps: number;
  funding1hPct: number;
  fundingAprPct: number;
  paybackHours: number;
  dayVolUsd: number;
  signal: "ENTER_CARRY" | "HOLD" | "EXIT_CARRY";
  updatedAt: number;
}

export interface LeadLagSymbolView {
  symbol: string;
  bnBid: number;
  bnAsk: number;
  bnMid: number;
  hlBid: number;
  hlAsk: number;
  hlMid: number;
  rawSpreadBps: number;
  ewmaBasis: number;
  fairHlPx: number;
  longEdgeBps: number;
  shortEdgeBps: number;
  warmupCount: number;
  bnAgeMs: number;
  hlAgeMs: number;
  positionQty: number;
  positionNotionalUsd: number;
  history: number[]; // Recent max-signed edge bps for sparklines
}

export interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  samples: number;
}

export interface LiveAdapterStatus {
  armed: boolean;
  network: "mainnet" | "testnet";
  transport: "ws" | "http";
  wsPostConnected: boolean;
  userStreamConnected: boolean;
  accountAddress: string | null;
  agentAddress: string | null;
  lastNonce: number;
  openExchangeOrders: number;
  deadManActive: boolean;
  deadManNextCancelTs: number | null;
  deadManLastAckTs: number | null;
  deadManLastError: string | null;
  lastActionLatencyMs: number | null;
  assetCatalogSize: number;
}

export interface RegimeTelemetry {
  btcTrend: BtcTrend;
  btcEma20: number;
  btcEma50: number;
  dailyLossPct: number;
  drawdownPct: number;
  dailyStopActive: boolean;
  emergencyStopActive: boolean;
  atr5mPctBySymbol: Record<string, number>;
}

export interface TrendBreakoutSymbolView {
  symbol: string;
  barsLoaded: number;
  close: number;
  emaFast: number;
  emaSlow: number;
  slopeDir: "UP" | "DOWN" | "FLAT";
  adx: number;
  atr: number;
  priorHigh: number;
  priorLow: number;
  signal: "LONG" | "SHORT" | "WAIT";
  reason: string;
  activeSide: "LONG" | "SHORT" | null;
  entryPx: number | null;
  trailingStopPx: number | null;
  extremePx: number | null;
}

export interface SRGridLevelView {
  level: number;
  price: number;
  size: number;
  filled: boolean;
}

export interface SRGridSymbolView {
  symbol: string;
  barsLoaded: number;
  mid: number;
  atrPct: number;
  stepScale: number;
  stoK: number;
  stoD: number;
  nearestSupport: number | null;
  nearestResistance: number | null;
  srSignal: string;
  confidence: number;
  signal: "LONG" | "SHORT" | "WAIT";
  reason: string;
  activeSide: "LONG" | "SHORT" | null;
  ordersFilled: number;
  maxOrders: number;
  avgEntry: number | null;
  tpPrice: number | null;
  slPrice: number | null;
  cycleFeesUsd: number;
  ladder: SRGridLevelView[];
}

export interface EngineTelemetry {
  ts: number;
  mode: ExecutionMode;
  killSwitch: boolean;
  uptimeSec: number;
  feeds: {
    binanceConnected: boolean;
    hlConnected: boolean;
    binanceTicksPerSec: number;
    hlTicksPerSec: number;
  };
  recorder: {
    active: boolean;
    filePath: string | null;
    eventsWritten: number;
  };
  latency: {
    binanceFeedMs: LatencyStats;
    hlFeedMs: LatencyStats;
    orderExecMs: LatencyStats;
  };
  totals: {
    realizedPnl: number;
    unrealizedPnl: number;
    fundingPnl: number;
    totalFees: number;
    netPnl: number;
    grossNotionalUsd: number;
    fillCount: number;
    openOrders: number;
    rateLimitRemaining: number;
  };
  live: LiveAdapterStatus;
  regime: RegimeTelemetry;
  leadLag: LeadLagSymbolView[];
  basis: FundingSnapshot[];
  trendBreakout: TrendBreakoutSymbolView[];
  srGrid: SRGridSymbolView[];
}

export type EngineToApiMessage =
  | { type: "telemetry"; data: EngineTelemetry }
  | { type: "fill"; data: FillEvent }
  | { type: "markout"; data: MarkoutUpdate }
  | { type: "positions"; data: PositionSnapshot[] }
  | { type: "risk_event"; data: RiskEventRecord }
  | { type: "funding_snapshots"; data: FundingSnapshot[] };

export type ApiToEngineMessage =
  | { type: "sync_config"; data: RuntimeConfig }
  | { type: "kill_switch"; active: boolean; reason: string }
  | { type: "toggle_recorder"; active: boolean }
  | { type: "reset_paper" }
  | { type: "ping_deadman" }
  | { type: "cancel_all_exchange" };

export interface ReplayLatencyResult {
  latencyMs: number;
  eventsProcessed: number;
  fillCount: number;
  leadLagFills: number;
  basisFills: number;
  grossPnlUsd: number;
  feesUsd: number;
  fundingPnlUsd: number;
  netPnlUsd: number;
  avgEdgeBps: number;
  avgMarkout1sBps: number | null;
  avgMarkout5sBps: number | null;
  avgMarkout30sBps: number | null;
  winRatePct: number;
}
