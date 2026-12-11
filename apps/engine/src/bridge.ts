import type { ApiToEngineMessage, EngineToApiMessage } from "@hl-hft/core";

export interface BridgeHandlers {
  onCommand: (cmd: ApiToEngineMessage) => void;
}

export class ControlBridge {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: EngineToApiMessage[] = [];

  constructor(
    private readonly url: string,
    private readonly handlers: BridgeHandlers,
  ) {}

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

  send(msg: EngineToApiMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg));
        return;
      } catch {
        // Fall through to queue
      }
    }
    // Never queue telemetry snapshots when offline; only buffer critical persisted events
    if (msg.type !== "telemetry") {
      this.queue.push(msg);
      if (this.queue.length > 200) this.queue.shift();
    }
  }

  private connect() {
    if (this.closed) return;
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.onopen = () => {
        console.log("[bridge] connected to control plane:", this.url);
        while (this.queue.length > 0 && ws.readyState === WebSocket.OPEN) {
          const item = this.queue.shift()!;
          ws.send(JSON.stringify(item));
        }
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(typeof ev.data === "string" ? ev.data : "") as ApiToEngineMessage;
          this.handlers.onCommand(parsed);
        } catch {
          // Ignore invalid JSON
        }
      };

      ws.onclose = () => {
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // no-op
        }
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.closed) return;
    this.reconnectTimer = setTimeout(() => this.connect(), 1500);
  }
}
