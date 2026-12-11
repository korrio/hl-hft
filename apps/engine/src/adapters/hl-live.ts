import { Wallet } from "ethers";
import {
  PAIR_BY_SPOT_COIN,
  PAIR_BY_SYMBOL,
  round,
  type FillEvent,
  type LiveAdapterStatus,
  type OrderRequest,
} from "@hl-hft/core";
import {
  buildBatchModifyAction,
  buildCancelAction,
  buildCancelByCloidAction,
  buildOrderAction,
  buildOrderWire,
  buildScheduleCancelAction,
  parseExchangeResponse,
  roundPx,
  roundSzDown,
  signL1Action,
  type BatchModifyItem,
  type ParsedExchangeStatus,
} from "./hl-signer";

export interface AssetMeta {
  assetId: number; // Perp: universe index; Spot: 10000 + spotUniverse.index
  coin: string;    // e.g. "BTC" or "@107" or "PURR/USDC"
  symbol: string;  // Canonical symbol e.g. "BTC", "HYPE"
  isSpot: boolean;
  szDecimals: number;
}

export interface TrackedOpenOrder {
  oid: number;
  cloid?: string;
  assetId: number;
  symbol: string;
  leg: "perp" | "spot";
  side: "buy" | "sell";
  limitPx: number;
  sz: number;
  createdAt: number;
}

export interface LiveAdapterCallbacks {
  onLiveFill: (fill: FillEvent) => void;
  onRiskEvent: (
    severity: "info" | "warn" | "critical",
    code: string,
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
  onActionLatency?: (ms: number) => void;
}

export interface LiveAdapterOptions {
  network: "mainnet" | "testnet";
  executionMode: "paper" | "live";
  transport: "ws" | "http";
  accountAddress?: string;
  apiWalletKey?: string;
  vaultAddress?: string | null;
  deadManWindowMs?: number;
  allowMainnetLive?: boolean;
}

interface PendingPost {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Phase 2 Hyperliquid Live Execution Adapter:
 * - Real EIP-712 Phantom Agent + msgpack L1 action signing (API Wallet only, cannot withdraw)
 * - Dual transport: Hyperliquid WebSocket `post` (primary low-latency) + HTTP `/exchange` fallback
 * - Dynamic Perp + Spot asset ID & szDecimals discovery
 * - Private `orderUpdates` & `userFills` WS stream for live OMS & real execution latency
 * - `batchModify`, `cancelByCloid`, `cancelAll`, and `scheduleCancel` Dead-Man's Switch heartbeat
 */
export class HyperliquidLiveAdapter {
  private readonly isMainnet: boolean;
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly wallet: Wallet | null = null;
  private readonly accountAddress: string | null = null;
  private readonly vaultAddress: string | null;
  private readonly deadManWindowMs: number;
  public readonly armed: boolean;

  private lastNonce = 0;
  private ws: WebSocket | null = null;
  private wsConnected = false;
  private userStreamConnected = false;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private deadManTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private nextPostId = 1;
  private pendingPosts = new Map<number, PendingPost>();

  // Dynamic asset maps populated from Hyperliquid /info
  private assetByKey = new Map<string, AssetMeta>(); // `${venue}:${symbol}` -> AssetMeta
  private assetByCoin = new Map<string, AssetMeta>(); // coin ("BTC", "@107") -> AssetMeta

  // Local OMS mirror of exchange open orders & pending cloid metadata
  private openOrdersByOid = new Map<number, TrackedOpenOrder>();
  private cloidMeta = new Map<
    string,
    { strategy: OrderRequest["strategy"]; edgeBps: number; submitTs: number; orderType: OrderRequest["orderType"] }
  >();

  private deadManActive = false;
  private deadManNextCancelTs: number | null = null;
  private deadManLastAckTs: number | null = null;
  private deadManLastError: string | null = null;
  private lastActionLatencyMs: number | null = null;

  constructor(
    private readonly opts: LiveAdapterOptions,
    private readonly cb: LiveAdapterCallbacks,
  ) {
    this.isMainnet = opts.network === "mainnet";
    this.baseUrl = this.isMainnet
      ? "https://api.hyperliquid.xyz"
      : "https://api.hyperliquid-testnet.xyz";
    this.wsUrl = this.isMainnet
      ? "wss://api.hyperliquid.xyz/ws"
      : "wss://api.hyperliquid-testnet.xyz/ws";
    this.vaultAddress = opts.vaultAddress ?? null;
    this.deadManWindowMs = Math.max(8_000, opts.deadManWindowMs ?? 15_000);

    if (opts.accountAddress && /^0x[a-fA-F0-9]{40}$/.test(opts.accountAddress.trim())) {
      this.accountAddress = opts.accountAddress.trim().toLowerCase();
    }

    if (opts.apiWalletKey && /^0x[a-fA-F0-9]{64}$/.test(opts.apiWalletKey.trim())) {
      try {
        this.wallet = new Wallet(opts.apiWalletKey.trim());
      } catch {
        this.wallet = null;
      }
    }

    // Hard safety guard: never arm mainnet unless explicitly opted in via HL_ALLOW_MAINNET_LIVE=YES
    const mainnetBlocked = this.isMainnet && !opts.allowMainnetLive;
    this.armed = Boolean(
      opts.executionMode === "live" &&
        this.wallet &&
        this.accountAddress &&
        !mainnetBlocked,
    );

    if (opts.executionMode === "live" && mainnetBlocked) {
      this.cb.onRiskEvent(
        "critical",
        "MAINNET_GUARD_BLOCKED",
        "Live execution on Mainnet blocked! Set HL_ALLOW_MAINNET_LIVE=YES explicitly to override.",
      );
    }
  }

  async start() {
    this.closed = false;
    await this.loadAssetMetadata();

    // Connect private WS if armed OR if watching a Testnet/Mainnet account
    if (this.armed || this.accountAddress) {
      this.connectPrivateWs();
      await this.syncOpenOrdersFromExchange();
    }

    if (this.armed) {
      this.startDeadManSwitch();
      this.cb.onRiskEvent(
        "info",
        "LIVE_ADAPTER_ARMED",
        `Hyperliquid ${this.opts.network.toUpperCase()} Live Adapter ARMED (agent=${this.wallet!.address.slice(0, 10)}…, transport=${this.opts.transport})`,
        { network: this.opts.network, transport: this.opts.transport },
      );
    }
  }

  stop() {
    this.closed = true;
    this.stopDeadManSwitch();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const p of this.pendingPosts.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Adapter stopped"));
    }
    this.pendingPosts.clear();
    this.ws?.close();
    this.ws = null;
    this.wsConnected = false;
    this.userStreamConnected = false;
  }

  nextNonce(): number {
    const now = Date.now();
    this.lastNonce = now > this.lastNonce ? now : this.lastNonce + 1;
    return this.lastNonce;
  }

  getStatus(): LiveAdapterStatus {
    return {
      armed: this.armed,
      network: this.opts.network,
      transport: this.opts.transport,
      wsPostConnected: this.wsConnected,
      userStreamConnected: this.userStreamConnected,
      accountAddress: this.accountAddress,
      agentAddress: this.wallet?.address ?? null,
      lastNonce: this.lastNonce,
      openExchangeOrders: this.openOrdersByOid.size,
      deadManActive: this.deadManActive,
      deadManNextCancelTs: this.deadManNextCancelTs,
      deadManLastAckTs: this.deadManLastAckTs,
      deadManLastError: this.deadManLastError,
      lastActionLatencyMs: this.lastActionLatencyMs,
      assetCatalogSize: this.assetByKey.size,
    };
  }

  // ---------- Dynamic Perp + Spot Asset Metadata ----------

  async loadAssetMetadata() {
    try {
      const [perpRes, spotRes] = await Promise.all([
        fetch(`${this.baseUrl}/info`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "meta" }),
        }),
        fetch(`${this.baseUrl}/info`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "spotMeta" }),
        }),
      ]);

      if (perpRes.ok) {
        const meta = (await perpRes.json()) as {
          universe: Array<{ name: string; szDecimals: number }>;
        };
        meta.universe.forEach((u, index) => {
          const item: AssetMeta = {
            assetId: index,
            coin: u.name,
            symbol: u.name,
            isSpot: false,
            szDecimals: u.szDecimals,
          };
          this.assetByKey.set(`hyperliquid_perp:${u.name}`, item);
          this.assetByCoin.set(u.name, item);
        });
      }

      if (spotRes.ok) {
        const spot = (await spotRes.json()) as {
          universe: Array<{ name: string; index: number; tokens: number[] }>;
          tokens: Array<{ index: number; name: string; szDecimals: number }>;
        };
        const tokenByIdx = new Map(spot.tokens.map((t) => [t.index, t]));
        for (const pair of spot.universe) {
          const baseToken = tokenByIdx.get(pair.tokens[0]);
          const spec = PAIR_BY_SPOT_COIN.get(pair.name);
          const canonicalSymbol = spec?.symbol ?? baseToken?.name ?? pair.name;
          const item: AssetMeta = {
            assetId: 10_000 + pair.index,
            coin: pair.name,
            symbol: canonicalSymbol,
            isSpot: true,
            szDecimals: baseToken?.szDecimals ?? spec?.szDecimals ?? 2,
          };
          this.assetByKey.set(`hyperliquid_spot:${canonicalSymbol}`, item);
          this.assetByCoin.set(pair.name, item);
        }
      }
    } catch (err) {
      this.cb.onRiskEvent(
        "warn",
        "ASSET_META_ERROR",
        `Failed to load HL asset metadata: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  resolveAsset(venue: "hyperliquid_perp" | "hyperliquid_spot", symbol: string): AssetMeta | undefined {
    return this.assetByKey.get(`${venue}:${symbol}`);
  }

  // ---------- Order Execution (Single, Atomic Batch, BatchModify, Cancel) ----------

  async submitOrder(req: OrderRequest): Promise<ParsedExchangeStatus[]> {
    return this.submitBatchOrders([req]);
  }

  async submitBatchOrders(reqs: OrderRequest[]): Promise<ParsedExchangeStatus[]> {
    if (!this.armed || !this.wallet) {
      return [
        {
          ok: false,
          kind: "error",
          message: "Live adapter not armed (set HL_EXECUTION_MODE=live, HL_API_WALLET_KEY, HL_ACCOUNT_ADDRESS)",
        },
      ];
    }

    const wires = [];
    for (const req of reqs) {
      const meta = this.resolveAsset(req.venue, req.symbol);
      if (!meta) {
        this.cb.onRiskEvent("warn", "UNKNOWN_ASSET", `No HL assetId for ${req.venue}:${req.symbol}`);
        continue;
      }
      const px = roundPx(req.limitPx, meta.szDecimals, meta.isSpot);
      const sz = roundSzDown(req.size, meta.szDecimals);
      if (sz <= 0) continue;

      this.cloidMeta.set(req.cloid, {
        strategy: req.strategy,
        edgeBps: req.edgeBps,
        submitTs: req.submitTs,
        orderType: req.orderType,
      });

      wires.push(
        buildOrderWire({
          asset: meta.assetId,
          isBuy: req.side === "buy",
          limitPx: px,
          sz,
          reduceOnly: Boolean(req.reduceOnly),
          tif: req.orderType === "alo" ? "Alo" : "Ioc",
          cloid: req.cloid,
        }),
      );
    }

    if (wires.length === 0) {
      return [{ ok: false, kind: "error", message: "No valid order wires after tick rounding" }];
    }

    const action = buildOrderAction(wires, "na");
    const rawResp = await this.sendSignedAction(action);
    const parsed = parseExchangeResponse(rawResp);

    parsed.forEach((st, idx) => {
      const req = reqs[idx];
      if (!st.ok) {
        this.cb.onRiskEvent("warn", "EXCHANGE_ORDER_REJECT", `${req?.symbol ?? "?"}: ${st.message}`);
      } else if (st.kind === "resting" && st.oid && req) {
        const meta = this.resolveAsset(req.venue, req.symbol);
        if (meta) {
          this.openOrdersByOid.set(st.oid, {
            oid: st.oid,
            cloid: req.cloid,
            assetId: meta.assetId,
            symbol: req.symbol,
            leg: req.leg,
            side: req.side,
            limitPx: req.limitPx,
            sz: req.size,
            createdAt: Date.now(),
          });
        }
      }
    });

    return parsed;
  }

  async batchModify(modifies: BatchModifyItem[]): Promise<ParsedExchangeStatus[]> {
    if (!this.armed || !this.wallet || modifies.length === 0) {
      return [{ ok: false, kind: "error", message: "Live adapter not armed or empty modifies" }];
    }
    const action = buildBatchModifyAction(modifies);
    const rawResp = await this.sendSignedAction(action);
    return parseExchangeResponse(rawResp);
  }

  async cancelByCloids(cancels: Array<{ venue: "hyperliquid_perp" | "hyperliquid_spot"; symbol: string; cloid: string }>) {
    if (!this.armed || !this.wallet || cancels.length === 0) return [];
    const mapped = cancels
      .map((c) => {
        const meta = this.resolveAsset(c.venue, c.symbol);
        return meta ? { asset: meta.assetId, cloid: c.cloid } : null;
      })
      .filter((x): x is { asset: number; cloid: string } => x !== null);
    if (mapped.length === 0) return [];
    const action = buildCancelByCloidAction(mapped);
    const rawResp = await this.sendSignedAction(action);
    return parseExchangeResponse(rawResp);
  }

  async cancelAllExchangeOrders(): Promise<{ cancelled: number; ok: boolean; error?: string }> {
    if (!this.armed || !this.wallet) {
      return { cancelled: 0, ok: false, error: "Live adapter not armed" };
    }
    await this.syncOpenOrdersFromExchange();
    const cancels = Array.from(this.openOrdersByOid.values()).map((o) => ({
      asset: o.assetId,
      oid: o.oid,
    }));
    if (cancels.length === 0) {
      return { cancelled: 0, ok: true };
    }

    const action = buildCancelAction(cancels);
    const rawResp = await this.sendSignedAction(action);
    const parsed = parseExchangeResponse(rawResp);
    const okCount = parsed.filter((p) => p.ok).length;
    this.openOrdersByOid.clear();

    this.cb.onRiskEvent(
      "warn",
      "EXCHANGE_CANCEL_ALL",
      `Sent exchange cancelAll for ${cancels.length} open orders (${okCount} acknowledged)`,
    );
    return { cancelled: okCount, ok: okCount > 0 };
  }

  // ---------- Dead-Man's Switch (scheduleCancel Heartbeat) ----------

  startDeadManSwitch() {
    if (!this.armed) return;
    this.deadManActive = true;
    void this.pingDeadManNow();
    const intervalMs = Math.max(4_000, Math.floor(this.deadManWindowMs / 3));
    if (this.deadManTimer) clearInterval(this.deadManTimer);
    this.deadManTimer = setInterval(() => void this.pingDeadManNow(), intervalMs);
  }

  stopDeadManSwitch() {
    this.deadManActive = false;
    this.deadManNextCancelTs = null;
    if (this.deadManTimer) clearInterval(this.deadManTimer);
    this.deadManTimer = null;
  }

  async pingDeadManNow(): Promise<{ ok: boolean; nextCancelTs: number | null; error?: string }> {
    if (!this.armed || !this.wallet) {
      return { ok: false, nextCancelTs: null, error: "Live adapter not armed" };
    }
    // Hyperliquid requires scheduleCancel time >= now + 5000ms
    const cancelAt = Date.now() + this.deadManWindowMs;
    const action = buildScheduleCancelAction(cancelAt);
    try {
      const resp = await this.sendSignedAction(action);
      const parsed = parseExchangeResponse(resp);
      if (parsed[0]?.ok) {
        this.deadManNextCancelTs = cancelAt;
        this.deadManLastAckTs = Date.now();
        this.deadManLastError = null;
        return { ok: true, nextCancelTs: cancelAt };
      }
      const errMsg = parsed[0]?.message || "scheduleCancel rejected";
      this.deadManLastError = errMsg;
      return { ok: false, nextCancelTs: this.deadManNextCancelTs, error: errMsg };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deadManLastError = msg;
      return { ok: false, nextCancelTs: this.deadManNextCancelTs, error: msg };
    }
  }

  // ---------- Signed Action Transport (WS `post` Primary + HTTP Fallback) ----------

  async sendSignedAction(action: Record<string, unknown>): Promise<unknown> {
    if (!this.wallet) throw new Error("No API wallet key configured");

    const nonce = this.nextNonce();
    const signature = signL1Action(this.wallet, action, this.vaultAddress, nonce, this.isMainnet);
    const payload: Record<string, unknown> = { action, nonce, signature };
    if (this.vaultAddress) payload.vaultAddress = this.vaultAddress;

    const t0 = performance.now();
    let result: unknown;

    if (this.opts.transport === "ws" && this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      try {
        result = await this.sendViaWsPost(payload);
      } catch {
        // Automatic HTTP fallback if WS post times out
        result = await this.sendViaHttp(payload);
      }
    } else {
      result = await this.sendViaHttp(payload);
    }

    const rttMs = round(performance.now() - t0, 1);
    this.lastActionLatencyMs = rttMs;
    this.cb.onActionLatency?.(rttMs);
    return result;
  }

  private sendViaWsPost(payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WS not open"));
        return;
      }
      const id = this.nextPostId++;
      const timer = setTimeout(() => {
        this.pendingPosts.delete(id);
        reject(new Error(`WS post timeout (id=${id})`));
      }, 4_000);

      this.pendingPosts.set(id, { resolve, reject, timer });
      this.ws.send(
        JSON.stringify({
          method: "post",
          id,
          request: {
            type: "action",
            payload,
          },
        }),
      );
    });
  }

  private async sendViaHttp(payload: Record<string, unknown>): Promise<unknown> {
    const res = await fetch(`${this.baseUrl}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { status: "err", response: text };
    }
  }

  // ---------- Private WebSocket (`post` + `orderUpdates` + `userFills`) ----------

  private connectPrivateWs() {
    if (this.closed) return;
    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.wsConnected = true;
        if (this.accountAddress) {
          ws.send(
            JSON.stringify({
              method: "subscribe",
              subscription: { type: "orderUpdates", user: this.accountAddress },
            }),
          );
          ws.send(
            JSON.stringify({
              method: "subscribe",
              subscription: { type: "userFills", user: this.accountAddress },
            }),
          );
          this.userStreamConnected = true;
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
          const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
          if (msg?.channel === "post" && msg?.data?.id !== undefined) {
            const pending = this.pendingPosts.get(msg.data.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pendingPosts.delete(msg.data.id);
              pending.resolve(msg.data.response?.payload ?? msg.data.response);
            }
            return;
          }
          if (msg?.channel === "orderUpdates" && Array.isArray(msg.data)) {
            this.handleOrderUpdates(msg.data);
            return;
          }
          if (msg?.channel === "userFills" && msg?.data?.fills && !msg.data.isSnapshot) {
            this.handleUserFills(msg.data.fills);
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        this.wsConnected = false;
        this.userStreamConnected = false;
        if (this.pingTimer) clearInterval(this.pingTimer);
        if (!this.closed) {
          this.reconnectTimer = setTimeout(() => this.connectPrivateWs(), 2_000);
        }
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // no-op
        }
      };
    } catch {
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connectPrivateWs(), 2_000);
      }
    }
  }

  private async syncOpenOrdersFromExchange() {
    if (!this.accountAddress) return;
    try {
      const res = await fetch(`${this.baseUrl}/info`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "openOrders", user: this.accountAddress }),
      });
      if (!res.ok) return;
      const list = (await res.json()) as Array<{
        coin: string;
        oid: number;
        side: string;
        limitPx: string;
        sz: string;
        timestamp: number;
        cloid?: string;
      }>;
      this.openOrdersByOid.clear();
      for (const o of list) {
        const meta = this.assetByCoin.get(o.coin);
        if (!meta) continue;
        this.openOrdersByOid.set(o.oid, {
          oid: o.oid,
          cloid: o.cloid,
          assetId: meta.assetId,
          symbol: meta.symbol,
          leg: meta.isSpot ? "spot" : "perp",
          side: o.side === "B" ? "buy" : "sell",
          limitPx: Number(o.limitPx),
          sz: Number(o.sz),
          createdAt: o.timestamp,
        });
      }
    } catch {
      // ignore transient sync errors
    }
  }

  private handleOrderUpdates(
    updates: Array<{
      order: { coin: string; oid: number; side: string; limitPx: string; sz: string; cloid?: string };
      status: string;
      statusTimestamp: number;
    }>,
  ) {
    for (const u of updates) {
      const oid = u.order?.oid;
      if (!oid) continue;
      if (u.status === "open") {
        const meta = this.assetByCoin.get(u.order.coin);
        if (meta) {
          this.openOrdersByOid.set(oid, {
            oid,
            cloid: u.order.cloid,
            assetId: meta.assetId,
            symbol: meta.symbol,
            leg: meta.isSpot ? "spot" : "perp",
            side: u.order.side === "B" ? "buy" : "sell",
            limitPx: Number(u.order.limitPx),
            sz: Number(u.order.sz),
            createdAt: u.statusTimestamp,
          });
        }
      } else if (
        u.status === "filled" ||
        u.status === "canceled" ||
        u.status === "rejected" ||
        u.status === "marginCanceled"
      ) {
        this.openOrdersByOid.delete(oid);
      }
    }
  }

  private handleUserFills(
    fills: Array<{
      coin: string;
      px: string;
      sz: string;
      side: string;
      time: number;
      closedPnl: string;
      fee: string;
      hash: string;
      oid: number;
      tid: number;
      cloid?: string;
      crossed: boolean;
    }>,
  ) {
    for (const f of fills) {
      const meta = this.assetByCoin.get(f.coin);
      const spec = PAIR_BY_SYMBOL.get(f.coin) ?? PAIR_BY_SPOT_COIN.get(f.coin);
      const symbol = meta?.symbol ?? spec?.symbol ?? f.coin;
      const isSpot = meta?.isSpot ?? Boolean(PAIR_BY_SPOT_COIN.get(f.coin));
      const tracked = f.cloid ? this.cloidMeta.get(f.cloid) : undefined;

      const price = Number(f.px);
      const size = Number(f.sz);
      const feeUsd = Number(f.fee || 0);
      const closedPnl = Number(f.closedPnl || 0);
      const latencyMs = tracked ? Math.max(0, f.time - tracked.submitTs) : this.lastActionLatencyMs ?? 0;

      const fillEvent: FillEvent = {
        id: `hlf_${f.tid}_${f.oid}`,
        cloid: f.cloid ?? `oid:${f.oid}`,
        strategy: tracked?.strategy ?? "lead_lag",
        symbol,
        venue: isSpot ? "hyperliquid_spot" : "hyperliquid_perp",
        leg: isSpot ? "spot" : "perp",
        side: f.side === "B" ? "buy" : "sell",
        orderType: f.crossed ? "ioc" : "alo",
        price,
        size,
        notionalUsd: round(price * size, 2),
        feeUsd: round(feeUsd, 5),
        edgeBps: tracked?.edgeBps ?? 0,
        latencyMs: round(latencyMs, 1),
        pnlUsd: round(closedPnl - feeUsd, 4),
        ts: f.time,
        markout1sBps: null,
        markout5sBps: null,
        markout30sBps: null,
      };

      this.cb.onLiveFill(fillEvent);
    }
  }
}
