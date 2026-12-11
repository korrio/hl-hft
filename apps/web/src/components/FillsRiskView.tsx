import { useMemo } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import {
  fillsCollection,
  positionsCollection,
  riskEventsCollection,
} from "../lib/collections";

export function FillsRiskView() {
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

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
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
                      <span className={`pill ${f.strategy === "lead_lag" ? "cyan" : "green"}`}>
                        {f.strategy === "lead_lag" ? "LEAD-LAG" : "BASIS"}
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
