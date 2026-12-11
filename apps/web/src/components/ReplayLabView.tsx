import { useEffect, useState } from "react";
import type { ReplayLatencyResult } from "@hl-hft/core";
import { api } from "../lib/api";
import { useTelemetry } from "../lib/telemetry-ws";

interface RecordingFile {
  name: string;
  sizeBytes: number;
  modifiedAt: number;
}

export function ReplayLabView() {
  const { telemetry } = useTelemetry();
  const [files, setFiles] = useState<RecordingFile[]>([]);
  const [selected, setSelected] = useState("");
  const [latInput, setLatInput] = useState("0, 40, 80, 150, 250");
  const [results, setResults] = useState<ReplayLatencyResult[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refreshFiles() {
    const res = await api.api.recordings.get();
    const list = res.data?.files ?? [];
    setFiles(list);
    if (!selected && list.length > 0) setSelected(list[0].name);
  }

  useEffect(() => {
    void refreshFiles();
  }, [telemetry?.recorder.active]);

  async function runReplay() {
    if (!selected) return;
    setRunning(true);
    setError(null);
    try {
      const latenciesMs = latInput
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      const res = await api.api.replay.post({
        file: selected,
        latenciesMs: latenciesMs.length ? latenciesMs : [0, 40, 80, 150, 250],
      });
      if (res.data?.ok) {
        setResults(res.data.results as ReplayLatencyResult[]);
      } else {
        setError("Replay failed");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Replay error");
    } finally {
      setRunning(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <section className="card">
        <div className="card-head">
          <span className="card-title">Multi-Latency Deterministic Replay Lab (Edge Decay Tester)</span>
          <button className="btn" onClick={refreshFiles}>
            Refresh Recordings
          </button>
        </div>
        <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <p style={{ margin: 0, color: "var(--muted)" }}>
            กดปุ่ม <strong>REC TICKS</strong> ด้านบนเพื่ออัด raw orderbook ticks จริงจาก Binance & Hyperliquid สัก 30–60 วินาที แล้วกดหยุด จากนั้นรัน Replay เทียบผลกำไรที่ความหน่วง{" "}
            <span className="mono">0ms vs 40ms vs 80ms vs 150ms vs 250ms</span> ด้วยโค้ด strategy ชุดเดียวกับของจริง 100%
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
            <div className="field" style={{ minWidth: 280, flex: 1 }}>
              <label>Recorded NDJSON Session</label>
              <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                {files.length === 0 && <option value="">— ยังไม่มีไฟล์อัด (กด REC TICKS ด้านบนก่อน) —</option>}
                {files.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name} ({(f.sizeBytes / 1024).toFixed(1)} KB)
                  </option>
                ))}
              </select>
            </div>

            <div className="field" style={{ minWidth: 240 }}>
              <label>Latencies to Compare (ms, comma-separated)</label>
              <input value={latInput} onChange={(e) => setLatInput(e.target.value)} />
            </div>

            <button className="btn btn-primary" disabled={running || !selected} onClick={runReplay}>
              {running ? "Running Replay..." : "Run Latency Sweep"}
            </button>
          </div>

          {error && <div className="neg">{error}</div>}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <span className="card-title">Latency Sensitivity Report</span>
          <span className="pill cyan">Same Core Strategy + SimBroker</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="num">Latency</th>
                <th className="num">Events</th>
                <th className="num">Fills (LL/Basis)</th>
                <th className="num">Gross PnL</th>
                <th className="num">Fees</th>
                <th className="num">Funding</th>
                <th className="num">Net PnL</th>
                <th className="num">Avg Edge</th>
                <th className="num">Markout +1s</th>
                <th className="num">Markout +5s</th>
                <th className="num">Win Rate</th>
              </tr>
            </thead>
            <tbody>
              {results.length === 0 ? (
                <tr>
                  <td colSpan={11} className="empty">
                    เลือกไฟล์ที่อัดไว้แล้วกด <strong>Run Latency Sweep</strong> เพื่อดูการเสื่อมของ edge ตาม latency
                  </td>
                </tr>
              ) : (
                results.map((r) => (
                  <tr key={r.latencyMs}>
                    <td className="num">
                      <strong>{r.latencyMs} ms</strong>
                    </td>
                    <td className="num">{r.eventsProcessed.toLocaleString()}</td>
                    <td className="num">
                      {r.fillCount} ({r.leadLagFills}/{r.basisFills})
                    </td>
                    <td className={`num ${r.grossPnlUsd >= 0 ? "pos" : "neg"}`}>
                      ${r.grossPnlUsd.toFixed(3)}
                    </td>
                    <td className="num neg">-${r.feesUsd.toFixed(3)}</td>
                    <td className="num pos">+${r.fundingPnlUsd.toFixed(4)}</td>
                    <td className={`num ${r.netPnlUsd >= 0 ? "pos" : "neg"}`}>
                      <strong>
                        {r.netPnlUsd >= 0 ? "+" : ""}${r.netPnlUsd.toFixed(3)}
                      </strong>
                    </td>
                    <td className="num">{r.avgEdgeBps.toFixed(2)} bp</td>
                    <td className={`num ${(r.avgMarkout1sBps ?? 0) >= 0 ? "pos" : "neg"}`}>
                      {r.avgMarkout1sBps !== null ? `${r.avgMarkout1sBps.toFixed(2)} bp` : "—"}
                    </td>
                    <td className={`num ${(r.avgMarkout5sBps ?? 0) >= 0 ? "pos" : "neg"}`}>
                      {r.avgMarkout5sBps !== null ? `${r.avgMarkout5sBps.toFixed(2)} bp` : "—"}
                    </td>
                    <td className="num">{r.winRatePct.toFixed(1)}%</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
