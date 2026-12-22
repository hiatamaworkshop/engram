// ============================================================
// Prior uptake observer — Unit Tests (C22)
// ============================================================
// Run: npx tsx --test src/receptor/record/prior-uptake.test.ts

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NormalizedEvent, NormalizedAction } from "../types.js";
import {
  PRIOR_UPTAKE_WINDOW, openPriorUptake, observePriorUptake, closePriorUptake,
  clearPriorUptake, setPriorUptakeSink, markPriorBlockDelivered, notePriorCarrier,
  type PriorUptakeRecord,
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

// ---- C36: only the session that received the block is counted ----

const A = "aaaaaaaa-1111";
const B = "bbbbbbbb-2222";
const HIT = "c:/repo/src/index.ts";

describe("prior uptake counts the receiving session only (C36)", () => {
  it("a prompt delivery counts its session's events and sets the others aside", () => {
    openPriorUptake({ priorBlock: true, injected: false, pending: true }, HOT);
    markPriorBlockDelivered({ session: A });
    observePriorUptake(ev("file_read", HIT), B);          // another session: not counted
    observePriorUptake(ev("shell_exec"), B);
    observePriorUptake(ev("file_read", HIT), A);          // counted, a hit
    observePriorUptake(ev("file_read", HIT));             // no session at all: not counted
    for (let i = 1; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"), A);

    assert.equal(log.length, 1);
    const r = log[0];
    assert.equal(r.verdict, "measured");
    assert.equal(r.injected, true);
    assert.equal(r.seen, PRIOR_UPTAKE_WINDOW);
    assert.equal(r.hits, 1);
    assert.equal(r.firstHitAt, 1);
    assert.equal(r.otherSeen, 3);
    assert.equal(r.session, A.slice(0, 8));
  });

  it("an engram delivery learns the session from the carrying call, which is not counted", () => {
    openPriorUptake({ priorBlock: true, injected: false, pending: true }, HOT);
    markPriorBlockDelivered({ carrier: "engram" });

    observePriorUptake(ev("file_read", HIT), B);          // before the carrier is seen: nothing counts
    assert.equal(notePriorCarrier("Read", B), false);     // not an engram call
    assert.equal(notePriorCarrier("engram_pull", A), true);
    observePriorUptake(ev("memory_read"), A, true);       // the carrier itself
    observePriorUptake(ev("file_read", HIT), B);          // now another session
    for (let i = 1; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"), A);
    assert.equal(log.length, 0);                          // nine events of A: the carrier was not the first of them
    observePriorUptake(ev("shell_exec"), A);

    assert.equal(log.length, 1);
    assert.equal(log[0].seen, PRIOR_UPTAKE_WINDOW);
    assert.equal(log[0].hits, 0);
    assert.equal(log[0].otherSeen, 1);
    assert.equal(log[0].session, A.slice(0, 8));
  });

  it("an engram_status carrier is no event, and the first event after it counts", () => {
    openPriorUptake({ priorBlock: true, injected: false, pending: true }, HOT);
    markPriorBlockDelivered({ carrier: "engram" });
    assert.equal(notePriorCarrier("engram_status", A), true); // normalize drops it: observe never sees it
    observePriorUptake(ev("file_read", HIT), A);
    for (let i = 1; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"), A);
    assert.equal(log[0].seen, PRIOR_UPTAKE_WINDOW);
    assert.equal(log[0].hits, 1);
    assert.equal(log[0].firstHitAt, 1);
  });

  it("a start reply names its session by the engram_watch call, and only that one", () => {
    openPriorUptake({ priorBlock: true, injected: true, carrier: "watch" }, HOT);
    assert.equal(notePriorCarrier("engram_pull", B), false);  // a pull is not the start call
    assert.equal(notePriorCarrier("engram_watch", A), true);
    observePriorUptake(ev("file_read", HIT), B);
    observePriorUptake(ev("file_read", HIT), A);
    for (let i = 1; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"), A);
    assert.equal(log[0].verdict, "measured");
    assert.equal(log[0].hits, 1);
    assert.equal(log[0].otherSeen, 1);
  });

  it("a window whose session never shows up is undecidable, with the reason", () => {
    openPriorUptake({ priorBlock: true, injected: true, carrier: "watch" }, HOT);
    for (let i = 0; i < 15; i++) observePriorUptake(ev("file_read", HIT), B);
    closePriorUptake();
    assert.equal(log.length, 1);
    assert.equal(log[0].verdict, "undecidable");
    assert.equal(log[0].seen, 0);
    assert.equal(log[0].hits, 0);
    assert.match(log[0].reason!, /recipient session not identified/);
  });

  it("a prompt delivery without a session ends undecidable at once", () => {
    openPriorUptake({ priorBlock: true, injected: false, pending: true }, HOT);
    markPriorBlockDelivered({});
    assert.equal(log.length, 1);
    assert.equal(log[0].verdict, "undecidable");
    assert.equal(log[0].injected, true);
    assert.match(log[0].reason!, /recipient session unknown/);
    observePriorUptake(ev("file_read", HIT), A);
    assert.equal(log.length, 1);
  });

  it("a start without a block counts every session, as before", () => {
    openPriorUptake({ priorBlock: false, injected: false, carrier: "watch" }, HOT);
    assert.equal(notePriorCarrier("engram_watch", A), false);
    observePriorUptake(ev("file_read", HIT), A);
    observePriorUptake(ev("file_read", HIT), B);
    for (let i = 2; i < PRIOR_UPTAKE_WINDOW; i++) observePriorUptake(ev("shell_exec"));
    assert.equal(log[0].verdict, "measured");
    assert.equal(log[0].hits, 2);
    assert.equal(log[0].otherSeen, undefined);
    assert.equal(log[0].session, undefined);
  });
});
