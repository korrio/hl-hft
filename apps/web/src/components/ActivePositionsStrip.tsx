import { useMemo } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import { positionsCollection } from "../lib/collections";

type TabId = "lead_lag" | "basis_carry" | "regime" | "fills_risk" | "replay";

function tabForStrategy(strategy: string): TabId {
  if (strategy === "lead_lag") return "lead_lag";
  if (strategy === "basis_carry") return "basis_carry";
  if (strategy === "trend_breakout" || strategy === "sr_grid") return "regime";
  return "fills_risk";
}

function strategyLabel(strategy: string): string {
  if (strategy === "lead_lag") return "LEAD-LAG";
  if (strategy === "basis_carry") return "BASIS";
  if (strategy === "trend_breakout") return "TREND";
  if (strategy === "sr_grid") return "SR-GRID";
  return strategy.toUpperCase();
}

export function ActivePositionsStrip({
  onSelectTab,
}: {
  onSelectTab: (tab: TabId) => void;
}) {
  const { data: positions } = useLiveQuery({
    query: (q) => q.from({ p: positionsCollection }),
  });

  const openPositions = useMemo(
    () =>
      [...(positions ?? [])]
        .filter((p) => Math.abs(p.qty) > 1e-8)
        .sort((a, b) => Math.abs(b.qty * b.mark_px) - Math.abs(a.qty * a.mark_px)),
    [positions],
  );

  const totalUnrealized = useMemo(
    () => openPositions.reduce((sum, p) => sum + p.unrealized_pnl, 0),
    [openPositions],
  );

  return (
    <div className="pos-strip">
      <div className="pos-strip-head">
        <span className="pos-strip-title">OPEN POSITIONS ({openPositions.length})</span>
        {openPositions.length > 0 && (
          <span className={`mono ${totalUnrealized >= 0 ? "pos" : "neg"}`} style={{ fontSize: 12, fontWeight: 700 }}>
            uPnL {totalUnrealized >= 0 ? "+" : ""}${totalUnrealized.toFixed(2)}
          </span>
        )}
        <button
          className="pos-strip-link"
          onClick={() => onSelectTab("fills_risk")}
          title="ดูรายละเอียดทั้งหมดในแท็บ Execution Tape & Risk Guard"
        >
          Full Inventory →
        </button>
      </div>

      {openPositions.length === 0 ? (
        <div className="pos-strip-empty">All flat — ยังไม่มี position ที่เปิดค้างอยู่</div>
      ) : (
        <div className="pos-chips">
          {openPositions.map((p) => {
            const isLong = p.qty > 0;
            const ntl = Math.abs(p.qty * (p.mark_px || p.avg_entry));
            return (
              <button
                key={p.key}
                className={`pos-chip ${isLong ? "long" : "short"}`}
                onClick={() => onSelectTab(tabForStrategy(p.strategy))}
                title={`คลิกเพื่อเปิดแท็บ ${strategyLabel(p.strategy)}`}
              >
                <div className="pos-chip-top">
                  <span className={`pill ${isLong ? "green" : "red"}`} style={{ padding: "1px 6px", fontSize: 10 }}>
                    {isLong ? "LONG" : "SHORT"} {p.leg.toUpperCase()}
                  </span>
                  <strong>{p.symbol}</strong>
                  <span className="pos-chip-strat">{strategyLabel(p.strategy)}</span>
                </div>
                <div className="pos-chip-mid mono">
                  <span>
                    {p.qty > 0 ? "+" : ""}
                    {p.qty.toLocaleString(undefined, { maximumFractionDigits: 4 })} (${ntl.toFixed(0)})
                  </span>
                  <span className={p.unrealized_pnl >= 0 ? "pos" : "neg"} style={{ fontWeight: 700 }}>
                    {p.unrealized_pnl >= 0 ? "+" : ""}${p.unrealized_pnl.toFixed(2)}
                  </span>
                </div>
                <div className="pos-chip-sub mono">
                  <span>
                    Entry {p.avg_entry.toFixed(4)} → Mark {p.mark_px.toFixed(4)}
                  </span>
                  {Math.abs(p.funding_pnl) > 1e-6 && (
                    <span className="pos">Fnd {p.funding_pnl >= 0 ? "+" : ""}${p.funding_pnl.toFixed(4)}</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
