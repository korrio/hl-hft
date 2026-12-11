import { encode as msgpackEncode } from "@msgpack/msgpack";
import { SigningKey, TypedDataEncoder, getBytes, keccak256, Wallet } from "ethers";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const MAX_DECIMALS_PERP = 6;
const MAX_DECIMALS_SPOT = 8;

const L1_DOMAIN = {
  chainId: 1337,
  name: "Exchange",
  verifyingContract: ZERO_ADDR,
  version: "1",
};

const AGENT_TYPES = {
  Agent: [
    { name: "source", type: "string" },
    { name: "connectionId", type: "bytes32" },
  ],
};

export interface L1Signature {
  r: string;
  s: string;
  v: number;
}

export type Tif = "Alo" | "Ioc" | "Gtc";

export interface OrderWireInput {
  asset: number;
  isBuy: boolean;
  limitPx: number;
  sz: number;
  reduceOnly: boolean;
  tif: Tif;
  cloid?: string;
}

export interface OrderWire {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: { limit: { tif: Tif } };
  c?: string;
}

export interface BatchModifyItem {
  oid: number | string; // numeric oid OR 0x... cloid
  order: OrderWire;
}

// ---------- Wire Number Formatting (exact parity with hyperliquid-python-sdk) ----------

export function floatToWire(x: number): string {
  if (typeof x !== "number" || !Number.isFinite(x)) {
    throw new Error(`floatToWire: invalid number ${x}`);
  }
  let s = x.toFixed(8);
  if (Math.abs(Number.parseFloat(s) - x) >= 1e-12) {
    throw new Error(`floatToWire causes rounding: ${x}`);
  }
  if (s.includes(".")) {
    s = s.replace(/0+$/, "").replace(/\.$/, "");
  }
  if (s === "-0") s = "0";
  return s;
}

export function roundToEven(x: number, decimals: number): number {
  const d = Math.max(0, decimals);
  if (!Number.isFinite(x) || Math.abs(x) >= 1e21) return x;
  const neg = x < 0;
  const exact = Math.abs(x).toFixed(100);
  const [ip, fp] = exact.split(".");
  const keep = fp.slice(0, d);
  const rest = fp.slice(d);
  let n = BigInt(ip + keep);
  const first = rest.charCodeAt(0) - 48;
  const tail = /[1-9]/.test(rest.slice(1));
  if (first > 5 || (first === 5 && (tail || (n & 1n) === 1n))) {
    n += 1n;
  }
  let str = n.toString().padStart(d + 1, "0");
  if (d > 0) {
    str = `${str.slice(0, str.length - d)}.${str.slice(str.length - d)}`;
  }
  const v = Number(str);
  return neg ? -v : v;
}

/**
 * Hyperliquid tick rule:
 * - Max 5 significant figures
 * - Max (6 - szDecimals) decimal places for Perps, (8 - szDecimals) for Spot
 */
export function roundPx(px: number, szDecimals: number, isSpot = false): number {
  if (!(px > 0)) throw new Error(`roundPx: price must be > 0 (got ${px})`);
  const maxDec = (isSpot ? MAX_DECIMALS_SPOT : MAX_DECIMALS_PERP) - szDecimals;
  const sig5 = Number(px.toPrecision(5));
  return roundToEven(sig5, Math.max(0, maxDec));
}

export function roundSzDown(sz: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Number((Math.floor(sz * f + 1e-9) / f).toFixed(szDecimals));
}

// ---------- Action Builders (exact key order required for msgpack hash parity!) ----------

export function buildOrderWire(o: OrderWireInput): OrderWire {
  const w: OrderWire = {
    a: o.asset,
    b: Boolean(o.isBuy),
    p: floatToWire(o.limitPx),
    s: floatToWire(o.sz),
    r: Boolean(o.reduceOnly),
    t: { limit: { tif: o.tif } },
  };
  if (o.cloid) w.c = o.cloid;
  return w;
}

export function buildOrderAction(orders: OrderWire[], grouping: "na" | "normalTpsl" | "positionTpsl" = "na") {
  return { type: "order" as const, orders, grouping };
}

export function buildBatchModifyAction(modifies: BatchModifyItem[]) {
  return { type: "batchModify" as const, modifies };
}

export function buildCancelAction(cancels: Array<{ asset: number; oid: number }>) {
  return {
    type: "cancel" as const,
    cancels: cancels.map((c) => ({ a: c.asset, o: c.oid })),
  };
}

export function buildCancelByCloidAction(cancels: Array<{ asset: number; cloid: string }>) {
  return {
    type: "cancelByCloid" as const,
    cancels: cancels.map((c) => ({ asset: c.asset, cloid: c.cloid })),
  };
}

/**
 * Hyperliquid Dead-Man's Switch:
 * - Pass `time` (epoch ms, must be >= now + 5000) to schedule automatic cancel-all.
 * - Omit `time` to cancel an existing scheduled cancel.
 */
export function buildScheduleCancelAction(time?: number) {
  if (time !== undefined) {
    return { type: "scheduleCancel" as const, time };
  }
  return { type: "scheduleCancel" as const };
}

// ---------- EIP-712 Phantom Agent L1 Action Signing ----------

function u64be(n: number): Uint8Array {
  const b = new Uint8Array(8);
  let v = BigInt(n);
  for (let i = 7; i >= 0; i--) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function actionHash(
  action: Record<string, unknown>,
  vaultAddress: string | null,
  nonce: number,
  expiresAfter?: number | null,
): string {
  const parts: Uint8Array[] = [msgpackEncode(action), u64be(nonce)];
  if (!vaultAddress) {
    parts.push(new Uint8Array([0]));
  } else {
    parts.push(new Uint8Array([1]), getBytes(vaultAddress));
  }
  if (expiresAfter != null) {
    parts.push(new Uint8Array([0]), u64be(expiresAfter));
  }
  return keccak256(concatBytes(parts));
}

function intHex(h: string): string {
  return `0x${BigInt(h).toString(16)}`;
}

export function signL1Action(
  privateKeyOrWallet: string | { signingKey: SigningKey } | SigningKey,
  action: Record<string, unknown>,
  vaultAddress: string | null,
  nonce: number,
  isMainnet: boolean,
  expiresAfter?: number | null,
): L1Signature {
  const sk =
    typeof privateKeyOrWallet === "string"
      ? new SigningKey(privateKeyOrWallet)
      : "signingKey" in privateKeyOrWallet
        ? privateKeyOrWallet.signingKey
        : privateKeyOrWallet;

  const connectionId = actionHash(action, vaultAddress, nonce, expiresAfter);
  const agent = {
    source: isMainnet ? "a" : "b",
    connectionId,
  };
  const digest = TypedDataEncoder.hash(L1_DOMAIN, AGENT_TYPES, agent);
  const sig = sk.sign(digest);
  return {
    r: intHex(sig.r),
    s: intHex(sig.s),
    v: sig.v,
  };
}

export interface ParsedExchangeStatus {
  ok: boolean;
  kind: "filled" | "resting" | "success" | "error" | "other";
  oid?: number;
  totalSz?: number;
  avgPx?: number;
  message: string;
}

export function parseExchangeResponse(resp: unknown): ParsedExchangeStatus[] {
  if (!resp || typeof resp !== "object") {
    return [{ ok: false, kind: "error", message: "Empty exchange response" }];
  }
  const r = resp as {
    status?: string;
    response?:
      | string
      | {
          type?: string;
          data?: {
            statuses?: Array<
              | string
              | { filled?: { oid: number; totalSz: string; avgPx: string } }
              | { resting?: { oid: number } }
              | { error?: string }
            >;
          };
        };
  };

  if (r.status !== "ok") {
    const msg = typeof r.response === "string" ? r.response : JSON.stringify(r);
    return [{ ok: false, kind: "error", message: msg }];
  }

  const inner = r.response;
  if (!inner || typeof inner === "string") {
    return [{ ok: true, kind: "success", message: inner || "ok" }];
  }

  const statuses = inner.data?.statuses;
  if (!Array.isArray(statuses)) {
    return [{ ok: true, kind: "success", message: inner.type || "ok" }];
  }

  return statuses.map((s) => {
    if (s === "success") return { ok: true, kind: "success", message: "success" };
    if (typeof s === "string") return { ok: true, kind: "other", message: s };
    if ("filled" in s && s.filled) {
      return {
        ok: true,
        kind: "filled",
        oid: s.filled.oid,
        totalSz: Number(s.filled.totalSz),
        avgPx: Number(s.filled.avgPx),
        message: `filled ${s.filled.totalSz} @ ${s.filled.avgPx} (oid=${s.filled.oid})`,
      };
    }
    if ("resting" in s && s.resting) {
      return {
        ok: true,
        kind: "resting",
        oid: s.resting.oid,
        message: `resting (oid=${s.resting.oid})`,
      };
    }
    if ("error" in s && s.error) {
      return { ok: false, kind: "error", message: s.error };
    }
    return { ok: true, kind: "other", message: JSON.stringify(s) };
  });
}
