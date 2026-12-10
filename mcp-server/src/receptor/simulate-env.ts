// ============================================================
// Receptor — Simulator isolation
// ============================================================
// simulate.ts imports this module first. ESM evaluates imports in order, so
// these variables are set before any receptor module reads them at load time.
//
// Without it a simulator run writes into the live engram: action_log points in
// Qdrant (which future_probe then reads in real sessions), mycelium reports to
// the gateway, and persona/heatmap files in the MCP server's dist/receptor-output.
//
// ENGRAM_SIM_LIVE=1 keeps the environment as it is, for checking the pipeline
// end to end against a running gateway and Qdrant.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const UNREACHABLE = "http://127.0.0.1:1";

export const SIM_LIVE = process.env.ENGRAM_SIM_LIVE === "1";

if (SIM_LIVE) {
  console.error("[simulate] LIVE: writes go to the configured gateway, Qdrant and data dir");
} else {
  process.env.QDRANT_URL = UNREACHABLE;
  process.env.GATEWAY_URL = UNREACHABLE;
  process.env.ENGRAM_FACADE_URL = UNREACHABLE;

  if (!process.env.ENGRAM_DATA_DIR) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engram-sim-"));
    process.env.ENGRAM_DATA_DIR = dir;
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  }
  console.error(`[simulate] isolated: network off, data dir ${process.env.ENGRAM_DATA_DIR} (ENGRAM_SIM_LIVE=1 to use live)`);
}
