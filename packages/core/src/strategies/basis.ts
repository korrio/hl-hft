import {
  bpsDiff,
  computePaybackHours,
  fundingToAprPct,
  makeCloid,
  round,
  roundSize,
} from "../math";
import {
  PAIR_BY_SYMBOL,
  type BasisParams,
  type BboTick,
  type FundingCtx,
  type FundingSnapshot,
  type OrderRequest,
  type PositionSnapshot,
} from "../types";

interface PairState {
  perpBbo?: BboTick;
  spotBbo?: BboTick;
  funding?: FundingCtx;
  lastActionTs: number;
}

export class BasisCarryStrategy {
  private pairs = new Map<string, PairState>();

  reset() {
    this.pairs.clear();
  }

  private getPair(symbol: string): PairState {
    let p = this.pairs.get(symbol);
    if (!p) {
      p = { lastActionTs: 0 };
      this.pairs.set(symbol, p);
    }
    return p;
  }

  onBbo(tick: BboTick) {
    if (tick.venue === "hyperliquid_perp") {
      this.getPair(tick.symbol).perpBbo = tick;
    } else if (tick.venue === "hyperliquid_spot") {
      this.getPair(tick.symbol).spotBbo = tick;
    }
  }

  onFunding(
    ctx: FundingCtx,
    params: BasisParams,
    perpFeeBps: number,
    spotFeeBps: number,
    positions: Map<string, PositionSnapshot>,
    enabled: boolean,
  ): { snapshot: FundingSnapshot; orders: OrderRequest[] } {
    const p = this.getPair(ctx.symbol);
    p.funding = ctx;

    const perpMid = p.perpBbo?.mid || ctx.perpMid;
    const spotMid = p.spotBbo?.mid || ctx.spotMid;
    const basisBps = spotMid > 0 ? bpsDiff(perpMid, spotMid) : 0;
    const fundingAprPct = fundingToAprPct(ctx.funding1h);
    const paybackHours = computePaybackHours(ctx.funding1h, perpFeeBps, spotFeeBps);

    const isAttractive =
      (fundingAprPct >= params.entryAprPct && paybackHours <= params.maxPaybackHours) ||
      (basisBps >= params.entryBasisBps && fundingAprPct > 0);
    const shouldExit =
      fundingAprPct <= params.exitAprPct && basisBps <= params.exitBasisBps;

    const signal: FundingSnapshot["signal"] = isAttractive
      ? "ENTER_CARRY"
      : shouldExit
        ? "EXIT_CARRY"
        : "HOLD";

    const snapshot: FundingSnapshot = {
      symbol: ctx.symbol,
      spotCoin: ctx.spotCoin,
      perpMid: round(perpMid, 5),
      spotMid: round(spotMid, 5),
      basisBps: round(basisBps, 2),
      funding1hPct: round(ctx.funding1h * 100, 5),
      fundingAprPct: round(fundingAprPct, 2),
      paybackHours,
      dayVolUsd: round(ctx.dayVolUsd, 0),
      signal,
      updatedAt: ctx.ts,
    };

    if (!enabled || !params.symbols.includes(ctx.symbol)) {
      return { snapshot, orders: [] };
    }

    const spec = PAIR_BY_SYMBOL.get(ctx.symbol);
    if (!spec || perpMid <= 0 || spotMid <= 0) {
      return { snapshot, orders: [] };
    }

    const now = ctx.ts;
    if (now - p.lastActionTs < params.rebalanceCooldownMs) {
      return { snapshot, orders: [] };
    }

    const perpPos = positions.get(`basis_carry:${ctx.symbol}:perp`);
    const spotPos = positions.get(`basis_carry:${ctx.symbol}:spot`);
    const perpQty = perpPos?.qty ?? 0; // Normally negative (short perp)
    const spotQty = spotPos?.qty ?? 0; // Normally positive (long spot)
    const pairNotional = Math.abs(perpQty * perpMid);
    const netDeltaUsd = (spotQty + perpQty) * perpMid;

    const orders: OrderRequest[] = [];

    // 1. Delta-Neutral Rebalance Guard (fix legging drift first)
    if (Math.abs(netDeltaUsd) > params.maxDeltaDriftUsd) {
      const hedgeQty = roundSize(Math.abs(spotQty + perpQty), spec.szDecimals);
      if (hedgeQty > 0) {
        p.lastActionTs = now;
        const needSellPerp = spotQty + perpQty > 0;
        const px = needSellPerp
          ? (p.perpBbo?.bid || perpMid) * 0.9995
          : (p.perpBbo?.ask || perpMid) * 1.0005;
        orders.push({
          cloid: makeCloid(),
          strategy: "basis_carry",
          symbol: ctx.symbol,
          venue: "hyperliquid_perp",
          leg: "perp",
          side: needSellPerp ? "sell" : "buy",
          orderType: "ioc",
          limitPx: px,
          size: hedgeQty,
          edgeBps: round(basisBps, 2),
          reason: `DELTA_REBALANCE drift=$${netDeltaUsd.toFixed(0)}`,
          submitTs: now,
        });
        return { snapshot, orders };
      }
    }

    // 2. Exit Carry (Unwind Long Spot + Short Perp)
    if (shouldExit && (spotQty > 0 || perpQty < 0)) {
      const unwindSize = roundSize(Math.min(Math.abs(spotQty), Math.abs(perpQty)), spec.szDecimals);
      if (unwindSize > 0) {
        p.lastActionTs = now;
        orders.push(
          {
            cloid: makeCloid(),
            strategy: "basis_carry",
            symbol: ctx.symbol,
            venue: "hyperliquid_spot",
            leg: "spot",
            side: "sell",
            orderType: "ioc",
            limitPx: (p.spotBbo?.bid || spotMid) * 0.999,
            size: unwindSize,
            edgeBps: round(-basisBps, 2),
            reason: `EXIT_CARRY_SPOT apr=${fundingAprPct.toFixed(1)}%`,
            submitTs: now,
            reduceOnly: true,
          },
          {
            cloid: makeCloid(),
            strategy: "basis_carry",
            symbol: ctx.symbol,
            venue: "hyperliquid_perp",
            leg: "perp",
            side: "buy",
            orderType: "ioc",
            limitPx: (p.perpBbo?.ask || perpMid) * 1.001,
            size: unwindSize,
            edgeBps: round(-basisBps, 2),
            reason: `EXIT_CARRY_PERP apr=${fundingAprPct.toFixed(1)}%`,
            submitTs: now,
            reduceOnly: true,
          },
        );
        return { snapshot, orders };
      }
    }

    // 3. Enter Delta-Neutral Carry (Long Spot + Short Perp)
    if (isAttractive && pairNotional + params.legSizeUsd <= params.maxPairNotionalUsd) {
      const legSize = roundSize(params.legSizeUsd / spotMid, spec.szDecimals);
      if (legSize > 0) {
        p.lastActionTs = now;
        orders.push(
          {
            cloid: makeCloid(),
            strategy: "basis_carry",
            symbol: ctx.symbol,
            venue: "hyperliquid_spot",
            leg: "spot",
            side: "buy",
            orderType: "ioc",
            limitPx: (p.spotBbo?.ask || spotMid) * 1.001,
            size: legSize,
            edgeBps: round(basisBps, 2),
            reason: `ENTER_CARRY_SPOT apr=${fundingAprPct.toFixed(1)}% basis=${basisBps.toFixed(1)}bp`,
            submitTs: now,
          },
          {
            cloid: makeCloid(),
            strategy: "basis_carry",
            symbol: ctx.symbol,
            venue: "hyperliquid_perp",
            leg: "perp",
            side: "sell",
            orderType: "ioc",
            limitPx: (p.perpBbo?.bid || perpMid) * 0.999,
            size: legSize,
            edgeBps: round(basisBps, 2),
            reason: `ENTER_CARRY_PERP apr=${fundingAprPct.toFixed(1)}% basis=${basisBps.toFixed(1)}bp`,
            submitTs: now,
          },
        );
      }
    }

    return { snapshot, orders };
  }

  getSnapshots(perpFeeBps: number, spotFeeBps: number, params: BasisParams): FundingSnapshot[] {
    const out: FundingSnapshot[] = [];
    for (const [symbol, p] of this.pairs.entries()) {
      if (!p.funding) continue;
      const perpMid = p.perpBbo?.mid || p.funding.perpMid;
      const spotMid = p.spotBbo?.mid || p.funding.spotMid;
      const basisBps = spotMid > 0 ? bpsDiff(perpMid, spotMid) : 0;
      const fundingAprPct = fundingToAprPct(p.funding.funding1h);
      const paybackHours = computePaybackHours(p.funding.funding1h, perpFeeBps, spotFeeBps);
      const signal: FundingSnapshot["signal"] =
        (fundingAprPct >= params.entryAprPct && paybackHours <= params.maxPaybackHours) ||
        (basisBps >= params.entryBasisBps && fundingAprPct > 0)
          ? "ENTER_CARRY"
          : fundingAprPct <= params.exitAprPct && basisBps <= params.exitBasisBps
            ? "EXIT_CARRY"
            : "HOLD";

      out.push({
        symbol,
        spotCoin: p.funding.spotCoin,
        perpMid: round(perpMid, 5),
        spotMid: round(spotMid, 5),
        basisBps: round(basisBps, 2),
        funding1hPct: round(p.funding.funding1h * 100, 5),
        fundingAprPct: round(fundingAprPct, 2),
        paybackHours,
        dayVolUsd: round(p.funding.dayVolUsd, 0),
        signal,
        updatedAt: p.funding.ts,
      });
    }
    return out.sort((a, b) => b.fundingAprPct - a.fundingAprPct);
  }
}
