import { describe, expect, test } from "bun:test";
import { Wallet } from "ethers";
import { makeCloid } from "@hl-hft/core";
import {
  actionHash,
  buildBatchModifyAction,
  buildCancelByCloidAction,
  buildOrderAction,
  buildOrderWire,
  buildScheduleCancelAction,
  floatToWire,
  roundPx,
  roundSzDown,
  signL1Action,
} from "./hl-signer";
import { HyperliquidLiveAdapter } from "./hl-live";

describe("Hyperliquid L1 Wire & Signing", () => {
  test("floatToWire, roundPx (perp & spot), roundSzDown", () => {
    expect(floatToWire(46821.5)).toBe("46821.5");
    expect(floatToWire(0.057262)).toBe("0.057262");
    expect(floatToWire(-0)).toBe("0");

    // BTC perp: szDecimals=5 -> max 6-5 = 1 decimal, max 5 sig figs
    expect(roundPx(46821.49, 5, false)).toBe(46821);
    // HYPE perp: szDecimals=2 -> max 6-2 = 4 decimals, max 5 sig figs
    expect(roundPx(59.01356, 2, false)).toBe(59.014);
    // Spot pair: max 8-szDecimals decimals
    expect(roundPx(0.0572621, 0, true)).toBe(0.057262);

    expect(roundSzDown(0.12349, 4)).toBe(0.1234);
  });

  test("msgpack actionHash & EIP-712 signL1Action determinism", () => {
    const testKey = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const cloid = "0x00000000000000000000000000000001";
    const wire = buildOrderWire({
      asset: 0,
      isBuy: true,
      limitPx: 46800,
      sz: 0.01,
      reduceOnly: false,
      tif: "Alo",
      cloid,
    });
    expect(Object.keys(wire)).toEqual(["a", "b", "p", "s", "r", "t", "c"]);

    const orderAct = buildOrderAction([wire], "na");
    const h1 = actionHash(orderAct, null, 1700000000000);
    const h2 = actionHash(orderAct, null, 1700000000000);
    expect(h1).toBe(h2);
    expect(h1.startsWith("0x")).toBe(true);
    expect(h1.length).toBe(66);

    const sigTestnet = signL1Action(testKey, orderAct, null, 1700000000000, false);
    const sigMainnet = signL1Action(testKey, orderAct, null, 1700000000000, true);
    expect(sigTestnet.r).not.toBe(sigMainnet.r);
    expect(sigTestnet.v === 27 || sigTestnet.v === 28).toBe(true);

    // batchModify, cancelByCloid, scheduleCancel action shapes
    const modAct = buildBatchModifyAction([{ oid: cloid, order: wire }]);
    expect(modAct.type).toBe("batchModify");
    const cancelAct = buildCancelByCloidAction([{ asset: 0, cloid }]);
    expect(cancelAct.type).toBe("cancelByCloid");
    const dmsAct = buildScheduleCancelAction(1700000015000);
    expect(dmsAct).toEqual({ type: "scheduleCancel", time: 1700000015000 });
  });

  test("Mainnet live safety guard blocks arming without explicit opt-in", () => {
    const ephemeral = Wallet.createRandom();
    let blockedCode = "";
    const adapter = new HyperliquidLiveAdapter(
      {
        network: "mainnet",
        executionMode: "live",
        transport: "ws",
        accountAddress: ephemeral.address,
        apiWalletKey: ephemeral.privateKey,
        allowMainnetLive: false,
      },
      {
        onLiveFill: () => {},
        onRiskEvent: (_sev, code) => {
          blockedCode = code;
        },
      },
    );
    expect(adapter.armed).toBe(false);
    expect(blockedCode).toBe("MAINNET_GUARD_BLOCKED");
  });

  test("Live Hyperliquid Testnet cryptographic verification (HTTP /exchange + WS post)", async () => {
    // Ephemeral throwaway wallet (zero funds): Hyperliquid Testnet validates our
    // msgpack actionHash + EIP-712 Phantom Agent signature and recovers our exact address!
    const ephemeral = Wallet.createRandom();
    const expectedLower = ephemeral.address.toLowerCase();
    const cloid = makeCloid();

    const wire = buildOrderWire({
      asset: 0,
      isBuy: true,
      limitPx: 45000,
      sz: 0.001,
      reduceOnly: false,
      tif: "Alo",
      cloid,
    });

    // 1. Verify HTTP /exchange with `order` action
    const nonce1 = Date.now();
    const orderAct = buildOrderAction([wire], "na");
    const sig1 = signL1Action(ephemeral, orderAct, null, nonce1, false);
    const httpRes = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: orderAct, nonce: nonce1, signature: sig1 }),
    }).then((r) => r.json() as Promise<{ status: string; response: string }>);

    // Hyperliquid recovered our EXACT signer address from the EIP-712 + msgpack signature!
    expect(httpRes.response.toLowerCase()).toContain(expectedLower);

    // 2. Verify HTTP /exchange with `scheduleCancel` (Dead-Man's Switch)
    const nonce2 = nonce1 + 1;
    const dmsAct = buildScheduleCancelAction(Date.now() + 15_000);
    const sig2 = signL1Action(ephemeral, dmsAct, null, nonce2, false);
    const dmsRes = await fetch("https://api.hyperliquid-testnet.xyz/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: dmsAct, nonce: nonce2, signature: sig2 }),
    }).then((r) => r.json() as Promise<{ status: string; response: string }>);
    expect(dmsRes.response.toLowerCase()).toContain(expectedLower);

    // 3. Verify Hyperliquid WebSocket `post` transport with `batchModify`
    const wsPayload = await new Promise<{ status: string; response: string }>((resolve, reject) => {
      const ws = new WebSocket("wss://api.hyperliquid-testnet.xyz/ws");
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WS post timeout"));
      }, 8_000);

      ws.onopen = () => {
        const nonce3 = nonce2 + 1;
        const modAct = buildBatchModifyAction([{ oid: cloid, order: wire }]);
        const sig3 = signL1Action(ephemeral, modAct, null, nonce3, false);
        ws.send(
          JSON.stringify({
            method: "post",
            id: 42,
            request: {
              type: "action",
              payload: { action: modAct, nonce: nonce3, signature: sig3 },
            },
          }),
        );
      };

      ws.onmessage = (ev) => {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
        if (msg?.channel === "post" && msg?.data?.id === 42) {
          clearTimeout(timer);
          ws.close();
          resolve(msg.data.response.payload);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WS error"));
      };
    });

    expect(wsPayload.response.toLowerCase()).toContain(expectedLower);
  });
});
