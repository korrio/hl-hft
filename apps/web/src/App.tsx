import { useState } from "react";
import { HeaderBar } from "./components/HeaderBar";
import { ActivePositionsStrip } from "./components/ActivePositionsStrip";
import { LeadLagView } from "./components/LeadLagView";
import { BasisCarryView } from "./components/BasisCarryView";
import { FillsRiskView } from "./components/FillsRiskView";
import { ReplayLabView } from "./components/ReplayLabView";
import { RegimeStrategiesView } from "./components/RegimeStrategiesView";
import { TelemetryProvider, useTelemetry } from "./lib/telemetry-ws";

type TabId = "lead_lag" | "basis_carry" | "regime" | "fills_risk" | "replay";

function Shell() {
  const [tab, setTab] = useState<TabId>("lead_lag");
  const { telemetry } = useTelemetry();

  return (
    <div className="shell">
      <HeaderBar />

      <nav className="tabs">
        <button className={`tab ${tab === "lead_lag" ? "active" : ""}`} onClick={() => setTab("lead_lag")}>
          1. Cross-Exchange Lead-Lag
        </button>
        <button className={`tab ${tab === "basis_carry" ? "active" : ""}`} onClick={() => setTab("basis_carry")}>
          2. Funding &amp; Perp-Spot Basis
        </button>
        <button className={`tab ${tab === "regime" ? "active" : ""}`} onClick={() => setTab("regime")}>
          3. Trend Breakout &amp; S/R Grid
        </button>
        <button className={`tab ${tab === "fills_risk" ? "active" : ""}`} onClick={() => setTab("fills_risk")}>
          4. Execution Tape &amp; Risk Guard
        </button>
        <button className={`tab ${tab === "replay" ? "active" : ""}`} onClick={() => setTab("replay")}>
          5. Multi-Latency Replay Lab
        </button>
      </nav>

      <main className="main">
        {telemetry?.killSwitch && (
          <div className="kill-banner">
            <span>
              ⚠ KILL SWITCH ENGAGED — ออเดอร์ค้างทั้งหมดถูกยกเลิกและระงับการส่งออเดอร์ใหม่ชั่วคราว
            </span>
            <span className="pill red">HALTED</span>
          </div>
        )}

        <ActivePositionsStrip onSelectTab={setTab} />

        {tab === "lead_lag" && <LeadLagView />}
        {tab === "basis_carry" && <BasisCarryView />}
        {tab === "regime" && <RegimeStrategiesView />}
        {tab === "fills_risk" && <FillsRiskView />}
        {tab === "replay" && <ReplayLabView />}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <TelemetryProvider>
      <Shell />
    </TelemetryProvider>
  );
}
