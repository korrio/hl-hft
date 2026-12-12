import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "@tanstack/react-db";
import { strategyConfigsCollection, type StrategyConfigRow } from "../lib/collections";
import { useTelemetry } from "../lib/telemetry-ws";

export function RegimeStrategiesView() {
  const { telemetry } = useTelemetry();

  const { data: configs } = useLiveQuery({
    query: (q) => q.from({ c: strategyConfigsCollection }),
  });

  const tbConfig = useMemo(
    () => (configs ?? []).find((c) => c.id === "trend_breakout") as StrategyConfigRow | undefined,
    [configs],
  );
  const sgConfig = useMemo(
    () => (configs ?? []).find((c) => c.id === "sr_grid") as StrategyConfigRow | undefined,
    [configs],
  );

  const [tbForm, setTbForm] = useState({
    enabled: true,
    adxMin: 20,
    lookback: 20,
    slAtr: 2.0,
    trailAtr: 3.0,
    orderSizeUsd: 1000,
  });

  const [sgForm, setSgForm] = useState({
    enabled: true,
    initialSizeUsd: 300,
    maxOrders: 4,
    priceDropPct: 1.5,
    sizeMultiplier: 1.0,
    targetProfitUsd: 1.5,
    stopLossPct: 3.0,
    minConfidence: 60,
    useBtcFilter: true,
    useAtrBand: true,
  });

  useEffect(() => {
    if (tbConfig) {
      const p = (tbConfig.params ?? {}) as Record<string, unknown>;
      setTbForm({
        enabled: tbConfig.enabled,
        adxMin: Number(p.adxMin ?? 20),
        lookback: Number(p.lookback ?? 20),
        slAtr: Number(p.slAtr ?? 2.0),
        trailAtr: Number(p.trailAtr ?? 3.0),
        orderSizeUsd: Number(p.orderSizeUsd ?? 1000),
      });
    }
    if (sgConfig) {
      const p = (sgConfig.params ?? {}) as Record<string, unknown>;
      setSgForm({
        enabled: sgConfig.enabled,
        initialSizeUsd: Number(p.initialSizeUsd ?? 300),
        maxOrders: Number(p.maxOrders ?? 4),
        priceDropPct: Number(p.priceDropPct ?? 1.5),
        sizeMultiplier: Number(p.sizeMultiplier ?? 1.0),
        targetProfitUsd: Number(p.targetProfitUsd ?? 1.5),
        stopLossPct: Number(p.stopLossPct ?? 3.0),
        minConfidence: Number(p.minConfidence ?? 60),
        useBtcFilter: Boolean(p.useBtcFilter ?? true),
        useAtrBand: Boolean(p.useAtrBand ?? true),
      });
    }
  }, [tbConfig, sgConfig]);

  function saveTrendBreakout() {
    if (!tbConfig) return;
    const prev = (tbConfig.params ?? {}) as Record<string, unknown>;
    strategyConfigsCollection.update(tbConfig.id, (draft) => {
      draft.enabled = tbForm.enabled;
      draft.params = {
        ...prev,
        adxMin: Number(tbForm.adxMin),
        lookback: Number(tbForm.lookback),
        slAtr: Number(tbForm.slAtr),
        trailAtr: Number(tbForm.trailAtr),
        orderSizeUsd: Number(tbForm.orderSizeUsd),
      };
    });
  }

  function saveSRGrid() {
    if (!sgConfig) return;
    const prev = (sgConfig.params ?? {}) as Record<string, unknown>;
    strategyConfigsCollection.update(sgConfig.id, (draft) => {
      draft.enabled = sgForm.enabled;
      draft.params = {
        ...prev,
        initialSizeUsd: Number(sgForm.initialSizeUsd),
        maxOrders: Number(sgForm.maxOrders),
        priceDropPct: Number(sgForm.priceDropPct),
        sizeMultiplier: Number(sgForm.sizeMultiplier),
        targetProfitUsd: Number(sgForm.targetProfitUsd),
        stopLossPct: Number(sgForm.stopLossPct),
        minConfidence: Number(sgForm.minConfidence),
        useBtcFilter: sgForm.useBtcFilter,
        useAtrBand: sgForm.useAtrBand,
      };
    });
  }

  const regime = telemetry?.regime;
  const tbRows = telemetry?.trendBreakout ?? [];
  const sgRows = telemetry?.srGrid ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Regime & Circuit Breakers (from hype-lite-v2 risk_manager.py, symmetric BTC fix) */}
      <div className="kpi-row">
        <div className="kpi-card">
          <div className="label">BTC 1h Trend (Symmetric Filter)</div>
          <div
            className={`val ${
              regime?.btcTrend === "BULLISH"
                ? "pos"
                : regime?.btcTrend === "BEARISH"
                  ? "neg"
                  : ""
            }`}
          >
            {regime?.btcTrend ?? "WARMING"}
          </div>
          <div className="sub">
            EMA20: {regime?.btcEma20 ? `$${regime.btcEma20.toLocaleString()}` : "—"} / EMA50:{" "}
            {regime?.btcEma50 ? `$${regime.btcEma50.toLocaleString()}` : "—"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="label">Daily Loss Cap (3.0%)</div>
          <div className={`val ${regime?.dailyStopActive ? "neg" : "pos"}`}>
            {(regime?.dailyLossPct ?? 0).toFixed(2)}%
          </div>
          <div className="sub">{regime?.dailyStopActive ? "DAILY STOP TRIGGERED" : "Within daily limit"}</div>
        </div>
        <div className="kpi-card">
          <div className="label">Peak Drawdown Breaker (5.0%)</div>
          <div className={`val ${regime?.emergencyStopActive ? "neg" : "pos"}`}>
            {(regime?.drawdownPct ?? 0).toFixed(2)}%
          </div>
          <div className="sub">
            {regime?.emergencyStopActive ? "CIRCUIT BREAKER TRIPPED" : "Normal (OK)"}
          </div>
        </div>
        <div className="kpi-card">
          <div className="label">5m ATR Volatility Band</div>
          <div className="val" style={{ fontSize: 14 }}>
            HYPE {(regime?.atr5mPctBySymbol?.HYPE ?? 0).toFixed(2)}% · BTC{" "}
            {(regime?.atr5mPctBySymbol?.BTC ?? 0).toFixed(2)}%
          </div>
          <div className="sub">
            ETH {(regime?.atr5mPctBySymbol?.ETH ?? 0).toFixed(2)}% · SOL{" "}
            {(regime?.atr5mPctBySymbol?.SOL ?? 0).toFixed(2)}%
          </div>
        </div>
      </div>

      {/* Strategy #3: 1h Trend Breakout (No Martingale, Positive Skew) */}
      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <span className="card-title">Strategy #3: 1h Trend Breakout (EMA20/100 + ADX + ATR Trail)</span>
            <span className={`pill ${tbForm.enabled ? "green" : "amber"}`}>
              {tbForm.enabled ? "ACTIVE · ZERO MARTINGALE" : "PAUSED"}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th className="num">Close</th>
                  <th className="num">EMA20 / EMA100</th>
                  <th className="num">ADX(14)</th>
                  <th className="num">20-Bar Range</th>
                  <th>Signal / Active Trail</th>
                </tr>
              </thead>
              <tbody>
                {tbRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty">
                      กำลังโหลด 250 แท่ง 1h จาก Hyperliquid candleSnapshot...
                    </td>
                  </tr>
                ) : (
                  tbRows.map((r) => (
                    <tr key={r.symbol}>
                      <td>
                        <strong>{r.symbol}</strong>
                        <div style={{ fontSize: 10, color: "var(--dim)" }}>
                          {r.barsLoaded} bars · {r.slopeDir}
                        </div>
                      </td>
                      <td className="num">{r.close ? r.close.toLocaleString(undefined, { maximumFractionDigits: 4 }) : "—"}</td>
                      <td className="num">
                        {r.emaFast ? `${r.emaFast.toFixed(2)} / ${r.emaSlow.toFixed(2)}` : "—"}
                      </td>
                      <td className={`num ${r.adx >= tbForm.adxMin ? "pos" : ""}`}>
                        {r.adx.toFixed(1)}
                      </td>
                      <td className="num">
                        {r.priorLow ? `${r.priorLow.toFixed(2)} – ${r.priorHigh.toFixed(2)}` : "—"}
                      </td>
                      <td style={{ whiteSpace: "normal", maxWidth: 260 }}>
                        {r.activeSide ? (
                          <div>
                            <span className={`pill ${r.activeSide === "LONG" ? "green" : "red"}`}>
                              {r.activeSide} @ {r.entryPx}
                            </span>{" "}
                            <span className="mono" style={{ fontSize: 11, color: "var(--amber)" }}>
                              Trail SL: {r.trailingStopPx}
                            </span>
                          </div>
                        ) : (
                          <div>
                            <span
                              className={`pill ${
                                r.signal === "LONG" ? "green" : r.signal === "SHORT" ? "red" : ""
                              }`}
                            >
                              {r.signal}
                            </span>{" "}
                            <span style={{ fontSize: 11, color: "var(--muted)" }}>{r.reason}</span>
                          </div>
                        )}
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
            <span className="card-title">Trend Breakout Config</span>
            <span className="pill cyan">Positive Skew</span>
          </div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label style={{ fontWeight: 600 }}>เปิดใช้งาน Trend Breakout</label>
              <input
                type="checkbox"
                checked={tbForm.enabled}
                onChange={(e) => setTbForm({ ...tbForm, enabled: e.target.checked })}
              />
            </div>
            <div className="form-grid">
              <div className="field">
                <label>ADX Minimum</label>
                <input
                  type="number"
                  value={tbForm.adxMin}
                  onChange={(e) => setTbForm({ ...tbForm, adxMin: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Breakout Lookback</label>
                <input
                  type="number"
                  value={tbForm.lookback}
                  onChange={(e) => setTbForm({ ...tbForm, lookback: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Initial Stop (×ATR)</label>
                <input
                  type="number"
                  step="0.5"
                  value={tbForm.slAtr}
                  onChange={(e) => setTbForm({ ...tbForm, slAtr: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Trailing Stop (×ATR)</label>
                <input
                  type="number"
                  step="0.5"
                  value={tbForm.trailAtr}
                  onChange={(e) => setTbForm({ ...tbForm, trailAtr: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Order Size ($)</label>
                <input
                  type="number"
                  step="100"
                  value={tbForm.orderSizeUsd}
                  onChange={(e) => setTbForm({ ...tbForm, orderSizeUsd: Number(e.target.value) })}
                />
              </div>
            </div>
            <button className="btn btn-primary" disabled={!tbConfig} onClick={saveTrendBreakout}>
              Apply Trend Breakout Config
            </button>
          </div>
        </section>
      </div>

      {/* Strategy #4: 5m S/R + Stochastic Passive ALO Grid */}
      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <span className="card-title">Strategy #4: 5m S/R + Stochastic Passive ALO Grid</span>
            <span className={`pill ${sgForm.sizeMultiplier > 1.01 ? "amber" : "green"}`}>
              {sgForm.sizeMultiplier > 1.01
                ? `MARTINGALE ${sgForm.sizeMultiplier}x`
                : "FLAT GRID 1.0x (SAFE)"}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th className="num">Stoch K/D</th>
                  <th className="num">Nearest S / R</th>
                  <th className="num">ATR · StepScale</th>
                  <th className="num">Conf</th>
                  <th>Status / Dynamic TP &amp; SL</th>
                </tr>
              </thead>
              <tbody>
                {sgRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty">
                      กำลังโหลด 100 แท่ง 5m จาก Hyperliquid candleSnapshot...
                    </td>
                  </tr>
                ) : (
                  sgRows.map((r) => (
                    <tr key={r.symbol}>
                      <td>
                        <strong>{r.symbol}</strong>
                        <div style={{ fontSize: 10, color: "var(--dim)" }}>{r.srSignal}</div>
                      </td>
                      <td className="num">
                        {r.stoK} / {r.stoD}
                      </td>
                      <td className="num">
                        <span className="pos">{r.nearestSupport ?? "—"}</span> /{" "}
                        <span className="neg">{r.nearestResistance ?? "—"}</span>
                      </td>
                      <td className="num">
                        {r.atrPct.toFixed(2)}% · {r.stepScale}x
                      </td>
                      <td className={`num ${r.confidence >= sgForm.minConfidence ? "pos" : ""}`}>
                        {r.confidence}%
                      </td>
                      <td style={{ whiteSpace: "normal", maxWidth: 280 }}>
                        {r.activeSide ? (
                          <div>
                            <span className={`pill ${r.activeSide === "LONG" ? "green" : "red"}`}>
                              {r.activeSide} #{r.ordersFilled}/{r.maxOrders}
                            </span>{" "}
                            <span className="mono" style={{ fontSize: 11 }}>
                              Avg {r.avgEntry} · <span className="pos">TP {r.tpPrice}</span> ·{" "}
                              <span className="neg">SL {r.slPrice}</span>
                            </span>
                          </div>
                        ) : (
                          <span style={{ fontSize: 11, color: "var(--muted)" }}>{r.reason}</span>
                        )}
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
            <span className="card-title">S/R Grid Config (Maker ALO)</span>
            <span className="pill cyan">Fee-Aware TP</span>
          </div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label style={{ fontWeight: 600 }}>เปิดใช้งาน S/R Passive Grid</label>
              <input
                type="checkbox"
                checked={sgForm.enabled}
                onChange={(e) => setSgForm({ ...sgForm, enabled: e.target.checked })}
              />
            </div>
            <div className="form-grid">
              <div className="field">
                <label>Order #1 Size ($)</label>
                <input
                  type="number"
                  step="50"
                  value={sgForm.initialSizeUsd}
                  onChange={(e) => setSgForm({ ...sgForm, initialSizeUsd: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Size Multiplier (1.0=Flat)</label>
                <input
                  type="number"
                  step="0.1"
                  value={sgForm.sizeMultiplier}
                  onChange={(e) => setSgForm({ ...sgForm, sizeMultiplier: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Max DCA Orders</label>
                <input
                  type="number"
                  value={sgForm.maxOrders}
                  onChange={(e) => setSgForm({ ...sgForm, maxOrders: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>DCA Step (%)</label>
                <input
                  type="number"
                  step="0.1"
                  value={sgForm.priceDropPct}
                  onChange={(e) => setSgForm({ ...sgForm, priceDropPct: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Min Target Profit ($)</label>
                <input
                  type="number"
                  step="0.25"
                  value={sgForm.targetProfitUsd}
                  onChange={(e) => setSgForm({ ...sgForm, targetProfitUsd: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Hard Stop Loss (%)</label>
                <input
                  type="number"
                  step="0.5"
                  value={sgForm.stopLossPct}
                  onChange={(e) => setSgForm({ ...sgForm, stopLossPct: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <label>Min Confidence (%)</label>
                <input
                  type="number"
                  value={sgForm.minConfidence}
                  onChange={(e) => setSgForm({ ...sgForm, minConfidence: Number(e.target.value) })}
                />
              </div>
            </div>
            <div style={{ display: "flex", gap: 14, fontSize: 12 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={sgForm.useBtcFilter}
                  onChange={(e) => setSgForm({ ...sgForm, useBtcFilter: e.target.checked })}
                />
                BTC 1h Symmetric Filter
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={sgForm.useAtrBand}
                  onChange={(e) => setSgForm({ ...sgForm, useAtrBand: e.target.checked })}
                />
                ATR Volatility Band
              </label>
            </div>
            <button className="btn btn-primary" disabled={!sgConfig} onClick={saveSRGrid}>
              Apply S/R Grid Config
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
