import type { LatencyStats } from "./types";

export class Ewma {
  private value = 0;
  private count = 0;
  constructor(private alpha: number) {}

  setAlpha(alpha: number) {
    this.alpha = Math.min(1, Math.max(0.001, alpha));
  }

  update(sample: number): number {
    if (this.count === 0) {
      this.value = sample;
    } else {
      this.value = this.alpha * sample + (1 - this.alpha) * this.value;
    }
    this.count += 1;
    return this.value;
  }

  get current(): number {
    return this.value;
  }

  get samples(): number {
    return this.count;
  }

  reset() {
    this.value = 0;
    this.count = 0;
  }
}

export class RollingQuantiles {
  private buf: number[] = [];
  private cursor = 0;

  constructor(private capacity = 256) {}

  push(val: number) {
    if (!Number.isFinite(val) || val < 0) return;
    if (this.buf.length < this.capacity) {
      this.buf.push(val);
    } else {
      this.buf[this.cursor] = val;
      this.cursor = (this.cursor + 1) % this.capacity;
    }
  }

  stats(): LatencyStats {
    const n = this.buf.length;
    if (n === 0) return { p50: 0, p95: 0, p99: 0, samples: 0 };
    const sorted = [...this.buf].sort((a, b) => a - b);
    const pick = (q: number) => sorted[Math.min(n - 1, Math.floor(q * (n - 1)))];
    return {
      p50: round(pick(0.5), 1),
      p95: round(pick(0.95), 1),
      p99: round(pick(0.99), 1),
      samples: n,
    };
  }

  reset() {
    this.buf = [];
    this.cursor = 0;
  }
}

export function bpsDiff(a: number, b: number): number {
  if (!b || !Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return ((a - b) / b) * 10_000;
}

export function round(val: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

export function roundSize(size: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.floor(size * f) / f;
}

export function fundingToAprPct(funding1h: number): number {
  // Hyperliquid settles funding every hour (24 * 365 = 8760 intervals/year)
  return funding1h * 8760 * 100;
}

export function computePaybackHours(
  funding1h: number,
  perpFeeBps: number,
  spotFeeBps: number,
): number {
  const roundTripFeeBps = (perpFeeBps + spotFeeBps) * 2;
  const hourlyFundingBps = funding1h * 10_000;
  if (hourlyFundingBps <= 0.0001) return 9999;
  return round(roundTripFeeBps / hourlyFundingBps, 1);
}

export function makeCloid(): string {
  // Hyperliquid cloid format: 0x + 32 hex chars (128-bit)
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
