import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import {
  fundingSnapshotsCollection,
  positionsCollection,
  strategyConfigsCollection,
  type StrategyConfigRow,
} from "../lib/collections";

export function BasisCarryView() {
  const { data: snapshots } = useLiveQuery({
    query: (q) => q.from({ s: fundingSnapshotsCollection }),
  });

  const { data: positions } = useLiveQuery({
    query: (q) => q.from({ p: positionsCollection }),
  });

  const { data: configs } = useLiveQuery({
    query: (q) => q.from({ c: strategyConfigsCollection }),
  });

  const bcConfig = useMemo(
    () => (configs ?? []).find((c) => c.id === "basis_carry") as StrategyConfigRow | undefined,
    [configs],
  );

  const [form, setForm] = useState({
    enabled: true,
    entryAprPct: 10.0,
    exitAprPct: 2.0,
    entryBasisBps: 8.0,
    exitBasisBps: -5.0,
    maxPaybackHours: 120,
    legSizeUsd: 1500,
    maxPairNotionalUsd: 4500,
    maxDeltaDriftUsd: 150,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!bcConfig) return;
    const p = bcConfig.params as Record<string, unknown>;
    setForm({
      enabled: bcConfig.enabled,
      entryAprPct: Number(p.entryAprPct ?? 10.0),
      exitAprPct: Number(p.exitAprPct ?? 2.0),
      entryBasisBps: Number(p.entryBasisBps ?? 8.0),
      exitBasisBps: Number(p.exitBasisBps ?? -5.0),
      maxPaybackHours: Number(p.maxPaybackHours ?? 120),
      legSizeUsd: Number(p.legSizeUsd ?? 1500),
      maxPairNotionalUsd: Number(p.maxPairNotionalUsd ?? 4500),
      maxDeltaDriftUsd: Number(p.maxDeltaDriftUsd ?? 150),
    });
  }, [bcConfig]);

  const sortedSnapshots = useMemo(
    () => [...(snapshots ?? [])].sort((a, b) => b.funding_apr_pct - a.funding_apr_pct),
    [snapshots],
  );

  // Pair up Spot + Perp legs per symbol to inspect Delta-Neutral health
  const carryPairs = useMemo(() => {
    const basisPos = (positions ?? []).filter((p) => p.strategy === "basis_carry");
    const bySym = new Map<
      string,
      { symbol: string; spotQty: number; perpQty: number; markPx: number; fundingPnl: number; totalPnl: number }
    >();
    for (const p of basisPos) {
      const cur = bySym.get(p.symbol) ?? {
        symbol: p.symbol,
        spotQty: 0,
        perpQty: 0,
        markPx: p.mark_px,
        fundingPnl: 0,
        totalPnl: 0,
      };
      if (p.leg === "spot") cur.spotQty += p.qty;
      else cur.perpQty += p.qty;
      if (p.mark_px > 0) cur.markPx = p.mark_px;
      cur.fundingPnl += p.funding_pnl;
      cur.totalPnl += p.unrealized_pnl + p.realized_pnl + p.funding_pnl;
      bySym.set(p.symbol, cur);
    }
    return Array.from(bySym.values()).filter(
      (x) => Math.abs(x.spotQty) > 1e-8 || Math.abs(x.perpQty) > 1e-8,
    );
  }, [positions]);

  async function saveParams() {
    if (!bcConfig) return;
    setSaving(true);
    try {
      const prevParams = (bcConfig.params ?? {}) as Record<string, unknown>;
      strategyConfigsCollection.update(bcConfig.id, (draft) => {
        draft.enabled = form.enabled;
        draft.params = {
          ...prevParams,
          entryAprPct: Number(form.entryAprPct),
          exitAprPct: Number(form.exitAprPct),
          entryBasisBps: Number(form.entryBasisBps),
          exitBasisBps: Number(form.exitBasisBps),
          maxPaybackHours: Number(form.maxPaybackHours),
          legSizeUsd: Number(form.legSizeUsd),
          maxPairNotionalUsd: Number(form.maxPairNotionalUsd),
          maxDeltaDriftUsd: Number(form.maxDeltaDriftUsd),
        };
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <span className="card-title">Hyperliquid Perp vs Spot Funding & Basis Scanner</span>
            <span className={`pill ${form.enabled ? "green" : "amber"}`}>
              {form.enabled ? "AUTO-CARRY ON" : "PAUSED"}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pair (Perp / Spot)</th>
                  <th className="num">Perp Mid</th>
                  <th className="num">Spot Mid</th>
                  <th className="num">Basis (bps)</th>
                  <th className="num">Funding 1h</th>
                  <th className="num">Funding APR</th>
                  <th className="num">Payback</th>
                  <th>Signal</th>
                </tr>
              </thead>
              <tbody>
                {sortedSnapshots.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="empty">
                      กำลังดึงข้อมูล Perp & Spot Funding จาก Hyperliquid...
                    </td>
                  </tr>
                ) : (
                  sortedSnapshots.map((s) => (
                    <tr key={s.symbol}>
                      <td>
                        <strong>{s.symbol}</strong>{" "}
                        <span style={{ color: "var(--dim)", fontSize: 11 }}>{s.spot_coin}</span>
                      </td>
                      <td className="num">{s.perp_mid.toLocaleString(undefined, { maximumFractionDigits: 5 })}</td>
                      <td className="num">{s.spot_mid.toLocaleString(undefined, { maximumFractionDigits: 5 })}</td>
                      <td className={`num ${s.basis_bps >= 0 ? "pos" : "neg"}`}>
                        {s.basis_bps >= 0 ? "+" : ""}
                        {s.basis_bps.toFixed(2)} bp
                      </td>
                      <td className="num">{s.funding_1h_pct.toFixed(4)}%</td>
                      <td className={`num ${s.funding_apr_pct >= form.entryAprPct ? "pos" : ""}`}>
                        <strong>{s.funding_apr_pct.toFixed(2)}%</strong>
                      </td>
                      <td className="num">
                        {s.payback_hours >= 9000 ? "∞" : `${s.payback_hours.toFixed(1)}h`}
                      </td>
                      <td>
                        <span
                          className={`pill ${
                            s.signal === "ENTER_CARRY"
                              ? "green"
                              : s.signal === "EXIT_CARRY"
                                ? "red"
                                : ""
                          }`}
                        >
                          {s.signal}
                        </span>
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
            <span className="card-title">Hot-Reload Basis Carry Config</span>
            <span className="pill cyan">Delta-Neutral</span>
          </div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <label style={{ fontWeight: 600 }}>เปิดใช้งาน Perp-Spot Basis Carry</label>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
            </div>

            <div className="form-grid">
              <div className="field">
                <label>Entry Funding APR (%)</label>
                <input
                  type="number"
                  step="1"
                  value={form.entryAprPct}
                  onChange={(e) => setForm({ ...form, entryAprPct: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Exit Funding APR (%)</label>
                <input
                  type="number"
                  step="0.5"
                  value={form.exitAprPct}
                  onChange={(e) => setForm({ ...form, exitAprPct: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Entry Basis (bps)</label>
                <input
                  type="number"
                  step="1"
                  value={form.entryBasisBps}
                  onChange={(e) => setForm({ ...form, entryBasisBps: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Max Payback (hrs)</label>
                <input
                  type="number"
                  step="12"
                  value={form.maxPaybackHours}
                  onChange={(e) => setForm({ ...form, maxPaybackHours: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Leg Size ($)</label>
                <input
                  type="number"
                  step="250"
                  value={form.legSizeUsd}
                  onChange={(e) => setForm({ ...form, legSizeUsd: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Max Pair Notional ($)</label>
                <input
                  type="number"
                  step="500"
                  value={form.maxPairNotionalUsd}
                  onChange={(e) => setForm({ ...form, maxPairNotionalUsd: Number(e.target.value) })}
                />
              </div>
            </div>

            <button className="btn btn-primary" disabled={saving || !bcConfig} onClick={saveParams}>
              {saving ? "Syncing..." : "Apply Basis Carry Parameters"}
            </button>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-head">
          <span className="card-title">Active Delta-Neutral Leg Pairs (Long Spot + Short Perp)</span>
          <span className="pill">{carryPairs.length} Active Pairs</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Symbol</th>
                <th className="num">Long Spot Qty</th>
                <th className="num">Short Perp Qty</th>
                <th className="num">Net Delta ($)</th>
                <th className="num">Accrued Funding ($)</th>
                <th className="num">Combined PnL ($)</th>
              </tr>
            </thead>
            <tbody>
              {carryPairs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty">
                    ยังไม่มีคู่ Delta-Neutral ที่เปิดอยู่ (ระบบจะเข้าอัตโนมัติเมื่อ Funding APR ≥ {form.entryAprPct}% และ Payback ≤ {form.maxPaybackHours}h)
                  </td>
                </tr>
              ) : (
                carryPairs.map((c) => {
                  const netDeltaUsd = (c.spotQty + c.perpQty) * c.markPx;
                  return (
                    <tr key={c.symbol}>
                      <td>
                        <strong>{c.symbol}</strong>
                      </td>
                      <td className="num pos">+{c.spotQty.toFixed(4)}</td>
                      <td className="num neg">{c.perpQty.toFixed(4)}</td>
                      <td className={`num ${Math.abs(netDeltaUsd) > form.maxDeltaDriftUsd ? "warn" : ""}`}>
                        ${netDeltaUsd.toFixed(2)}
                      </td>
                      <td className="num pos">+${c.fundingPnl.toFixed(4)}</td>
                      <td className={`num ${c.totalPnl >= 0 ? "pos" : "neg"}`}>
                        {c.totalPnl >= 0 ? "+" : ""}${c.totalPnl.toFixed(2)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
