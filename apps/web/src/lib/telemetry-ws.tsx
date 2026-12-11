import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { EngineTelemetry } from "@hl-hft/core";

interface TelemetryContextValue {
  telemetry: EngineTelemetry | null;
  wsConnected: boolean;
}

const TelemetryContext = createContext<TelemetryContextValue>({
  telemetry: null,
  wsConnected: false,
});

export function TelemetryProvider({ children }: { children: ReactNode }) {
  const [telemetry, setTelemetry] = useState<EngineTelemetry | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${window.location.host}/ws/telemetry`);
      ws.onopen = () => setWsConnected(true);
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed?.type === "telemetry" && parsed.data) {
            setTelemetry(parsed.data as EngineTelemetry);
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) timer = setTimeout(connect, 1500);
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, []);

  return (
    <TelemetryContext.Provider value={{ telemetry, wsConnected }}>
      {children}
    </TelemetryContext.Provider>
  );
}

export function useTelemetry() {
  return useContext(TelemetryContext);
}
