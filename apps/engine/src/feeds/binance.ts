import { PAIR_BY_BINANCE, PAIR_CATALOG, type BboTick } from "@hl-hft/core";

export interface BinanceFeedCallbacks {
  onBbo: (tick: BboTick) => void;
  onStatus: (connected: boolean) => void;
}

export class BinanceFuturesFeed {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;

  constructor(private cb: BinanceFeedCallbacks) {}

  start() {
    this.closed = false;
    this.connect();
  }

  stop() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }

  private connect() {
    if (this.closed) return;
    const streams = PAIR_CATALOG.filter((p) => p.binanceSymbol)
      .map((p) => `${p.binanceSymbol!.toLowerCase()}@bookTicker`)
      .join("/");
    const url = `wss://fstream.binance.com/stream?streams=${streams}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.backoffMs = 1000;
        this.cb.onStatus(true);
        console.log("[feed:binance] connected:", streams);
      };

      ws.onmessage = (ev) => {
        try {
          const recvTs = Date.now();
          const parsed = JSON.parse(typeof ev.data === "string" ? ev.data : "");
          const d = parsed?.data;
          if (!d?.s) return;
          const spec = PAIR_BY_BINANCE.get(d.s);
          if (!spec) return;

          const bid = Number(d.b);
          const ask = Number(d.a);
          const bidSz = Number(d.B);
          const askSz = Number(d.A);
          if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return;

          this.cb.onBbo({
            venue: "binance_futures",
            symbol: spec.symbol,
            bid,
            bidSz,
            ask,
            askSz,
            mid: (bid + ask) / 2,
            exchangeTs: Number(d.E || d.T || recvTs),
            recvTs,
          });
        } catch {
          // Ignore malformed WS frame
        }
      };

      ws.onclose = () => {
        this.cb.onStatus(false);
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        this.cb.onStatus(false);
        try {
          ws.close();
        } catch {
          // no-op
        }
      };
    } catch {
      this.cb.onStatus(false);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.closed) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(15_000, this.backoffMs * 1.8);
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }
}
