import { useState } from "react";
import { api } from "../lib/api";
import { useTelemetry } from "../lib/telemetry-ws";

export function HeaderBar() {
  const { telemetry, wsConnected } = useTelemetry();
  const [busy, setBusy] = useState(false);

  const killActive = telemetry?.killSwitch ?? false;
  const recActive = telemetry?.recorder.active ?? false;
  const netPnl = telemetry?.totals.netPnl ?? 0;

  async function onToggleKill() {
    setBusy(true);
    try {
      await api.api["kill-switch"].post({
        active: !killActive,
        reason: !killActive ? "Manual KILL SWITCH from Mission Control" : "Manual resume from Mission Control",
      });
    } finally {
      setBusy(false);
    }
  }

  async function onToggleRec() {
    setBusy(true);
    try {
      await api.api.recorder.toggle.post({ active: !recActive });
    } finally {
      setBusy(false);
    }
  }

  async function onResetPaper() {
    if (!window.confirm("รีเซ็ต Paper Positions และ Fills ทั้งหมด?")) return;
    setBusy(true);
    try {
      await api.api.paper.reset.post();
    } finally {
      setBusy(false);
    }
  }

  return (
    <header className="topbar">
      <div className="brand">
        <span className={`brand-dot ${wsConnected && telemetry ? "" : "offline"}`} />
        <span className="brand-title">HL-HFT MISSION CONTROL</span>
        <span className={`pill ${telemetry?.live?.armed ? "red" : "cyan"}`}>
          {telemetry?.live?.armed
            ? `LIVE ${telemetry.live.network.toUpperCase()} · ${telemetry.live.transport.toUpperCase()}`
            : `PAPER (${(telemetry?.live?.network ?? "mainnet").toUpperCase()})`}
        </span>
        {telemetry?.live?.deadManActive && (
          <span className="pill green" title="Hyperliquid scheduleCancel Dead-Man's Switch active">
            DMS ON
          </span>
        )}
        <span className={`pill ${telemetry?.feeds.binanceConnected ? "green" : "amber"}`}>
          BN {telemetry?.feeds.binanceTicksPerSec ?? 0}/s
        </span>
        <span className={`pill ${telemetry?.feeds.hlConnected ? "green" : "amber"}`}>
          HL {telemetry?.feeds.hlTicksPerSec ?? 0}/s
        </span>
      </div>

      <div className="topbar-metrics">
        <div className="metric-chip">
          <label>Net PnL</label>
          <strong className={netPnl >= 0 ? "pos" : "neg"}>
            {netPnl >= 0 ? "+" : ""}${netPnl.toFixed(2)}
          </strong>
        </div>
        <div className="metric-chip">
          <label>Funding</label>
          <strong className="pos">+${(telemetry?.totals.fundingPnl ?? 0).toFixed(3)}</strong>
        </div>
        <div className="metric-chip">
          <label>Gross Notional</label>
          <strong>${(telemetry?.totals.grossNotionalUsd ?? 0).toLocaleString()}</strong>
        </div>
        <div className="metric-chip">
          <label>Exec p50 / p99</label>
          <strong>
            {telemetry?.latency.orderExecMs.p50 ?? 0}ms / {telemetry?.latency.orderExecMs.p99 ?? 0}ms
          </strong>
        </div>
        <div className="metric-chip">
          <label>Rate Bucket</label>
          <strong>{telemetry?.totals.rateLimitRemaining ?? 0}/s</strong>
        </div>
      </div>

      <div className="topbar-actions">
        <button
          className={`btn btn-rec ${recActive ? "active" : ""}`}
          disabled={busy}
          onClick={onToggleRec}
          title="บันทึก raw ticks ลงไฟล์ NDJSON ไว้ทำ Multi-Latency Replay"
        >
          ● {recActive ? `REC (${telemetry?.recorder.eventsWritten ?? 0})` : "REC TICKS"}
        </button>
        <button className="btn" disabled={busy} onClick={onResetPaper}>
          Reset Paper
        </button>
        <button
          className={`btn btn-kill ${killActive ? "armed" : ""}`}
          disabled={busy}
          onClick={onToggleKill}
        >
          {killActive ? "RESUME ENGINE" : "KILL SWITCH"}
        </button>
      </div>
    </header>
  );
}
