import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Elysia, t } from "elysia";
import { cors } from "@elysiajs/cors";
import {
  createRiskEvent,
  type ApiToEngineMessage,
  type EngineTelemetry,
  type EngineToApiMessage,
} from "@hl-hft/core";
import { runReplayFile } from "@hl-hft/engine/replay-runner";
import { loadRuntimeConfig, sql, withTxid } from "./db";

const PORT = Number(process.env.API_PORT || 4010);
const ELECTRIC_URL = process.env.ELECTRIC_URL || "http://localhost:3001";
const RECORDINGS_DIR = resolve(import.meta.dir, "../../../recordings");

const ALLOWED_TABLES = new Set([
  "strategy_configs",
  "fills",
  "positions",
  "risk_events",
  "funding_snapshots",
]);

type GenericWs = { send: (data: string) => void };

const engineSockets = new Set<GenericWs>();
const telemetrySockets = new Set<GenericWs>();
let latestTelemetry: EngineTelemetry | null = null;

function sendToEngine(msg: ApiToEngineMessage) {
  const payload = JSON.stringify(msg);
  for (const ws of engineSockets) {
    try {
      ws.send(payload);
    } catch {
      engineSockets.delete(ws);
    }
  }
}

function broadcastTelemetry(telemetry: EngineTelemetry) {
  latestTelemetry = telemetry;
  const payload = JSON.stringify({ type: "telemetry", data: telemetry });
  for (const ws of telemetrySockets) {
    try {
      ws.send(payload);
    } catch {
      telemetrySockets.delete(ws);
    }
  }
}

async function handleEngineMessage(msg: EngineToApiMessage) {
  switch (msg.type) {
    case "telemetry": {
      broadcastTelemetry(msg.data);
      return;
    }
    case "fill": {
      const f = msg.data;
      await sql`
        INSERT INTO fills (
          id, strategy, symbol, venue, leg, side, order_type,
          price, size, notional_usd, fee_usd, edge_bps, latency_ms,
          cloid, pnl_usd, created_at
        ) VALUES (
          ${f.id}, ${f.strategy}, ${f.symbol}, ${f.venue}, ${f.leg}, ${f.side}, ${f.orderType},
          ${f.price}, ${f.size}, ${f.notionalUsd}, ${f.feeUsd}, ${f.edgeBps}, ${f.latencyMs},
          ${f.cloid}, ${f.pnlUsd}, to_timestamp(${f.ts} / 1000.0)
        )
        ON CONFLICT (id) DO NOTHING
      `;
      return;
    }
    case "markout": {
      const m = msg.data;
      if (m.horizon === "1s") {
        await sql`UPDATE fills SET markout_1s_bps = ${m.markoutBps} WHERE id = ${m.fillId}`;
      } else if (m.horizon === "5s") {
        await sql`UPDATE fills SET markout_5s_bps = ${m.markoutBps} WHERE id = ${m.fillId}`;
      } else if (m.horizon === "30s") {
        await sql`UPDATE fills SET markout_30s_bps = ${m.markoutBps} WHERE id = ${m.fillId}`;
      }
      return;
    }
    case "positions": {
      if (msg.data.length === 0) {
        await sql`DELETE FROM positions`;
        return;
      }
      for (const p of msg.data) {
        await sql`
          INSERT INTO positions (
            key, strategy, symbol, venue, leg, qty, avg_entry, mark_px,
            unrealized_pnl, realized_pnl, funding_pnl, updated_at
          ) VALUES (
            ${p.key}, ${p.strategy}, ${p.symbol}, ${p.venue}, ${p.leg},
            ${p.qty}, ${p.avgEntry}, ${p.markPx},
            ${p.unrealizedPnl}, ${p.realizedPnl}, ${p.fundingPnl},
            to_timestamp(${p.updatedAt} / 1000.0)
          )
          ON CONFLICT (key) DO UPDATE SET
            qty = EXCLUDED.qty,
            avg_entry = EXCLUDED.avg_entry,
            mark_px = EXCLUDED.mark_px,
            unrealized_pnl = EXCLUDED.unrealized_pnl,
            realized_pnl = EXCLUDED.realized_pnl,
            funding_pnl = EXCLUDED.funding_pnl,
            updated_at = EXCLUDED.updated_at
        `;
      }
      return;
    }
    case "risk_event": {
      const e = msg.data;
      await sql`
        INSERT INTO risk_events (id, severity, source, code, message, meta, created_at)
        VALUES (
          ${e.id}, ${e.severity}, ${e.source}, ${e.code}, ${e.message},
          ${sql.json(e.meta as never)}, to_timestamp(${e.ts} / 1000.0)
        )
        ON CONFLICT (id) DO NOTHING
      `;
      return;
    }
    case "funding_snapshots": {
      for (const s of msg.data) {
        await sql`
          INSERT INTO funding_snapshots (
            symbol, spot_coin, perp_mid, spot_mid, basis_bps,
            funding_1h_pct, funding_apr_pct, payback_hours, day_vol_usd, signal, updated_at
          ) VALUES (
            ${s.symbol}, ${s.spotCoin}, ${s.perpMid}, ${s.spotMid}, ${s.basisBps},
            ${s.funding1hPct}, ${s.fundingAprPct}, ${s.paybackHours}, ${s.dayVolUsd}, ${s.signal},
            to_timestamp(${s.updatedAt} / 1000.0)
          )
          ON CONFLICT (symbol) DO UPDATE SET
            spot_coin = EXCLUDED.spot_coin,
            perp_mid = EXCLUDED.perp_mid,
            spot_mid = EXCLUDED.spot_mid,
            basis_bps = EXCLUDED.basis_bps,
            funding_1h_pct = EXCLUDED.funding_1h_pct,
            funding_apr_pct = EXCLUDED.funding_apr_pct,
            payback_hours = EXCLUDED.payback_hours,
            day_vol_usd = EXCLUDED.day_vol_usd,
            signal = EXCLUDED.signal,
            updated_at = EXCLUDED.updated_at
        `;
      }
      return;
    }
  }
}

export const app = new Elysia()
  .use(
    cors({
      origin: true,
      exposeHeaders: [
        "electric-offset",
        "electric-handle",
        "electric-schema",
        "electric-cursor",
        "electric-up-to-date",
        "electric-chunk-last-offset",
      ],
    }),
  )
  .get("/api/health", async () => {
    let postgresOk = false;
    let electricOk = false;
    try {
      await sql`SELECT 1`;
      postgresOk = true;
    } catch {
      postgresOk = false;
    }
    try {
      const res = await fetch(`${ELECTRIC_URL}/v1/health`);
      electricOk = res.ok;
    } catch {
      electricOk = false;
    }
    return {
      ok: postgresOk && electricOk,
      postgresOk,
      electricOk,
      engineConnected: engineSockets.size > 0,
      telemetryClients: telemetrySockets.size,
      ts: Date.now(),
    };
  })

  // ElectricSQL Shape Proxy
  .get("/api/shapes/:table", async ({ params, request }) => {
    const table = params.table;
    if (!ALLOWED_TABLES.has(table)) {
      return new Response(JSON.stringify({ error: "Table not allowed" }), { status: 403 });
    }
    const incomingUrl = new URL(request.url);
    const upstream = new URL(`${ELECTRIC_URL}/v1/shape`);
    incomingUrl.searchParams.forEach((v, k) => upstream.searchParams.set(k, v));
    upstream.searchParams.set("table", table);

    const res = await fetch(upstream.toString(), {
      headers: { accept: request.headers.get("accept") || "application/json" },
    });

    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
    headers.set("access-control-allow-origin", "*");
    headers.set(
      "access-control-expose-headers",
      "electric-offset, electric-handle, electric-schema, electric-cursor, electric-up-to-date, electric-chunk-last-offset",
    );

    return new Response(res.body, {
      status: res.status,
      headers,
    });
  })

  // Live Strategy / Global Risk Config Mutation (returns txid for TanStack DB awaitTxId)
  .patch(
    "/api/configs/:id",
    async ({ params, body }) => {
      const { id } = params;
      const { txid } = await withTxid(async (tx) => {
        const [existing] = await tx<
          Array<{ enabled: boolean; mode: string; kill_switch: boolean; params: Record<string, unknown> }>
        >`SELECT enabled, mode, kill_switch, params FROM strategy_configs WHERE id = ${id}`;

        const nextEnabled = body.enabled ?? existing?.enabled ?? true;
        const nextMode = body.mode ?? existing?.mode ?? "paper";
        const nextKill = body.kill_switch ?? existing?.kill_switch ?? false;
        const nextParams = body.params
          ? { ...(existing?.params ?? {}), ...body.params }
          : (existing?.params ?? {});

        await tx`
          UPDATE strategy_configs
          SET enabled = ${nextEnabled},
              mode = ${nextMode},
              kill_switch = ${nextKill},
              params = ${tx.json(nextParams as never)},
              updated_at = now()
          WHERE id = ${id}
        `;

        const ev = createRiskEvent(
          "info",
          "control_plane",
          "CONFIG_UPDATED",
          `Updated ${id} (enabled=${nextEnabled}, kill=${nextKill})`,
          { id, params: nextParams },
        );
        await tx`
          INSERT INTO risk_events (id, severity, source, code, message, meta)
          VALUES (${ev.id}, ${ev.severity}, ${ev.source}, ${ev.code}, ${ev.message}, ${tx.json(ev.meta as never)})
        `;
      });

      const runtimeCfg = await loadRuntimeConfig();
      sendToEngine({ type: "sync_config", data: runtimeCfg });
      return { ok: true, txid };
    },
    {
      body: t.Object({
        enabled: t.Optional(t.Boolean()),
        mode: t.Optional(t.Union([t.Literal("paper"), t.Literal("live")])),
        kill_switch: t.Optional(t.Boolean()),
        params: t.Optional(t.Record(t.String(), t.Any())),
      }),
    },
  )

  // Instant Kill Switch Engage / Clear
  .post(
    "/api/kill-switch",
    async ({ body }) => {
      const active = body.active;
      const reason = body.reason || (active ? "Operator manual kill switch" : "Operator resumed trading");

      const { txid } = await withTxid(async (tx) => {
        await tx`
          UPDATE strategy_configs
          SET kill_switch = ${active}, updated_at = now()
          WHERE id = 'global_risk'
        `;
        const ev = createRiskEvent(
          active ? "critical" : "info",
          "operator",
          active ? "KILL_SWITCH_ENGAGED" : "KILL_SWITCH_CLEARED",
          reason,
        );
        await tx`
          INSERT INTO risk_events (id, severity, source, code, message, meta)
          VALUES (${ev.id}, ${ev.severity}, ${ev.source}, ${ev.code}, ${ev.message}, ${tx.json(ev.meta as never)})
        `;
      });

      sendToEngine({ type: "kill_switch", active, reason });
      return { ok: true, active, txid };
    },
    {
      body: t.Object({
        active: t.Boolean(),
        reason: t.Optional(t.String()),
      }),
    },
  )

  .post(
    "/api/recorder/toggle",
    ({ body }) => {
      sendToEngine({ type: "toggle_recorder", active: body.active });
      return { ok: true, active: body.active };
    },
    {
      body: t.Object({ active: t.Boolean() }),
    },
  )

  .post("/api/paper/reset", async () => {
    const { txid } = await withTxid(async (tx) => {
      await tx`DELETE FROM fills`;
      await tx`DELETE FROM positions`;
      const ev = createRiskEvent("info", "operator", "PAPER_RESET", "Cleared paper fills & positions");
      await tx`
        INSERT INTO risk_events (id, severity, source, code, message, meta)
        VALUES (${ev.id}, ${ev.severity}, ${ev.source}, ${ev.code}, ${ev.message}, ${tx.json(ev.meta as never)})
      `;
    });
    sendToEngine({ type: "reset_paper" });
    return { ok: true, txid };
  })

  // Phase 2 Live Execution & Dead-Man's Switch Controls
  .post("/api/live/deadman-ping", () => {
    sendToEngine({ type: "ping_deadman" });
    return { ok: true };
  })

  .post("/api/live/cancel-all", () => {
    sendToEngine({ type: "cancel_all_exchange" });
    return { ok: true };
  })

  // Recordings & Multi-Latency Replay Lab API
  .get("/api/recordings", () => {
    try {
      const files = readdirSync(RECORDINGS_DIR)
        .filter((f) => f.endsWith(".ndjson"))
        .map((name) => {
          const st = statSync(resolve(RECORDINGS_DIR, name));
          return {
            name,
            sizeBytes: st.size,
            modifiedAt: st.mtimeMs,
          };
        })
        .sort((a, b) => b.modifiedAt - a.modifiedAt);
      return { files };
    } catch {
      return { files: [] };
    }
  })

  .post(
    "/api/replay",
    async ({ body }) => {
      const safeName = body.file.replace(/[^a-zA-Z0-9._-]/g, "");
      if (!safeName.endsWith(".ndjson")) {
        return { ok: false, error: "Invalid recording filename", results: [] };
      }
      const fullPath = resolve(RECORDINGS_DIR, safeName);
      const latencies = body.latenciesMs?.length ? body.latenciesMs : [0, 40, 80, 150, 250];
      const runtimeCfg = await loadRuntimeConfig();
      const results = runReplayFile(fullPath, latencies, runtimeCfg);
      return { ok: true, file: safeName, results };
    },
    {
      body: t.Object({
        file: t.String(),
        latenciesMs: t.Optional(t.Array(t.Number())),
      }),
    },
  )

  // Dedicated WS channel for the Bun Execution Engine
  .ws("/ws/engine", {
    async open(ws) {
      engineSockets.add(ws as unknown as GenericWs);
      console.log("[api] engine connected (total:", engineSockets.size, ")");
      try {
        const cfg = await loadRuntimeConfig();
        ws.send(JSON.stringify({ type: "sync_config", data: cfg } satisfies ApiToEngineMessage));
      } catch (err) {
        console.error("[api] failed to push initial config to engine:", err);
      }
    },
    async message(_ws, raw) {
      try {
        const msg = (typeof raw === "string" ? JSON.parse(raw) : raw) as EngineToApiMessage;
        await handleEngineMessage(msg);
      } catch (err) {
        console.warn("[api] engine message error:", err instanceof Error ? err.message : err);
      }
    },
    close(ws) {
      engineSockets.delete(ws as unknown as GenericWs);
      console.log("[api] engine disconnected (total:", engineSockets.size, ")");
    },
  })

  // Fan-out WS channel for Mission Control UI clients
  .ws("/ws/telemetry", {
    open(ws) {
      telemetrySockets.add(ws as unknown as GenericWs);
      if (latestTelemetry) {
        ws.send(JSON.stringify({ type: "telemetry", data: latestTelemetry }));
      }
    },
    close(ws) {
      telemetrySockets.delete(ws as unknown as GenericWs);
    },
  })

  .listen({
    port: PORT,
    hostname: process.env.API_HOST || "0.0.0.0",
  });

export type App = typeof app;
console.log(`[api] HL-HFT Control Plane running on http://${process.env.API_HOST || "localhost"}:${PORT}`);
