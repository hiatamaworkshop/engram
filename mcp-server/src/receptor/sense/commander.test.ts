// Run: npx tsx --test src/receptor/sense/commander.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Commander } from "./commander.js";
import type { NormalizedAction, NormalizedEvent } from "../types.js";

let id = 0;
const ev = (action: NormalizedAction, result: NormalizedEvent["result"] = "success"): NormalizedEvent =>
  ({ eventId: id++, action, result, ts: Date.now() });

const pattern = (events: NormalizedEvent[]) => {
  const c = new Commander();
  for (const e of events) c.record(e);
  return c.shortSnapshot().pattern;
};

describe("trial and error (C31)", () => {
  it("counts a command retried without edits as trial and error", () => {
    assert.equal(pattern([ev("shell_exec", "failure"), ev("shell_exec", "failure"), ev("shell_exec", "failure"), ev("shell_exec", "failure")]), "trial_error");
  });

  it("does not count mostly successful commands", () => {
    const runs = [ev("shell_exec"), ev("shell_exec", "failure"), ev("shell_exec"), ev("shell_exec", "failure"), ev("shell_exec")];
    assert.equal(pattern(runs), "implementation");
  });

  it("still needs three failures", () => {
    assert.equal(pattern([ev("file_read"), ev("file_read"), ev("file_read"), ev("shell_exec", "failure"), ev("shell_exec", "failure")]), "exploration");
  });
});
