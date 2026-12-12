-- HL-HFT Control Plane Schema (ElectricSQL logical replication ready)

CREATE TABLE IF NOT EXISTS strategy_configs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  mode TEXT NOT NULL DEFAULT 'paper',
  kill_switch BOOLEAN NOT NULL DEFAULT false,
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE strategy_configs REPLICA IDENTITY FULL;

CREATE TABLE IF NOT EXISTS fills (
  id TEXT PRIMARY KEY,
  strategy TEXT NOT NULL,
  symbol TEXT NOT NULL,
  venue TEXT NOT NULL,
  leg TEXT NOT NULL DEFAULT 'perp',
  side TEXT NOT NULL,
  order_type TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL,
  size DOUBLE PRECISION NOT NULL,
  notional_usd DOUBLE PRECISION NOT NULL,
  fee_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  edge_bps DOUBLE PRECISION NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  cloid TEXT NOT NULL,
  markout_1s_bps DOUBLE PRECISION,
  markout_5s_bps DOUBLE PRECISION,
  markout_30s_bps DOUBLE PRECISION,
  pnl_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE fills REPLICA IDENTITY FULL;
CREATE INDEX IF NOT EXISTS idx_fills_created_at ON fills (created_at DESC);

CREATE TABLE IF NOT EXISTS positions (
  key TEXT PRIMARY KEY,
  strategy TEXT NOT NULL,
  symbol TEXT NOT NULL,
  venue TEXT NOT NULL,
  leg TEXT NOT NULL,
  qty DOUBLE PRECISION NOT NULL DEFAULT 0,
  avg_entry DOUBLE PRECISION NOT NULL DEFAULT 0,
  mark_px DOUBLE PRECISION NOT NULL DEFAULT 0,
  unrealized_pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
  realized_pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
  funding_pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE positions REPLICA IDENTITY FULL;

CREATE TABLE IF NOT EXISTS risk_events (
  id TEXT PRIMARY KEY,
  severity TEXT NOT NULL,
  source TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE risk_events REPLICA IDENTITY FULL;
CREATE INDEX IF NOT EXISTS idx_risk_events_created_at ON risk_events (created_at DESC);

CREATE TABLE IF NOT EXISTS funding_snapshots (
  symbol TEXT PRIMARY KEY,
  spot_coin TEXT NOT NULL,
  perp_mid DOUBLE PRECISION NOT NULL,
  spot_mid DOUBLE PRECISION NOT NULL,
  basis_bps DOUBLE PRECISION NOT NULL,
  funding_1h_pct DOUBLE PRECISION NOT NULL,
  funding_apr_pct DOUBLE PRECISION NOT NULL,
  payback_hours DOUBLE PRECISION NOT NULL,
  day_vol_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  signal TEXT NOT NULL DEFAULT 'HOLD',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE funding_snapshots REPLICA IDENTITY FULL;

-- Seed default strategy & global risk configurations
INSERT INTO strategy_configs (id, name, enabled, mode, kill_switch, params)
VALUES
  (
    'global_risk',
    'Global Risk & Simulation Guard',
    true,
    'paper',
    false,
    '{
      "startingEquityUsd": 10000,
      "maxTotalNotionalUsd": 25000,
      "maxSymbolNotionalUsd": 8000,
      "maxSingleOrderUsd": 2500,
      "maxDailyDrawdownUsd": 500,
      "dailyLossLimitPct": 3.0,
      "drawdownLimitPct": 5.0,
      "atrMinPct": 0.2,
      "atrMaxPct": 5.0,
      "btcFilterPenaltyPct": 15.0,
      "maxFeedStaleMs": 3000,
      "priceCollarBps": 80,
      "simulatedLatencyMs": 65,
      "makerFeeBps": 1.5,
      "takerFeeBps": 4.5,
      "spotTakerFeeBps": 3.5,
      "rateLimitPerSec": 18
    }'::jsonb
  ),
  (
    'lead_lag',
    'Cross-Exchange Lead-Lag (Binance -> HL)',
    true,
    'paper',
    false,
    '{
      "symbols": ["BTC", "ETH", "SOL", "HYPE"],
      "executionStyle": "taker_ioc",
      "minEdgeBps": 2.2,
      "takeProfitBps": 3.0,
      "stopLossBps": 12.0,
      "maxHoldMs": 45000,
      "ewmaAlpha": 0.04,
      "minWarmupTicks": 15,
      "orderSizeUsd": 1000,
      "maxInventoryUsd": 3000,
      "cooldownMs": 1500
    }'::jsonb
  ),
  (
    'basis_carry',
    'Funding / Perp-Spot Basis Carry (HL)',
    true,
    'paper',
    false,
    '{
      "symbols": ["BTC", "ETH", "SOL", "HYPE", "PURR"],
      "entryAprPct": 10.0,
      "exitAprPct": 2.0,
      "entryBasisBps": 8.0,
      "exitBasisBps": -5.0,
      "maxPaybackHours": 120,
      "legSizeUsd": 1500,
      "maxPairNotionalUsd": 4500,
      "maxDeltaDriftUsd": 150,
      "rebalanceCooldownMs": 10000
    }'::jsonb
  ),
  (
    'trend_breakout',
    '1h Trend Breakout (EMA20/100 + ADX + ATR Trail)',
    true,
    'paper',
    false,
    '{
      "symbols": ["HYPE", "BTC", "ETH", "SOL"],
      "emaFast": 20,
      "emaSlow": 100,
      "slopeBars": 10,
      "adxMin": 20.0,
      "lookback": 20,
      "slAtr": 2.0,
      "trailAtr": 3.0,
      "cooldownLossBars": 6,
      "cooldownWinBars": 1,
      "orderSizeUsd": 1000
    }'::jsonb
  ),
  (
    'sr_grid',
    '5m S/R + Stochastic Passive ALO Grid',
    true,
    'paper',
    false,
    '{
      "symbols": ["HYPE", "SOL", "ETH", "BTC"],
      "initialSizeUsd": 300,
      "maxOrders": 4,
      "priceDropPct": 1.5,
      "sizeMultiplier": 1.0,
      "targetProfitUsd": 1.5,
      "feeProfitMultiplier": 1.5,
      "stopLossPct": 3.0,
      "maxHoldHours": 24,
      "minConfidence": 60,
      "useBtcFilter": true,
      "useAtrBand": true,
      "cooldownSec": 120
    }'::jsonb
  )
ON CONFLICT (id) DO NOTHING;
