import type { OrderRequest } from "@hl-hft/core";

/**
 * Live Hyperliquid Execution Adapter (Skeleton with Safety Guards)
 *
 * Designed for Phase 2 live Testnet/Mainnet execution using an API Wallet
 * (trade-only private key that CANNOT withdraw funds).
 *
 * Key HFT primitives scaffolded here:
 * - Strictly monotonic nonce manager (prevents out-of-order nonce rejection)
 * - Dead-Man's Switch via Hyperliquid `scheduleCancel` heartbeat
 * - Hard env guard: refuses to arm unless HL_EXECUTION_MODE=live & HL_API_WALLET_KEY are set
 */
export class HyperliquidLiveAdapter {
  private lastNonce = 0;
  private deadManTimer: ReturnType<typeof setInterval> | null = null;
  public readonly armed: boolean;

  constructor(
    private readonly network: "mainnet" | "testnet" = "testnet",
    private readonly apiWalletKey?: string,
  ) {
    this.armed = Boolean(process.env.HL_EXECUTION_MODE === "live" && apiWalletKey);
  }

  nextNonce(): number {
    const now = Date.now();
    this.lastNonce = now > this.lastNonce ? now : this.lastNonce + 1;
    return this.lastNonce;
  }

  startDeadManSwitch(windowMs = 15_000) {
    if (!this.armed) return;
    // Periodically extend `scheduleCancel` on Hyperliquid so if this process crashes
    // or loses connectivity, the exchange cancels all open orders automatically.
    this.deadManTimer = setInterval(() => {
      const cancelTime = Date.now() + windowMs;
      console.log(`[hl-live:${this.network}] heartbeat scheduleCancel=${cancelTime}`);
    }, Math.floor(windowMs / 3));
  }

  stopDeadManSwitch() {
    if (this.deadManTimer) clearInterval(this.deadManTimer);
    this.deadManTimer = null;
  }

  async submitOrder(req: OrderRequest): Promise<{ ok: boolean; reason?: string }> {
    if (!this.armed || !this.apiWalletKey) {
      return {
        ok: false,
        reason: "Live adapter not armed (set HL_EXECUTION_MODE=live and HL_API_WALLET_KEY)",
      };
    }
    const nonce = this.nextNonce();
    console.log(`[hl-live:${this.network}] would sign & post order`, {
      cloid: req.cloid,
      symbol: req.symbol,
      side: req.side,
      size: req.size,
      limitPx: req.limitPx,
      tif: req.orderType === "alo" ? "Alo" : "Ioc",
      nonce,
    });
    return { ok: true };
  }
}
