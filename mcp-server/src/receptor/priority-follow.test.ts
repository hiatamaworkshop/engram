// ============================================================
// Receptor — the priority follows the user off a quiet project (C40)
// ============================================================
// Run: npx tsx --test src/receptor/priority-follow.test.ts

import { describe, it, beforeEach, afterEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "engram-priority-follow-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
delete process.env.ENGRAM_RECEPTOR_SCOPE_IDLE_MS;

const receptor = await import("./index.js");
const { loadSavedWatch } = await import("./watch-resume.js");
const { parseHookPayload } = await import("./ingest/hook-payload.js");
const saved = join(home, "receptor-output", "watch-options.json");

const MIN = 60_000;
const later = (min: number) => mock.timers.tick(min * MIN);
const toolEvent = (projectId: string) => receptor.ingestEvent(parseHookPayload({
  hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "/w/a.ts" }, tool_response: {},
})!, projectId);
/** The primary exits and another instance, of project `own`, becomes primary. */
function handOver(own: string): void {
  receptor.setWatch(false);
  receptor.setPriorityProject(own);
  receptor.startDefaultWatch();
}

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  receptor.setWatch(false);
  rmSync(saved, { force: true });
  receptor.setPriorityProject("alpha");
  receptor.setWatch(true);
});

afterEach(() => mock.timers.reset());

after(() => {
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("a prompt from another project (C40)", () => {
  it("moves the priority once the priority project has been idle for 30 minutes", () => {
    later(30);
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "beta");
    assert.equal(loadSavedWatch()?.priority, "beta");
    assert.match(receptor.formatState(), /moved here \S+: prompted while alpha was idle/);
  });

  it("does not move it before then", () => {
    later(29);
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "alpha");
  });

  for (const [what, activity] of [
    ["a tool event", () => toolEvent("alpha")],
    ["a user turn", () => receptor.recordTurn("user", "alpha")],
    ["an agent turn", () => receptor.recordTurn("agent", "alpha")],
  ] as const) {
    it(`counts ${what} of the priority project as activity`, () => {
      later(29);
      activity();
      later(29);
      receptor.recordTurn("user", "beta");
      assert.equal(receptor.getPriorityProject(), "alpha");
    });
  }

  it("is the only thing that moves it: not a tool event, an agent turn, or a prompt without cwd", () => {
    later(60);
    toolEvent("beta");
    receptor.recordTurn("agent", "beta");
    receptor.recordTurn("user", "unknown");
    assert.equal(receptor.getPriorityProject(), "alpha");
  });

  it("leaves an explicitly chosen priority alone for 30 minutes, even with no events", () => {
    later(60);
    receptor.runWatchCommand({ priority: "gamma" });
    later(29);
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "gamma");
    later(1);
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "beta");
  });
});

describe("across a change of primary (C40)", () => {
  it("a priority left behind moves on the first prompt", () => {
    receptor.runWatchCommand({ priority: "gamma" });
    later(60);
    handOver("delta");
    assert.equal(receptor.getPriorityProject(), "gamma");
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "beta");
  });

  it("a priority in use until just before stays", () => {
    receptor.runWatchCommand({ priority: "gamma" });
    later(60);
    toolEvent("gamma");
    later(10);
    handOver("delta");
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "gamma");
  });

  it("a file saved without the time is as old as its savedAt", () => {
    writeFileSync(saved, JSON.stringify({ priority: "gamma", savedAt: Date.now() - 60 * MIN }));
    handOver("delta");
    receptor.recordTurn("user", "beta");
    assert.equal(receptor.getPriorityProject(), "beta");
  });
});
