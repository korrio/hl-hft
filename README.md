![HL-HFT Cover](docs/cover.jpg)

# HL-HFT — Low-Latency Lead-Lag & Perp-Spot Basis Engine

A **Bun / TypeScript** high-frequency & delta-neutral trading architecture for **Hyperliquid** + **Binance Futures**, built with a strict separation between the **in-memory Execution Hot Path** (`apps/engine`) and the **local-first Reactive Control Plane** (`apps/api` + `apps/web` powered by **Elysia**, **Eden Treaty**, **PostgreSQL 16**, **ElectricSQL**, and **TanStack DB**).

> [!NOTE]
> Runs in **Paper Simulation Mode** by default against **real-time live market data** from Binance Futures (`bookTicker`) and Hyperliquid (`bbo`, `metaAndAssetCtxs`, `spotMetaAndAssetCtxs`). Live order signing is gated behind explicit `HL_EXECUTION_MODE=live` and an API Wallet key.

---

## Architecture: Hot Path vs. Control Plane

Database WAL replication and browser UI rendering must **never** sit inside an order-execution loop. `hl-hft` splits the system into two decoupled planes connected via a non-blocking WebSocket bridge:

```mermaid
flowchart LR
  subgraph Exchanges["Live Market Data (WebSocket + REST)"]
    BN["Binance Futures WS<br/>(bookTicker ~1,500+ ticks/s)"]
    HL["Hyperliquid WS + Info<br/>(Perp BBO, Spot BBO, Hourly Funding)"]
  end

  subgraph HotPath["Hot Path — apps/engine (Pure Bun, Zero DB Blocking)"]
    LL["LeadLagStrategy<br/>(EWMA Basis · Taker IOC / Maker ALO)"]
    BC["BasisCarryStrategy<br/>(Perp vs Spot APR · Delta-Neutral)"]
    RG["RiskGuard<br/>(Collar · Stale Feed · Drawdown · Rate Bucket)"]
    SIM["SimBroker / LiveAdapter<br/>(Latency Queue · +1s/+5s/+30s Markout)"]
    REC["NDJSON Tick Recorder<br/>& Deterministic Replay Engine"]
  end

  subgraph ControlPlane["Control Plane — apps/api & apps/web"]
    API["Elysia API + WS Bridge<br/>(:4010 · /ws/engine · /ws/telemetry)"]
    PG[("PostgreSQL 16<br/>(wal_level=logical)")]
    EL["ElectricSQL<br/>(Shape Sync :3001)"]
    UI["Mission Control UI<br/>(React 19 · TanStack DB · Eden Treaty :5175)"]
  end

  BN --> LL
  HL --> LL
  HL --> BC
  BN --> REC
  HL --> REC
  LL --> RG --> SIM
  BC --> RG
  SIM -- "Async Fills, Markouts, 4Hz Telemetry" --> API
  API -- "Live Config & Instant Kill Switch" --> RG
  API --> PG --> EL --> UI
  UI -- "Optimistic Mutations + awaitTxId" --> API
  API -- "Sub-second Telemetry WS" --> UI
```

---

## Implemented Strategies & Quant Primitives

### 1. Cross-Exchange Lead-Lag (`Binance Futures → Hyperliquid Perp`)
- **EWMA Basis Normalization** ([`lead-lag.ts`](packages/core/src/strategies/lead-lag.ts)): Never compares raw prices across venues. Tracks rolling `ewma(hl_mid - bn_mid)` so fair Hyperliquid price is `fair_hl = bn_mid + basis_t`, computing signed `longEdgeBps` and `shortEdgeBps` against Hyperliquid's live BBO.
- **Dual Execution Styles:**
  - **Taker IOC** — Crosses the spread when net alpha exceeds fee + buffer.
  - **Maker ALO (Post-Only)** — Joins top-of-book to capture maker fee (`1.5 bps` vs `4.5 bps` taker) while rejecting crossing fills.
- **Inventory & Risk Discipline:** Inventory skew penalty, per-symbol cooldown, take-profit, stop-loss, and max-hold time-stop.
- **Post-Fill Markout Analytics:** Automatically measures price drift at **+1s, +5s, and +30s** after every fill to separate true alpha from adverse selection.

### 2. Funding / Perp-Spot Basis Carry (`Hyperliquid Perp vs. Hyperliquid Spot`)
- **Same-Venue Delta-Neutral Carry** ([`basis.ts`](packages/core/src/strategies/basis.ts)): Pairs Hyperliquid Perps with native Hyperliquid Spot pairs (`BTC/@142`, `ETH/@151`, `SOL/@156`, `HYPE/@107`, `PURR/PURR/USDC`), joining `spotMetaAndAssetCtxs` strictly by `ctx.coin`.
- **Entry & Exit Economics:** Computes annualized hourly funding APR (`funding_1h × 8760 × 100`), live Perp-Spot basis in bps, and **fee payback hours** (`roundTripFeeBps / hourlyFundingBps`).
- **Legging / Delta Rebalance Guard:** Monitors `net_delta_usd = (spotQty + perpQty) × mid` and hedges drift if legs diverge.

### 3. Hard Risk Guard & Latency-Aware Simulator
- **Pre-trade & Post-trade Guard** ([`risk.ts`](packages/core/src/risk.ts)): Max total gross notional, max symbol notional, max single order size, price collar (fat-finger protection), stale-feed breaker, intraday peak-to-trough drawdown kill trigger, and HL rate-limit token bucket.
- **Latency Queue Simulator** ([`sim-broker.ts`](packages/core/src/sim-broker.ts)): Orders submitted at time `t` enter an in-flight queue and only match against the live/replayed book at `t + simulatedLatencyMs`.
- **Deterministic Multi-Latency Replay** ([`replay-runner.ts`](apps/engine/src/replay-runner.ts)): Records real raw WebSocket ticks to NDJSON and replays the exact same strategy code across multiple latencies (`0ms`, `40ms`, `80ms`, `150ms`, `250ms`) to expose true edge decay.

---

## Tech Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| **Runtime & Monorepo** | **Bun** + TypeScript | High-throughput WS hot path & workspace orchestration |
| **Execution Engine** | `@hl-hft/core` + `@hl-hft/engine` | Strategies, RiskGuard, SimBroker, Feeds, Tick Recorder, Replay CLI |
| **Control Plane API** | **Elysia** + **Eden Treaty** | End-to-end typed REST/WS API, ElectricSQL shape proxy, Kill Switch |
| **Database & Sync** | **PostgreSQL 16** + **ElectricSQL** | Logical WAL replication for configs, fills, positions, risk events, funding |
| **Mission Control UI** | **React 19** + **TanStack DB** + Vite | Real-time reactive tables, sparklines, live config hot-reload, Replay Lab |

---

## Monorepo Layout

```text
hl-hft/
├── packages/
│   └── core/               # Shared types, math, Lead-Lag, Basis Carry, RiskGuard, SimBroker
├── apps/
│   ├── engine/             # Bun hot-path execution engine (:4011), feeds, recorder, replay CLI
│   ├── api/                # Elysia control plane (:4010), ElectricSQL proxy, WS bridges
│   └── web/                # React + TanStack DB Mission Control UI (:5175)
├── infra/
│   └── init.sql            # Postgres schema (REPLICA IDENTITY FULL) + default strategy configs
├── recordings/             # Captured raw NDJSON tick sessions (gitignored)
└── docker-compose.yml      # Postgres 16 (:54322) + ElectricSQL (:3001)
```

---

## Quick Start

### Prerequisites
- **Bun** `>= 1.2`
- **Docker** + `docker-compose`

### 1. Install Dependencies & Boot Infrastructure
```bash
bun install
bun run infra:up
```

### 2. Start the Full Stack (API + Engine + Mission Control UI)
```bash
bun run dev
```

Or run each service in its own terminal:
```bash
bun run dev:api      # Control Plane API on http://localhost:4010
bun run dev:engine   # Execution Engine  on http://localhost:4011/status
bun run dev:web      # Mission Control   on http://localhost:5175
```

### 3. Record Live Ticks & Run Multi-Latency Replay
1. Open **`http://localhost:5175/`** and click **`REC TICKS`** in the top bar for 30–60 seconds to capture real Binance + Hyperliquid BBO ticks.
2. Click **`REC`** again to stop recording.
3. Open tab **4. Multi-Latency Replay Lab** and run a latency sweep (`0, 40, 80, 150, 250 ms`), **or** run via CLI:

```bash
bun run replay -- --latency 0,40,80,150,250
```

---

## Roadmap Toward Production Execution
- [x] Decoupled Hot Path (`apps/engine`) & ElectricSQL Control Plane (`apps/api` + `apps/web`)
- [x] EWMA-Basis Lead-Lag (Taker IOC & Maker ALO) + Post-Fill Markout (`+1s/+5s/+30s`)
- [x] Hyperliquid Perp-Spot Basis & Hourly Funding Carry + Delta-Neutral Guard
- [x] Raw Tick NDJSON Recorder & Multi-Latency Deterministic Replay
- [x] Phase 2: EIP-712/msgpack API Wallet signing (`hl-signer.ts`), WebSocket `post` + HTTP fallback, atomic multi-leg batch orders, `batchModify`, `cancelByCloid`, private `orderUpdates`/`userFills` WS OMS, and live `scheduleCancel` Dead-Man's Switch in [`hl-live.ts`](apps/engine/src/adapters/hl-live.ts) (verified against Hyperliquid Testnet)
- [ ] Phase 3: Deploy Hot Path near Tokyo validators and optionally port `apps/engine` to Rust while keeping the Elysia/ElectricSQL/React Control Plane unchanged

---

## Disclaimer
This software is provided for educational, research, and simulation purposes. Automated and high-frequency trading involves substantial risk of financial loss. Always validate strategies thoroughly in Paper and Testnet environments with strict risk limits.
