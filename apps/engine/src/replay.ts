import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { RECORDINGS_DIR } from "./recorder";
import { runReplayFile } from "./replay-runner";

function parseArgs() {
  const args = process.argv.slice(2);
  let file = "";
  let latencies = [0, 40, 80, 150, 250];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" && args[i + 1]) {
      file = args[++i];
    } else if (args[i] === "--latency" && args[i + 1]) {
      latencies = args[++i]
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
    }
  }

  if (!file) {
    try {
      const files = readdirSync(RECORDINGS_DIR)
        .filter((f) => f.endsWith(".ndjson"))
        .map((f) => ({ f, mtime: statSync(resolve(RECORDINGS_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length > 0) {
        file = resolve(RECORDINGS_DIR, files[0].f);
      }
    } catch {
      // Directory doesn't exist yet
    }
  }

  return { file, latencies };
}

const { file, latencies } = parseArgs();
if (!file) {
  console.error(
    "No recording found. Start the engine and toggle REC (or set RECORD_TICKS=true), then run:\n  bun run replay -- --file recordings/<file>.ndjson --latency 0,40,80,150,250",
  );
  process.exit(1);
}

console.log(`\nReplaying: ${file}`);
console.log(`Latencies: ${latencies.join("ms, ")}ms\n`);
const results = runReplayFile(file, latencies);
console.table(
  results.map((r) => ({
    "Latency (ms)": r.latencyMs,
    Events: r.eventsProcessed,
    Fills: r.fillCount,
    "LL/Basis": `${r.leadLagFills}/${r.basisFills}`,
    "Gross ($)": r.grossPnlUsd,
    "Fees ($)": r.feesUsd,
    "Net ($)": r.netPnlUsd,
    "Avg Edge (bp)": r.avgEdgeBps,
    "Mkt +1s (bp)": r.avgMarkout1sBps ?? "-",
    "Mkt +5s (bp)": r.avgMarkout5sBps ?? "-",
    "Win %": r.winRatePct,
  })),
);
