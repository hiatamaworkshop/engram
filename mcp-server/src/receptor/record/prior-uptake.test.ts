// ============================================================
// Prior uptake observer — Unit Tests (C22)
// ============================================================
// Run: npx tsx --test src/receptor/record/prior-uptake.test.ts

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NormalizedEvent, NormalizedAction } from "../types.js";
import {
  PRIOR_UPTAKE_WINDOW, openPriorUptake, observePriorUptake, closePriorUptake,
  clearPriorUptake, setPriorUptakeSink, type PriorUptakeRecord,
} from "./prior-uptake.js";

let log: PriorUptakeRecord[] = [];
let id = 0;

const ev = (action: NormalizedAction, p?: string, result: NormalizedEvent["result"] = "success"): NormalizedEvent =>
  ({ eventId: ++id, action, path: p, result, ts: Date.now() });

// Heatmap leaf paths: "/"-joined segments, no leading slash
const HOT = [{ path: "c:/repo/src/index.ts" }, { path: "c:/repo/src/util.ts" }];

beforeEach(() => {
  log = [];
  clearPriorUptake();
  setPriorUptakeSink(r => log.push(r));
});

describe("prior uptake", () => {
  it("counts hits on the previous hot paths in the first window and records priorBlock", () => {
    openPriorUptake({ priorBlock: true, injected: true }, HOT);
    observePriorUptake(ev("file_read", "C:\\Repo\\src\\other.ts"));
    observePriorUptake(ev("file_read", "C:\\Repo\\src\\index.ts"));   // hit, case and separators differ
    observePriorUptake(ev("file_edit", "c:/repo/src/index.ts"));      // hit, same path again
    observePriorUptake(ev("file_read", "/c/repo/src/util.ts"));       // not the same path
    for (let i = 4; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"));

    assert.equal(log.length, 1);
    const r = log[0];
    assert.equal(r.verdict, "measured");
    assert.equal(r.priorBlock, true);
    assert.equal(r.injected, true);
    assert.equal(r.seen, PRIOR_UPTAKE_WINDOW);
    assert.equal(r.hits, 2);
    assert.equal(r.distinctHits, 1);
    assert.equal(r.firstHitAt, 2);
    assert.equal(r.hotPathCount, 2);
  });

  it("measures starts without priorBlock the same way", () => {
    openPriorUptake({ priorBlock: false, injected: false }, HOT);
    for (let i = 0; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"));
    assert.equal(log.length, 1);
    assert.equal(log[0].verdict, "measured");
    assert.equal(log[0].priorBlock, false);
    assert.equal(log[0].hits, 0);
    assert.equal(log[0].firstHitAt, undefined);
  });

  it("ignores user prompts, failed touches and events after the window", () => {
    openPriorUptake({ priorBlock: true, injected: true }, HOT);
    observePriorUptake(ev("user_prompt"));
    observePriorUptake(ev("file_read", "c:/repo/src/index.ts", "failure"));
    for (let i = 1; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"));
    observePriorUptake(ev("file_read", "c:/repo/src/index.ts"));      // 11th tool event
    assert.equal(log.length, 1);
    assert.equal(log[0].seen, PRIOR_UPTAKE_WINDOW);
    assert.equal(log[0].hits, 0);
  });

  it("is undecidable when the previous session left no hot paths", () => {
    openPriorUptake({ priorBlock: true, injected: false }, null);
    observePriorUptake(ev("file_read", "c:/repo/src/index.ts"));
    openPriorUptake({ priorBlock: false, injected: false }, []);
    assert.equal(log.length, 2);
    assert.ok(log.every(r => r.verdict === "undecidable" && r.hotPathCount === 0));
  });

  it("is undecidable when the session ends before the window fills", () => {
    openPriorUptake({ priorBlock: true, injected: true }, HOT);
    observePriorUptake(ev("file_read", "c:/repo/src/index.ts"));
    closePriorUptake();
    closePriorUptake();
    assert.equal(log.length, 1);
    assert.equal(log[0].verdict, "undecidable");
    assert.equal(log[0].seen, 1);
    assert.equal(log[0].hits, 1);
  });
});
