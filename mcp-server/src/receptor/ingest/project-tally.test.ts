// ============================================================
// Receptor — events per project (roadmap C1)
// ============================================================
// Run: npx tsx --test src/receptor/ingest/project-tally.test.ts

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  countEvent, projectOf, projectTally, formatProjectTally, _resetProjectTally, UNKNOWN_PROJECT,
} from "./project-tally.js";

let calls: string[] = [];

beforeEach(() => {
  calls = [];
  _resetProjectTally((cwd) => {
    calls.push(cwd);
    return cwd.split("/").pop() ?? "";
  });
});

describe("projectOf", () => {
  it("is unknown without a cwd", () => {
    for (const cwd of [undefined, null, "", "  ", 42, {}]) {
      assert.equal(projectOf(cwd), UNKNOWN_PROJECT, String(cwd));
    }
    assert.deepEqual(calls, []);
  });

  it("resolves each cwd once", () => {
    assert.equal(projectOf("/w/alpha"), "alpha");
    assert.equal(projectOf("/w/alpha"), "alpha");
    assert.equal(projectOf("/w/beta"), "beta");
    assert.deepEqual(calls, ["/w/alpha", "/w/beta"]);
  });
});

describe("countEvent", () => {
  it("counts per project and keeps the last time", () => {
    countEvent("/w/alpha", 1000);
    countEvent("/w/beta", 2000);
    countEvent("/w/alpha", 3000);
    countEvent(undefined, 1500);
    assert.deepEqual(projectTally(), [
      { projectId: "alpha", events: 2, lastAt: 3000 },
      { projectId: "beta", events: 1, lastAt: 2000 },
      { projectId: UNKNOWN_PROJECT, events: 1, lastAt: 1500 },
    ]);
  });

  it("puts two folders of the same repository in one project", () => {
    _resetProjectTally(() => "engram");
    countEvent("/a/engram", 1);
    countEvent("/a/engram/mcp-server", 2);
    assert.deepEqual(projectTally(), [{ projectId: "engram", events: 2, lastAt: 2 }]);
  });
});

describe("formatProjectTally", () => {
  it("says so before any event", () => {
    assert.deepEqual(formatProjectTally(0), ["Projects: (no events yet)"]);
  });

  it("lists projects with counts and time since the last event", () => {
    countEvent("/w/alpha", 0);
    countEvent("/w/alpha", 10_000);
    countEvent("/w/beta-long", 0);
    const lines = formatProjectTally(10_000 + 125_000);
    assert.equal(lines[0], "Projects: 2");
    assert.equal(lines[1], "    alpha          2 events  last 2m ago");
    assert.equal(lines[2], "    beta-long      1 events  last 2m ago");
  });
});
