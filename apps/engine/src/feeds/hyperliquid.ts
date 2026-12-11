import {
  PAIR_BY_SPOT_COIN,
  PAIR_BY_SYMBOL,
  PAIR_CATALOG,
  type BboTick,
  type FundingCtx,
} from "@hl-hft/core";

export interface HyperliquidFeedCallbacks {
  onBbo: (tick: BboTick) => void;
  onFunding: (ctx: FundingCtx) => void;
  onStatus: (connected: boolean) => void;
}

export class HyperliquidFeed {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 1000;
  private readonly wsUrl: string;
  private readonly infoUrl: string;

  constructor(private cb: HyperliquidFeedCallbacks, network: "mainnet" | "testnet" = "mainnet") {
    this.wsUrl =
      network === "testnet"
        ? "wss://api.hyperliquid-testnet.xyz/ws"
        : "wss://api.hyperliquid.xyz/ws";
    this.infoUrl =
      network === "testnet"
        ? "https://api.hyperliquid-testnet.xyz/info"
        : "https://api.hyperliquid.xyz/info";
  }

  start() {
    this.closed = false;
    this.connect();
    void this.pollFundingAndSpot();
    this.pollTimer = setInterval(() => void this.pollFundingAndSpot(), 15_000);
  }

  stop() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close();
    this.ws = null;
  }

  private connect() {
    if (this.closed) return;
    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.backoffMs = 1000;
        this.cb.onStatus(true);
        console.log("[feed:hyperliquid] connected:", this.wsUrl);

        // Subscribe to Perp BBO + Spot BBO for every catalog pair
        for (const pair of PAIR_CATALOG) {
          ws.send(
            JSON.stringify({
              method: "subscribe",
              subscription: { type: "bbo", coin: pair.symbol },
            }),
          );
          ws.send(
            JSON.stringify({
              method: "subscribe",
              subscription: { type: "bbo", coin: pair.hlSpotCoin },
            }),
          );
        }

        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ method: "ping" }));
          }
        }, 25_000);
      };

      ws.onmessage = (ev) => {
        try {
          const recvTs = Date.now();
          const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
          if (msg?.channel !== "bbo" || !msg?.data) return;

          const coin: string = msg.data.coin;
          const bbo = msg.data.bbo;
          if (!Array.isArray(bbo) || !bbo[0] || !bbo[1]) return;

          const bid = Number(bbo[0].px);
          const bidSz = Number(bbo[0].sz);
          const ask = Number(bbo[1].px);
          const askSz = Number(bbo[1].sz);
          if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return;

          const perpSpec = PAIR_BY_SYMBOL.get(coin);
          const spotSpec = PAIR_BY_SPOT_COIN.get(coin);
          if (!perpSpec && !spotSpec) return;

          this.cb.onBbo({
            venue: perpSpec ? "hyperliquid_perp" : "hyperliquid_spot",
            symbol: (perpSpec ?? spotSpec)!.symbol,
            bid,
            bidSz,
            ask,
            askSz,
            mid: (bid + ask) / 2,
            exchangeTs: Number(msg.data.time || recvTs),
            recvTs,
          });
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        this.cb.onStatus(false);
        if (this.pingTimer) clearInterval(this.pingTimer);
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

  private async pollFundingAndSpot() {
    try {
      const [perpRes, spotRes] = await Promise.all([
        fetch(this.infoUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "metaAndAssetCtxs" }),
        }),
        fetch(this.infoUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "spotMetaAndAssetCtxs" }),
        }),
      ]);

      if (!perpRes.ok || !spotRes.ok) return;
      const perpJson = (await perpRes.json()) as [
        { universe: Array<{ name: string }> },
        Array<{
          funding: string;
          premium: string;
          oraclePx: string;
          markPx: string;
          midPx: string;
          dayNtlVlm: string;
        }>,
      ];
      const spotJson = (await spotRes.json()) as [
        { universe: Array<{ name: string; tokens: number[] }>; tokens: Array<{ index: number; name: string }> },
        Array<{ coin: string; markPx: string; midPx: string; dayNtlVlm: string }>,
      ];

      // Join spot asset contexts strictly by ctx.coin (index in universe does NOT align 1:1!)
      const spotCtxByCoin = new Map(spotJson[1].map((c) => [c.coin, c]));
      const perpIdxByName = new Map(perpJson[0].universe.map((u, idx) => [u.name, idx]));
      const now = Date.now();

      for (const pair of PAIR_CATALOG) {
        const pIdx = perpIdxByName.get(pair.symbol);
        if (pIdx === undefined) continue;
        const pCtx = perpJson[1][pIdx];
        const sCtx = spotCtxByCoin.get(pair.hlSpotCoin);
        if (!pCtx) continue;

        const perpMid = Number(pCtx.midPx || pCtx.markPx);
        const spotMid = Number(sCtx?.midPx || sCtx?.markPx || 0);
        if (!Number.isFinite(perpMid) || perpMid <= 0) continue;

        this.cb.onFunding({
          symbol: pair.symbol,
          spotCoin: pair.hlSpotCoin,
          funding1h: Number(pCtx.funding || 0),
          premium: Number(pCtx.premium || 0),
          oraclePx: Number(pCtx.oraclePx || perpMid),
          markPx: Number(pCtx.markPx || perpMid),
          perpMid,
          spotMid,
          dayVolUsd: Number(pCtx.dayNtlVlm || 0),
          ts: now,
        });
      }
    } catch (err) {
      console.warn("[feed:hyperliquid] funding poll error:", err instanceof Error ? err.message : err);
    }
  }
}
