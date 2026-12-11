import { mkdirSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RecordedEvent } from "@hl-hft/core";

export const RECORDINGS_DIR = resolve(import.meta.dir, "../../../recordings");

export class TickRecorder {
  private active = false;
  private filePath: string | null = null;
  private buffer: string[] = [];
  private eventsWritten = 0;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private readonly maxEventsPerFile = 250_000;

  start(): string {
    if (this.active && this.filePath) return this.filePath;
    mkdirSync(RECORDINGS_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.filePath = resolve(RECORDINGS_DIR, `session-${stamp}.ndjson`);
    this.eventsWritten = 0;
    this.buffer = [];
    this.active = true;
    this.flushTimer = setInterval(() => this.flush(), 500);
    console.log("[recorder] started:", this.filePath);
    return this.filePath;
  }

  stop() {
    if (!this.active) return;
    this.flush();
    this.active = false;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    console.log("[recorder] stopped, total events:", this.eventsWritten);
  }

  record(event: RecordedEvent) {
    if (!this.active || !this.filePath) return;
    if (this.eventsWritten >= this.maxEventsPerFile) {
      this.stop();
      return;
    }
    this.buffer.push(JSON.stringify(event));
    if (this.buffer.length >= 100) {
      this.flush();
    }
  }

  flush() {
    if (!this.filePath || this.buffer.length === 0) return;
    const chunk = `${this.buffer.join("\n")}\n`;
    const count = this.buffer.length;
    this.buffer = [];
    try {
      appendFileSync(this.filePath, chunk, "utf8");
      this.eventsWritten += count;
    } catch (err) {
      console.warn("[recorder] flush failed:", err);
    }
  }

  status() {
    return {
      active: this.active,
      filePath: this.filePath ? this.filePath.split("/").pop() ?? null : null,
      eventsWritten: this.eventsWritten,
    };
  }
}
