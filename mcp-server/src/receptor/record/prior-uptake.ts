// ============================================================
// Receptor — Prior uptake observer (C22)
// ============================================================
// Does the Prior Block change what the agent does first? At every watch
// start, with or without priorBlock, the first PRIOR_UPTAKE_WINDOW tool
// events are matched against the previous session's hot paths. Comparing
// starts that carried the block with starts that did not tells whether the
// block moves the agent toward where the last session worked. A default
// start's block waits for the next presentation (C34); its window opens
// when the block is delivered, not at the start.
//
// Record-only, like adoption.ts: nothing here feeds learnedDelta. Without
// hot paths from the previous session there is nothing to compare, and the
// start is logged "undecidable".

import type { NormalizedEvent } from "../types.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { RECEPTOR_OUTPUT_DIR } from "../data-dir.js";

/** Tool events (user prompts excluded) observed after a start. */
export const PRIOR_UPTAKE_WINDOW = 10;

export interface PriorUptakeRecord {
  ts: number;
  /** priorBlock was asked for on start. */
  priorBlock: boolean;
  /** A Prior Block was actually put in the start response. */
  injected: boolean;
  verdict: "measured" | "undecidable";
  /** Tool events observed. */
  seen: number;
  /** Events that touched one of the previous hot paths. */
  hits: number;
  /** Distinct previous hot paths touched. */
  distinctHits: number;
  /** 1-based index of the first hitting event. */
  firstHitAt?: number;
  /** Hot paths the previous session left. */
  hotPathCount: number;
  reason?: string;
}

interface Open {
  priorBlock: boolean;
  injected: boolean;
  /**
   * The block waits for the next presentation (a default start, C34): no
   * event counts until it is delivered, and the window then starts afresh.
   */
  pending: boolean;
  hot: Set<string>;
  seen: number;
  hits: number;
  touched: Set<string>;
  firstHitAt?: number;
}

let _open: Open | null = null;

type Sink = (rec: PriorUptakeRecord) => void;
let _sink: Sink = fileSink;

export function setPriorUptakeSink(fn: Sink): void {
  _sink = fn;
}

/**
 * A watch started. hotPaths are the previous session's (null when it left
 * none). Any window still open from an earlier start is closed first.
 */
export function openPriorUptake(
  opts: { priorBlock: boolean; injected: boolean; pending?: boolean },
  hotPaths: Array<{ path: string }> | null,
): void {
  const pending = opts.pending ?? false;
  closePriorUptake("restarted");
  const hot = new Set((hotPaths ?? []).map(p => normalize(p.path)).filter(Boolean));
  if (hot.size === 0) {
    emit({
      ts: Date.now(), priorBlock: opts.priorBlock, injected: pending ? false : opts.injected,
      verdict: "undecidable", seen: 0, hits: 0, distinctHits: 0, hotPathCount: 0,
      reason: "no hot paths from the previous session",
    });
    return;
  }
  _open = {
    priorBlock: opts.priorBlock, injected: pending ? false : opts.injected, pending,
    hot, seen: 0, hits: 0, touched: new Set(),
  };
}

/** The open window, for status: waiting for its block, or events seen so far. */
export function priorUptakeProgress(): { pending: boolean; seen: number } | null {
  return _open ? { pending: _open.pending, seen: _open.seen } : null;
}

/**
 * A pending Prior Block reached the agent: the window starts now, as an
 * injected start. False when no window was waiting for one.
 */
export function markPriorBlockDelivered(): boolean {
  const o = _open;
  if (!o || !o.pending) return false;
  o.pending = false;
  o.injected = true;
  return true;
}

/** Feed every event of the presented scope. */
export function observePriorUptake(event: NormalizedEvent): void {
  const o = _open;
  if (!o || o.pending || event.action === "user_prompt") return;
  o.seen++;

  const p = event.path && event.result !== "failure" ? normalize(event.path) : "";
  if (p && o.hot.has(p)) {
    o.hits++;
    o.touched.add(p);
    if (o.firstHitAt === undefined) o.firstHitAt = o.seen;
  }

  if (o.seen >= PRIOR_UPTAKE_WINDOW) {
    finish(o, "measured");
    _open = null;
  }
}

/** The window cannot complete (stop, priority switch, restart). */
export function closePriorUptake(why = "session ended"): void {
  if (!_open) return;
  const reason = _open.pending ? `prior block not delivered (${why})` : `${why} after ${_open.seen} events`;
  finish(_open, "undecidable", reason);
  _open = null;
}

export function clearPriorUptake(): void {
  _open = null;
}

// ---- Helpers ----

function finish(o: Open, verdict: PriorUptakeRecord["verdict"], reason?: string): void {
  emit({
    ts: Date.now(),
    priorBlock: o.priorBlock,
    injected: o.injected,
    verdict,
    seen: o.seen,
    hits: o.hits,
    distinctHits: o.touched.size,
    ...(o.firstHitAt !== undefined ? { firstHitAt: o.firstHitAt } : {}),
    hotPathCount: o.hot.size,
    ...(reason ? { reason } : {}),
  });
}

function emit(rec: PriorUptakeRecord): void {
  try {
    _sink(rec);
  } catch {
    // observation must not crash the receptor
  }
}

/** Same shape as the heatmap's leaf paths: "/"-joined segments, case folded. */
export function normalize(p: string): string {
  return p.replace(/\\/g, "/").split("/").filter(Boolean).join("/").toLowerCase();
}

const SINK_PATH = path.join(RECEPTOR_OUTPUT_DIR, "prior-uptake.jsonl");

function fileSink(rec: PriorUptakeRecord): void {
  fs.mkdirSync(path.dirname(SINK_PATH), { recursive: true });
  fs.appendFileSync(SINK_PATH, JSON.stringify(rec) + "\n");
}
