import { useMemo, useState } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import { api } from "../lib/api";
import {
  fillsCollection,
  positionsCollection,
  riskEventsCollection,
} from "../lib/collections";
import { useTelemetry } from "../lib/telemetry-ws";

export function FillsRiskView() {
  const { telemetry } = useTelemetry();
  const [liveBusy, setLiveBusy] = useState(false);

  const { data: fills } = useLiveQuery({
    query: (q) => q.from({ f: fillsCollection }),
  });

  const { data: positions } = useLiveQuery({
    query: (q) => q.from({ p: positionsCollection }),
  });

  const { data: events } = useLiveQuery({
    query: (q) => q.from({ r: riskEventsCollection }),
  });

  const sortedFills = useMemo(
    () =>
      [...(fills ?? [])]
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 60),
    [fills],
  );

  const activePositions = useMemo(
    () =>
      [...(positions ?? [])]
        .filter((p) => Math.abs(p.qty) > 1e-8)
        .sort((a, b) => Math.abs(b.qty * b.mark_px) - Math.abs(a.qty * a.mark_px)),
    [positions],
  );

  const sortedEvents = useMemo(
    () =>
      [...(events ?? [])]
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 40),
    [events],
  );

  const live = telemetry?.live;

  async function onPingDeadMan() {
    setLiveBusy(true);
    try {
      await api.api.live["deadman-ping"].post();
    } finally {
      setLiveBusy(false);
    }
  }

  async function onCancelAllExchange() {
    if (!window.confirm("ส่งคำสั่ง cancelAll ไปยัง Hyperliquid Exchange ทันที?")) return;
    setLiveBusy(true);
    try {
      await api.api.live["cancel-all"].post();
    } finally {
      setLiveBusy(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <section className="card">
        <div className="card-head">
          <span className="card-title">Phase 2: Live Hyperliquid Execution Adapter & Dead-Man's Switch</span>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className={`pill ${live?.armed ? "red" : "cyan"}`}>
              {live?.armed ? "ARMED (LIVE ORDERS)" : "DISARMED (PAPER SAFE)"}
            </span>
            <button
              className="btn"
              disabled={liveBusy || !live?.armed}
              onClick={onPingDeadMan}
              title={live?.armed ? "ส่ง scheduleCancel heartbeat ทันที" : "ตั้งค่า HL_EXECUTION_MODE=live + API Wallet ใน .env เพื่อใช้งาน"}
            >
              Ping Dead-Man's Switch
            </button>
            <button
              className="btn"
              disabled={liveBusy || !live?.armed}
              onClick={onCancelAllExchange}
              title={live?.armed ? "ยกเลิกออเดอร์ค้างทั้งหมดบน Hyperliquid" : "ต้อง arm Live Adapter ก่อน"}
            >
              Cancel All Exchange
            </button>
          </div>
        </div>
        <div className="card-body">
          <div className="kpi-row">
            <div className="kpi-card">
              <div className="label">Network / Transport</div>
              <div className="val" style={{ fontSize: 15 }}>
                {(live?.network ?? "mainnet").toUpperCase()} · {(live?.transport ?? "ws").toUpperCase()}
              </div>
              <div className="sub">
                WS Post: {live?.wsPostConnected ? "ON" : "STANDBY"} · Assets: {live?.assetCatalogSize ?? 0}
              </div>
            </div>
            <div className="kpi-card">
              <div className="label">API Wallet (Trade-Only)</div>
              <div className="val" style={{ fontSize: 14 }}>
                {live?.agentAddress ? `${live.agentAddress.slice(0, 8)}…${live.agentAddress.slice(-4)}` : "Not Configured"}
              </div>
              <div className="sub">
                Account: {live?.accountAddress ? `${live.accountAddress.slice(0, 8)}…${live.accountAddress.slice(-4)}` : "Paper Mode"}
              </div>
            </div>
            <div className="kpi-card">
              <div className="label">Dead-Man's Switch (scheduleCancel)</div>
              <div className={`val ${live?.deadManActive ? "pos" : ""}`} style={{ fontSize: 15 }}>
                {live?.deadManActive ? "HEARTBEAT ACTIVE" : "INACTIVE"}
              </div>
              <div className="sub">
                {live?.deadManLastError
                  ? `Err: ${live.deadManLastError.slice(0, 42)}`
                  : live?.deadManLastAckTs
                    ? `Last Ack: ${new Date(live.deadManLastAckTs).toLocaleTimeString()}`
                    : "Auto-cancels open orders if bot drops"}
              </div>
            </div>
            <div className="kpi-card">
              <div className="label">Exchange OMS / Nonce</div>
              <div className="val" style={{ fontSize: 15 }}>
                {live?.openExchangeOrders ?? 0} Open Orders
              </div>
              <div className="sub">
                Nonce: {live?.lastNonce || "—"} · Last RTT: {live?.lastActionLatencyMs != null ? `${live.lastActionLatencyMs}ms` : "—"}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <span className="card-title">Live Execution Tape & Post-Fill Markout</span>
          <span className="pill cyan">{sortedFills.length} recent fills (ElectricSQL)</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Strategy</th>
                <th>Symbol</th>
                <th>Side / Type</th>
                <th className="num">Price</th>
                <th className="num">Notional</th>
                <th className="num">Edge</th>
                <th className="num">Lat</th>
                <th className="num">Mkt +1s</th>
                <th className="num">Mkt +5s</th>
                <th className="num">Mkt +30s</th>
                <th className="num">Net PnL</th>
              </tr>
            </thead>
            <tbody>
              {sortedFills.length === 0 ? (
                <tr>
                  <td colSpan={12} className="empty">
                    ยังไม่มี execution — รอสัญญาณ Lead-Lag หรือ Basis Carry (หรือปรับลด Min Edge Buffer เพื่อทดสอบ)
                  </td>
                </tr>
              ) : (
                sortedFills.map((f) => (
                  <tr key={f.id}>
                    <td className="mono" style={{ color: "var(--dim)" }}>
                      {new Date(f.created_at).toLocaleTimeString()}
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          f.strategy === "lead_lag"
                            ? "cyan"
                            : f.strategy === "basis_carry"
                              ? "green"
                              : f.strategy === "trend_breakout"
                                ? "amber"
                                : ""
                        }`}
                      >
                        {f.strategy === "lead_lag"
                          ? "LEAD-LAG"
                          : f.strategy === "basis_carry"
                            ? "BASIS"
                            : f.strategy === "trend_breakout"
                              ? "TREND"
                              : "SR-GRID"}
                      </span>
                    </td>
                    <td>
                      <strong>{f.symbol}</strong>{" "}
                      <span style={{ color: "var(--dim)", fontSize: 10 }}>{f.leg.toUpperCase()}</span>
                    </td>
                    <td>
                      <span className={f.side === "buy" ? "pos" : "neg"} style={{ fontWeight: 700 }}>
                        {f.side.toUpperCase()}
                      </span>{" "}
                      <span style={{ color: "var(--dim)", fontSize: 10 }}>{f.order_type.toUpperCase()}</span>
                    </td>
                    <td className="num">{f.price.toLocaleString(undefined, { maximumFractionDigits: 5 })}</td>
                    <td className="num">${f.notional_usd.toFixed(0)}</td>
                    <td className="num">{f.edge_bps.toFixed(2)} bp</td>
                    <td className="num">{f.latency_ms.toFixed(0)}ms</td>
                    <td className={`num ${markoutClass(f.markout_1s_bps)}`}>{fmtMarkout(f.markout_1s_bps)}</td>
                    <td className={`num ${markoutClass(f.markout_5s_bps)}`}>{fmtMarkout(f.markout_5s_bps)}</td>
                    <td className={`num ${markoutClass(f.markout_30s_bps)}`}>{fmtMarkout(f.markout_30s_bps)}</td>
                    <td className={`num ${f.pnl_usd >= 0 ? "pos" : "neg"}`}>
                      {f.pnl_usd >= 0 ? "+" : ""}${f.pnl_usd.toFixed(3)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid-equal">
        <section className="card">
          <div className="card-head">
            <span className="card-title">Open Inventory Across Strategies</span>
            <span className="pill">{activePositions.length} open</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Strategy / Leg</th>
                  <th>Symbol</th>
                  <th className="num">Qty</th>
                  <th className="num">Entry / Mark</th>
                  <th className="num">Unrealized</th>
                  <th className="num">Funding</th>
                </tr>
              </thead>
              <tbody>
                {activePositions.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty">
                      ไม่มี position ค้างอยู่
                    </td>
                  </tr>
                ) : (
                  activePositions.map((p) => (
                    <tr key={p.key}>
                      <td>
                        {p.strategy} · <span style={{ color: "var(--dim)" }}>{p.leg}</span>
                      </td>
                      <td>
                        <strong>{p.symbol}</strong>
                      </td>
                      <td className={`num ${p.qty >= 0 ? "pos" : "neg"}`}>{p.qty}</td>
                      <td className="num">
                        {p.avg_entry.toFixed(3)} / {p.mark_px.toFixed(3)}
                      </td>
                      <td className={`num ${p.unrealized_pnl >= 0 ? "pos" : "neg"}`}>
                        {p.unrealized_pnl >= 0 ? "+" : ""}${p.unrealized_pnl.toFixed(2)}
                      </td>
                      <td className="num pos">+${p.funding_pnl.toFixed(4)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <span className="card-title">Risk Guard & Audit Events</span>
            <span className="pill">{sortedEvents.length} events</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Level</th>
                  <th>Code</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {sortedEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="empty">
                      ยังไม่มี risk event
                    </td>
                  </tr>
                ) : (
                  sortedEvents.map((e) => (
                    <tr key={e.id}>
                      <td className="mono" style={{ color: "var(--dim)" }}>
                        {new Date(e.created_at).toLocaleTimeString()}
                      </td>
                      <td>
                        <span
                          className={`pill ${
                            e.severity === "critical"
                              ? "red"
                              : e.severity === "warn"
                                ? "amber"
                                : "cyan"
                          }`}
                        >
                          {e.severity.toUpperCase()}
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>
                        {e.code}
                      </td>
                      <td style={{ whiteSpace: "normal", maxWidth: 340 }}>{e.message}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

function fmtMarkout(v: number | null) {
  if (v === null || v === undefined) return "…";
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}bp`;
}

function markoutClass(v: number | null) {
  if (v === null || v === undefined) return "";
  return v >= 0 ? "pos" : "neg";
}
