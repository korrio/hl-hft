import { createCollection } from "@tanstack/react-db";
import { electricCollectionOptions } from "@tanstack/electric-db-collection";
import { z } from "zod";
import { api } from "./api";

const shapeUrl = (table: string) =>
  `${typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:4010"}/api/shapes/${table}`;

const jsonObjectSchema = z.preprocess((val) => {
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return {};
    }
  }
  return val ?? {};
}, z.record(z.any()));

const boolSchema = z.preprocess((val) => {
  if (typeof val === "boolean") return val;
  if (val === "t" || val === "true" || val === 1) return true;
  return false;
}, z.boolean());

const nullableNumSchema = z.preprocess((val) => {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}, z.number().nullable());

export const strategyConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: boolSchema,
  mode: z.enum(["paper", "live"]),
  kill_switch: boolSchema,
  params: jsonObjectSchema,
  updated_at: z.string().optional(),
});

export const fillSchema = z.object({
  id: z.string(),
  strategy: z.string(),
  symbol: z.string(),
  venue: z.string(),
  leg: z.string(),
  side: z.string(),
  order_type: z.string(),
  price: z.coerce.number(),
  size: z.coerce.number(),
  notional_usd: z.coerce.number(),
  fee_usd: z.coerce.number(),
  edge_bps: z.coerce.number(),
  latency_ms: z.coerce.number(),
  cloid: z.string(),
  markout_1s_bps: nullableNumSchema,
  markout_5s_bps: nullableNumSchema,
  markout_30s_bps: nullableNumSchema,
  pnl_usd: z.coerce.number(),
  created_at: z.string(),
});

export const positionSchema = z.object({
  key: z.string(),
  strategy: z.string(),
  symbol: z.string(),
  venue: z.string(),
  leg: z.string(),
  qty: z.coerce.number(),
  avg_entry: z.coerce.number(),
  mark_px: z.coerce.number(),
  unrealized_pnl: z.coerce.number(),
  realized_pnl: z.coerce.number(),
  funding_pnl: z.coerce.number(),
  updated_at: z.string(),
});

export const riskEventSchema = z.object({
  id: z.string(),
  severity: z.string(),
  source: z.string(),
  code: z.string(),
  message: z.string(),
  meta: jsonObjectSchema,
  created_at: z.string(),
});

export const fundingSnapshotSchema = z.object({
  symbol: z.string(),
  spot_coin: z.string(),
  perp_mid: z.coerce.number(),
  spot_mid: z.coerce.number(),
  basis_bps: z.coerce.number(),
  funding_1h_pct: z.coerce.number(),
  funding_apr_pct: z.coerce.number(),
  payback_hours: z.coerce.number(),
  day_vol_usd: z.coerce.number(),
  signal: z.string(),
  updated_at: z.string(),
});

export type StrategyConfigRow = z.infer<typeof strategyConfigSchema>;
export type FillRow = z.infer<typeof fillSchema>;
export type PositionRow = z.infer<typeof positionSchema>;
export type RiskEventRow = z.infer<typeof riskEventSchema>;
export type FundingSnapshotRow = z.infer<typeof fundingSnapshotSchema>;

export const strategyConfigsCollection = createCollection(
  electricCollectionOptions({
    id: "strategy_configs",
    schema: strategyConfigSchema,
    getKey: (item) => item.id,
    shapeOptions: {
      url: shapeUrl("strategy_configs"),
    },
    onUpdate: async ({ transaction }) => {
      const m = transaction.mutations[0];
      const next = m.modified;
      const res = await api.api.configs({ id: next.id }).patch({
        enabled: next.enabled,
        mode: next.mode,
        kill_switch: next.kill_switch,
        params: next.params,
      });
      if (res.data?.txid) {
        await strategyConfigsCollection.utils.awaitTxId(res.data.txid);
      }
    },
  }),
);

export const fillsCollection = createCollection(
  electricCollectionOptions({
    id: "fills",
    schema: fillSchema,
    getKey: (item) => item.id,
    shapeOptions: {
      url: shapeUrl("fills"),
    },
  }),
);

export const positionsCollection = createCollection(
  electricCollectionOptions({
    id: "positions",
    schema: positionSchema,
    getKey: (item) => item.key,
    shapeOptions: {
      url: shapeUrl("positions"),
    },
  }),
);

export const riskEventsCollection = createCollection(
  electricCollectionOptions({
    id: "risk_events",
    schema: riskEventSchema,
    getKey: (item) => item.id,
    shapeOptions: {
      url: shapeUrl("risk_events"),
    },
  }),
);

export const fundingSnapshotsCollection = createCollection(
  electricCollectionOptions({
    id: "funding_snapshots",
    schema: fundingSnapshotSchema,
    getKey: (item) => item.symbol,
    shapeOptions: {
      url: shapeUrl("funding_snapshots"),
    },
  }),
);
