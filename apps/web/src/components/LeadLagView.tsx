import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import {
  fillsCollection,
  strategyConfigsCollection,
  type StrategyConfigRow,
} from "../lib/collections";
import { useTelemetry } from "../lib/telemetry-ws";
import { Sparkline } from "./Sparkline";

export function LeadLagView() {
  const { telemetry } = useTelemetry();

  const { data: configs } = useLiveQuery({
    query: (q) => q.from({ c: strategyConfigsCollection }),
  });

  const { data: allFills } = useLiveQuery({
    query: (q) => q.from({ f: fillsCollection }),
  });

  const llConfig = useMemo(
    () => (configs ?? []).find((c) => c.id === "lead_lag") as StrategyConfigRow | undefined,
    [configs],
  );
  const grConfig = useMemo(
    () => (configs ?? []).find((c) => c.id === "global_risk") as StrategyConfigRow | undefined,
    [configs],
  );

  const [form, setForm] = useState({
    enabled: true,
    executionStyle: "taker_ioc",
    minEdgeBps: 2.2,
    takeProfitBps: 3.0,
    stopLossBps: 12.0,
    maxHoldMs: 45000,
    ewmaAlpha: 0.04,
    orderSizeUsd: 1000,
    maxInventoryUsd: 3000,
    cooldownMs: 1500,
    simulatedLatencyMs: 65,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!llConfig) return;
    const p = llConfig.params as Record<string, unknown>;
    const gp = (grConfig?.params ?? {}) as Record<string, unknown>;
    setForm({
      enabled: llConfig.enabled,
      executionStyle: String(p.executionStyle ?? "taker_ioc"),
      minEdgeBps: Number(p.minEdgeBps ?? 2.2),
      takeProfitBps: Number(p.takeProfitBps ?? 3.0),
      stopLossBps: Number(p.stopLossBps ?? 12.0),
      maxHoldMs: Number(p.maxHoldMs ?? 45000),
      ewmaAlpha: Number(p.ewmaAlpha ?? 0.04),
      orderSizeUsd: Number(p.orderSizeUsd ?? 1000),
      maxInventoryUsd: Number(p.maxInventoryUsd ?? 3000),
      cooldownMs: Number(p.cooldownMs ?? 1500),
      simulatedLatencyMs: Number(gp.simulatedLatencyMs ?? 65),
    });
  }, [llConfig, grConfig]);

  const markoutStats = useMemo(() => {
    const llFills = (allFills ?? []).filter((f) => f.strategy === "lead_lag");
    const avg = (vals: number[]) =>
      vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const m1 = llFills.map((f) => f.markout_1s_bps).filter((v): v is number => v !== null);
    const m5 = llFills.map((f) => f.markout_5s_bps).filter((v): v is number => v !== null);
    const m30 = llFills.map((f) => f.markout_30s_bps).filter((v): v is number => v !== null);
    return {
      count: llFills.length,
      avgEdge: avg(llFills.map((f) => f.edge_bps)),
      m1: avg(m1),
      m5: avg(m5),
      m30: avg(m30),
    };
  }, [allFills]);

  async function saveParams() {
    if (!llConfig) return;
    setSaving(true);
    try {
      const prevLlParams = (llConfig.params ?? {}) as Record<string, unknown>;
      strategyConfigsCollection.update(llConfig.id, (draft) => {
        draft.enabled = form.enabled;
        draft.params = {
          ...prevLlParams,
          executionStyle: form.executionStyle,
          minEdgeBps: Number(form.minEdgeBps),
          takeProfitBps: Number(form.takeProfitBps),
          stopLossBps: Number(form.stopLossBps),
          maxHoldMs: Number(form.maxHoldMs),
          ewmaAlpha: Number(form.ewmaAlpha),
          orderSizeUsd: Number(form.orderSizeUsd),
          maxInventoryUsd: Number(form.maxInventoryUsd),
          cooldownMs: Number(form.cooldownMs),
        };
      });

      if (grConfig) {
        const prevGrParams = (grConfig.params ?? {}) as Record<string, unknown>;
        strategyConfigsCollection.update(grConfig.id, (draft) => {
          draft.params = {
            ...prevGrParams,
            simulatedLatencyMs: Number(form.simulatedLatencyMs),
          };
        });
      }
    } finally {
      setSaving(false);
    }
  }

  const rows = telemetry?.leadLag ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="kpi-row">
        <div className="kpi-card">
          <div className="label">Lead-Lag Fills</div>
          <div className="val">{markoutStats.count}</div>
          <div className="sub">
            Avg Signal Edge: {markoutStats.avgEdge !== null ? `${markoutStats.avgEdge.toFixed(2)} bps` : "—"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="label">Markout +1s</div>
          <div className={`val ${(markoutStats.m1 ?? 0) >= 0 ? "pos" : "neg"}`}>
            {markoutStats.m1 !== null ? `${markoutStats.m1 >= 0 ? "+" : ""}${markoutStats.m1.toFixed(2)} bp` : "—"}
          </div>
          <div className="sub">วัด alpha หลัง fill 1 วินาที</div>
        </div>
        <div className="kpi-card">
          <div className="label">Markout +5s</div>
          <div className={`val ${(markoutStats.m5 ?? 0) >= 0 ? "pos" : "neg"}`}>
            {markoutStats.m5 !== null ? `${markoutStats.m5 >= 0 ? "+" : ""}${markoutStats.m5.toFixed(2)} bp` : "—"}
          </div>
          <div className="sub">วัด adverse selection ที่ 5s</div>
        </div>
        <div className="kpi-card">
          <div className="label">Markout +30s</div>
          <div className={`val ${(markoutStats.m30 ?? 0) >= 0 ? "pos" : "neg"}`}>
            {markoutStats.m30 !== null ? `${markoutStats.m30 >= 0 ? "+" : ""}${markoutStats.m30.toFixed(2)} bp` : "—"}
          </div>
          <div className="sub">แนวโน้มหลังถือ 30 วินาที</div>
        </div>
        <div className="kpi-card">
          <div className="label">Feed Latency (p50)</div>
          <div className="val">
            {telemetry?.latency.binanceFeedMs.p50 ?? 0} / {telemetry?.latency.hlFeedMs.p50 ?? 0}ms
          </div>
          <div className="sub">Binance Futures / Hyperliquid</div>
        </div>
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <span className="card-title">Live Cross-Exchange Signal Matrix (Binance Futures → HL Perp)</span>
            <span className={`pill ${form.enabled ? "green" : "amber"}`}>
              {form.enabled ? "ACTIVE" : "PAUSED"}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th className="num">Binance Mid</th>
                  <th className="num">HL Bid / Ask</th>
                  <th className="num">EWMA Basis</th>
                  <th className="num">Long Edge</th>
                  <th className="num">Short Edge</th>
                  <th className="num">Position</th>
                  <th>Alpha Trail</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="empty">
                      กำลังเชื่อมต่อ Binance Futures & Hyperliquid BBO...
                    </td>
                  </tr>
                ) : (
                  rows.map((r) => (
                    <tr key={r.symbol}>
                      <td>
                        <strong>{r.symbol}</strong>
                        <div style={{ fontSize: 10, color: "var(--dim)" }}>
                          warmup {r.warmupCount} · {r.bnAgeMs >= 0 ? `${r.bnAgeMs}ms` : "—"}
                        </div>
                      </td>
                      <td className="num">{r.bnMid ? r.bnMid.toLocaleString(undefined, { maximumFractionDigits: 4 }) : "—"}</td>
                      <td className="num">
                        {r.hlBid ? `${r.hlBid.toLocaleString(undefined, { maximumFractionDigits: 4 })} / ${r.hlAsk.toLocaleString(undefined, { maximumFractionDigits: 4 })}` : "—"}
                      </td>
                      <td className="num">
                        {r.ewmaBasis >= 0 ? "+" : ""}
                        {r.ewmaBasis.toFixed(3)}
                        <div style={{ fontSize: 10, color: "var(--dim)" }}>raw {r.rawSpreadBps.toFixed(1)} bp</div>
                      </td>
                      <td className={`num ${r.longEdgeBps >= form.minEdgeBps ? "pos" : ""}`}>
                        {r.longEdgeBps >= 0 ? "+" : ""}
                        {r.longEdgeBps.toFixed(2)} bp
                      </td>
                      <td className={`num ${r.shortEdgeBps >= form.minEdgeBps ? "neg" : ""}`}>
                        {r.shortEdgeBps >= 0 ? "+" : ""}
                        {r.shortEdgeBps.toFixed(2)} bp
                      </td>
                      <td className={`num ${r.positionQty > 0 ? "pos" : r.positionQty < 0 ? "neg" : ""}`}>
                        {r.positionQty !== 0 ? `${r.positionQty} ($${r.positionNotionalUsd})` : "0"}
                      </td>
                      <td>
                        <Sparkline values={r.history} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <span className="card-title">Hot-Reload Lead-Lag Config</span>
            <span className="pill cyan">ElectricSQL Sync</span>
          </div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <label style={{ fontWeight: 600 }}>เปิดใช้งาน Lead-Lag Strategy</label>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
            </div>

            <div className="form-grid">
              <div className="field">
                <label>Execution Mode</label>
                <select
                  value={form.executionStyle}
                  onChange={(e) => setForm({ ...form, executionStyle: e.target.value })}
                >
                  <option value="taker_ioc">Taker IOC (Cross Book)</option>
                  <option value="maker_alo">Maker ALO (Post-Only)</option>
                </select>
              </div>
              <div className="field">
                <label>Sim Latency (ms)</label>
                <input
                  type="number"
                  value={form.simulatedLatencyMs}
                  onChange={(e) => setForm({ ...form, simulatedLatencyMs: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Min Edge Buffer (bps)</label>
                <input
                  type="number"
                  step="0.2"
                  value={form.minEdgeBps}
                  onChange={(e) => setForm({ ...form, minEdgeBps: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>EWMA Alpha (0.01-0.3)</label>
                <input
                  type="number"
                  step="0.01"
                  value={form.ewmaAlpha}
                  onChange={(e) => setForm({ ...form, ewmaAlpha: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Take Profit (bps)</label>
                <input
                  type="number"
                  step="0.5"
                  value={form.takeProfitBps}
                  onChange={(e) => setForm({ ...form, takeProfitBps: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Stop Loss (bps)</label>
                <input
                  type="number"
                  step="0.5"
                  value={form.stopLossBps}
                  onChange={(e) => setForm({ ...form, stopLossBps: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Order Size ($)</label>
                <input
                  type="number"
                  step="100"
                  value={form.orderSizeUsd}
                  onChange={(e) => setForm({ ...form, orderSizeUsd: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Max Inventory ($)</label>
                <input
                  type="number"
                  step="500"
                  value={form.maxInventoryUsd}
                  onChange={(e) => setForm({ ...form, maxInventoryUsd: Number(e.target.value) })}
                />
              </div>
            </div>

            <button className="btn btn-primary" disabled={saving || !llConfig} onClick={saveParams}>
              {saving ? "Syncing to Engine..." : "Apply Live Parameters"}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
