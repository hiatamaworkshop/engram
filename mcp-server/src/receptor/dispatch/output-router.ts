// ============================================================
// Receptor — Output Router
// ============================================================
// Routes executor results to declared output targets.
// Decouples executor logic from specific output sinks
// (hotmemo, engram, log, etc.).
//
// Targets are declared per-method in receptor-rules.json:
//   "output": { "targets": ["hotmemo", "log"], "format": "summary", "maxLength": 200 }
//
// Default (omitted output): { targets: ["hotmemo"], format: "raw" }

import { pushSubsystemResult, type SubsystemEntry } from "./subsystem-fifo.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { RECEPTOR_OUTPUT_DIR } from "../data-dir.js";

// ---- Types ----

export interface OutputConfig {
  targets: OutputTarget[];
  format?: "raw" | "summary" | "json";
  maxLength?: number;
}

export type OutputTarget = "hotmemo" | "log" | "engram" | "file" | "subsystem" | "silent";

export interface OutputPayload {
  methodId: string;
  toolName: string;
  agentState: string;
  raw: string;
  output?: OutputConfig;
  /** Project of the receptor scope that produced the result. Written into records. */
  projectId?: string;
  /** false: the scope presents nothing, so presentation targets are skipped. Default true. */
  present?: boolean;
}

/**
 * Targets the agent sees: hotmemo and subsystem both feed the subsystem FIFO
 * that hotmemo shows. The others are records.
 */
const PRESENTATION_TARGETS: ReadonlySet<OutputTarget> = new Set(["hotmemo", "subsystem"]);

// ---- Default config ----

const DEFAULT_OUTPUT: OutputConfig = {
  targets: ["hotmemo"],
  format: "raw",
};

// ---- Sink registry ----

type SinkFn = (payload: OutputPayload, formatted: string) => void | Promise<void>;

const _sinks = new Map<OutputTarget, SinkFn>();

/** Register a sink handler for an output target. */
export function registerSink(target: OutputTarget, fn: SinkFn): void {
  _sinks.set(target, fn);
}

// ---- Built-in sinks ----

/** Extract subsystem entry from output payload. */
function toSubsystemEntry(payload: OutputPayload, formatted: string): SubsystemEntry {
  const system = payload.toolName.split("_")[0] || payload.toolName;
  const fn = payload.toolName.split("_").slice(1).join("_") || "run";
  const msgStart = formatted.indexOf("| ");
  const message = msgStart >= 0 ? formatted.slice(msgStart + 2).trim() : formatted;
  return { system, fn, ts: Date.now(), message, methodId: payload.methodId };
}

// hotmemo: unified into subsystem FIFO (same ring buffer as all executors)
registerSink("hotmemo", (payload, formatted) => {
  pushSubsystemResult(toSubsystemEntry(payload, formatted));
});

// log: stderr output (visible in MCP server logs)
registerSink("log", (payload, formatted) => {
  console.error(`[output-router] ${payload.methodId}: ${formatted}`);
});

// silent: discard (useful for testing or fire-and-forget methods)
registerSink("silent", () => {});

// file: append formatted output to a fixed file path.
// Path is resolved relative to the receptor data directory.
const FILE_SINK_DIR = RECEPTOR_OUTPUT_DIR;
const FILE_SINK_PATH = path.join(FILE_SINK_DIR, "receptor-results.jsonl");

registerSink("file", (payload, formatted) => {
  try {
    fs.mkdirSync(FILE_SINK_DIR, { recursive: true });
    const entry = JSON.stringify({
      ts: Date.now(),
      method: payload.methodId,
      tool: payload.toolName,
      state: payload.agentState,
      projectId: payload.projectId ?? "unknown",
      result: formatted,
    });
    fs.appendFileSync(FILE_SINK_PATH, entry + "\n");
  } catch (err) {
    console.error(`[output-router] file sink error:`, err);
  }
});

// subsystem: alias for hotmemo — both route to same FIFO
registerSink("subsystem", (payload, formatted) => {
  pushSubsystemResult(toSubsystemEntry(payload, formatted));
});

// engram: deferred — registered by index.ts when ctx is available
// (receptor module has no direct access to engram API)

// ---- Format ----

function formatResult(payload: OutputPayload): string {
  const config = payload.output ?? DEFAULT_OUTPUT;
  const prefix = `[receptor → ${payload.toolName}] ${payload.agentState}`;

  switch (config.format) {
    case "json": {
      // Try to parse and re-serialize compactly
      try {
        const parsed = JSON.parse(payload.raw);
        const compact = JSON.stringify(parsed);
        const text = `${prefix} | ${compact}`;
        return config.maxLength ? text.slice(0, config.maxLength) : text;
      } catch {
        // Not valid JSON — fall through to raw
      }
      const text = `${prefix} | ${payload.raw}`;
      return config.maxLength ? text.slice(0, config.maxLength) : text;
    }

    case "summary": {
      // Truncate to maxLength, preserving prefix
      const text = `${prefix} | ${payload.raw}`;
      if (config.maxLength && text.length > config.maxLength) {
        return text.slice(0, config.maxLength - 3) + "...";
      }
      return text;
    }

    case "raw":
    default: {
      const text = `${prefix} | ${payload.raw}`;
      return config.maxLength ? text.slice(0, config.maxLength) : text;
    }
  }
}

// ---- Router ----

/**
 * Route an executor's result to all declared output targets.
 * Non-blocking — sink errors are logged but do not propagate.
 */
export function routeOutput(payload: OutputPayload): void {
  const config = payload.output ?? DEFAULT_OUTPUT;
  const formatted = formatResult(payload);

  for (const target of config.targets) {
    if (payload.present === false && PRESENTATION_TARGETS.has(target)) continue;
    const sink = _sinks.get(target);
    if (!sink) {
      console.error(`[output-router] unknown target "${target}" for method ${payload.methodId}`);
      continue;
    }

    try {
      const result = sink(payload, formatted);
      // Handle async sinks (fire-and-forget)
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch(err => {
          console.error(`[output-router] sink "${target}" error:`, err);
        });
      }
    } catch (err) {
      console.error(`[output-router] sink "${target}" error:`, err);
    }
  }
}
