import postgres from "postgres";
import {
  DEFAULT_BASIS_CARRY,
  DEFAULT_GLOBAL_RISK,
  DEFAULT_LEAD_LAG,
  DEFAULT_SR_GRID,
  DEFAULT_TREND_BREAKOUT,
  type RuntimeConfig,
} from "@hl-hft/core";

const DATABASE_URL =
  process.env.DATABASE_URL || "postgres://postgres:password@localhost:54322/hlhft";

export const sql = postgres(DATABASE_URL, {
  max: 12,
  idle_timeout: 20,
});

export async function withTxid<T>(
  fn: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<{ data: T; txid: number }> {
  return sql.begin(async (tx) => {
    const data = await fn(tx);
    const [row] = await tx<[{ txid: string }]>`SELECT pg_current_xact_id()::xid::text AS txid`;
    return { data, txid: Number(row.txid) };
  });
}

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const rows = await sql<
    Array<{
      id: string;
      enabled: boolean;
      mode: string;
      kill_switch: boolean;
      params: Record<string, unknown>;
    }>
  >`SELECT id, enabled, mode, kill_switch, params FROM strategy_configs`;

  const byId = new Map(rows.map((r) => [r.id, r]));
  const gr = byId.get("global_risk");
  const ll = byId.get("lead_lag");
  const bc = byId.get("basis_carry");
  const tb = byId.get("trend_breakout");
  const sg = byId.get("sr_grid");

  return {
    killSwitch: Boolean(gr?.kill_switch || ll?.kill_switch || bc?.kill_switch),
    mode: gr?.mode === "live" ? "live" : "paper",
    globalRisk: {
      ...DEFAULT_GLOBAL_RISK,
      ...(gr?.params ?? {}),
    },
    leadLagEnabled: ll ? Boolean(ll.enabled) : true,
    leadLag: {
      ...DEFAULT_LEAD_LAG,
      ...(ll?.params ?? {}),
    },
    basisCarryEnabled: bc ? Boolean(bc.enabled) : true,
    basisCarry: {
      ...DEFAULT_BASIS_CARRY,
      ...(bc?.params ?? {}),
    },
    trendBreakoutEnabled: tb ? Boolean(tb.enabled) : true,
    trendBreakout: {
      ...DEFAULT_TREND_BREAKOUT,
      ...(tb?.params ?? {}),
    },
    srGridEnabled: sg ? Boolean(sg.enabled) : true,
    srGrid: {
      ...DEFAULT_SR_GRID,
      ...(sg?.params ?? {}),
    },
  };
}
