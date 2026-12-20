// ============================================================
// Receptor — the default start resumes the last explicit start (C33)
// ============================================================
// Run: npx tsx --test src/receptor/watch-resume.test.ts

import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "engram-watch-resume-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;

const receptor = await import("./index.js");
const { loadSavedWatch } = await import("./watch-resume.js");
const { parseHookPayload } = await import("./ingest/hook-payload.js");
const saved = join(home, "receptor-output", "watch-options.json");

/** The primary exits and another instance, of project `own`, becomes primary. */
function handOver(own: string): string {
  receptor.setWatch(false);
  receptor.setPriorityProject(own);
  return receptor.startDefaultWatch();
}

beforeEach(() => {
  receptor.setWatch(false);
  rmSync(saved, { force: true });
});

after(() => {
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("startDefaultWatch", () => {
  it("resumes the options and priority of the last explicit start", () => {
    receptor.setPriorityProject("alpha");
    receptor.runWatchCommand({ action: "start", persona: true, priorBlock: true, priority: "beta" });
    assert.deepEqual(receptor.getWatchOptions(), { learn: false, persona: true, priorBlock: true });

    const msg = handOver("gamma");
    assert.equal(receptor.getState().watching, true);
    assert.deepEqual(receptor.getWatchOptions(), { learn: false, persona: true, priorBlock: true });
    assert.equal(receptor.getPriorityProject(), "beta");
    assert.match(msg, /resumed: persona, priorBlock/);
  });

  it("resumes after an explicit stop too", () => {
    receptor.runWatchCommand({ action: "start", learn: true });
    receptor.runWatchCommand({ action: "stop" });
    handOver("gamma");
    assert.deepEqual(receptor.getWatchOptions(), { learn: true, persona: false, priorBlock: false });
  });

  it("starts plain with the instance's own project when nothing is saved", () => {
    assert.equal(existsSync(saved), false);
    handOver("gamma");
    assert.equal(receptor.getState().watching, true);
    assert.deepEqual(receptor.getWatchOptions(), { learn: false, persona: false, priorBlock: false });
    assert.equal(receptor.getPriorityProject(), "gamma");
  });

  for (const [what, content] of [["is not JSON", "{not json"], ["holds an array", "[]"]]) {
    it(`starts plain when the file ${what}`, () => {
      receptor.runWatchCommand({ action: "start", persona: true, priority: "beta" });
      writeFileSync(saved, content);
      const msg = handOver("gamma");
      assert.deepEqual(receptor.getWatchOptions(), { learn: false, persona: false, priorBlock: false });
      assert.equal(receptor.getPriorityProject(), "gamma");
      assert.doesNotMatch(msg, /resumed/);
    });
  }
});

describe("Prior Block on the default start (C34)", () => {
  const out = join(home, "receptor-output");
  const uptake = join(out, "prior-uptake.jsonl");
  const rows = () => existsSync(uptake)
    ? readFileSync(uptake, "utf-8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const read = (path: string) => ({
    hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: path }, tool_response: {},
  });

  /** A saved priorBlock start, then a handover with a previous session to show. */
  function defaultStartWithBlock(): string {
    receptor.runWatchCommand({ action: "start", priorBlock: true, priority: "gamma" });
    receptor.setWatch(false);
    writeFileSync(join(out, "experience-package.json"), JSON.stringify({
      $schema: "experience-package-v1", ts: Date.now(), persona: null, priorBlock: [["A", 1]],
    }));
    writeFileSync(join(out, "heatmap.json"), JSON.stringify({ topPaths: [{ path: "/w/hot.ts", count: 3 }] }));
    rmSync(uptake, { force: true });
    receptor.setPriorityProject("gamma");
    return receptor.startDefaultWatch();
  }
  const feed = (n: number, path: string) => {
    for (let i = 0; i < n; i++) receptor.ingestEvent(parseHookPayload(read(path))!, "gamma");
  };

  it("is delivered once to the priority project, and the window counts from there", () => {
    const msg = defaultStartWithBlock();
    assert.doesNotMatch(msg, /\["A",1\]/);
    feed(12, "/w/other.ts"); // before delivery: not counted
    assert.deepEqual(rows(), []);

    assert.deepEqual(receptor.drainPresentation("delta", true), []);
    const first = receptor.drainPresentation("gamma", true);
    assert.equal(first.filter(r => r[1] === "prior").length, 1);
    assert.match(first.find(r => r[1] === "prior")![3], /\["A",1\]/);
    assert.equal(receptor.drainPresentation("gamma", true).filter(r => r[1] === "prior").length, 0);

    feed(1, "/w/hot.ts");
    feed(9, "/w/other.ts");
    const [row] = rows();
    assert.deepEqual([row.priorBlock, row.injected, row.verdict, row.seen, row.hits], [true, true, "measured", 10, 1]);
  });

  for (const [what, end] of [
    ["a stop", () => receptor.setWatch(false)],
    ["a priority switch", () => receptor.runWatchCommand({ priority: "delta" })],
  ] as const) {
    it(`records not delivered when ${what} comes first, and never delivers it later`, () => {
      defaultStartWithBlock();
      end();
      const [row] = rows();
      assert.deepEqual([row.priorBlock, row.injected, row.verdict], [true, false, "undecidable"]);
      assert.match(row.reason, /prior block not delivered/);
      assert.equal(receptor.drainPresentation("gamma", true).filter(r => r[1] === "prior").length, 0);
    });
  }

  it("shows in status whether it waits, was delivered, or was dropped", () => {
    defaultStartWithBlock();
    assert.match(receptor.formatPriorBlockFate(), /^Prior Block: pending — goes with gamma's next prompt or engram response$/);
    assert.match(receptor.formatState(), /Prior Block: pending/);
    receptor.drainPresentation("gamma", true);
    feed(3, "/w/other.ts");
    assert.match(receptor.formatPriorBlockFate(), /^Prior Block: delivered \S+ in an engram response · uptake 3\/10$/);

    defaultStartWithBlock();
    receptor.runWatchCommand({ priority: "delta" });
    assert.match(receptor.formatPriorBlockFate(), /^Prior Block: dropped \S+ before delivery \(priority switched\)$/);

    receptor.setWatch(false);
    receptor.runWatchCommand({ action: "start" });
    assert.equal(receptor.formatPriorBlockFate(), "");
  });

  it("is shown in the reply and recorded as injected on an explicit start", () => {
    writeFileSync(join(out, "experience-package.json"), JSON.stringify({
      $schema: "experience-package-v1", ts: Date.now(), persona: null, priorBlock: [["A", 1]],
    }));
    rmSync(join(out, "heatmap.json"), { force: true });
    rmSync(uptake, { force: true });
    const msg = receptor.runWatchCommand({ action: "start", priorBlock: true });
    assert.match(msg, /\["A",1\]/);
    assert.deepEqual([rows()[0].priorBlock, rows()[0].injected], [true, true]);
    assert.equal(receptor.drainPresentation(receptor.getPriorityProject(), true).filter(r => r[1] === "prior").length, 0);
  });
});

describe("runWatchCommand saving", () => {
  it("a start without options writes them off", () => {
    receptor.runWatchCommand({ action: "start", persona: true, priorBlock: true });
    receptor.runWatchCommand({ action: "stop" });
    receptor.runWatchCommand({ action: "start" });
    handOver("gamma");
    assert.deepEqual(receptor.getWatchOptions(), { learn: false, persona: false, priorBlock: false });
  });

  it("a start while watching saves nothing, since it changes nothing", () => {
    receptor.runWatchCommand({ action: "start", persona: true });
    receptor.runWatchCommand({ action: "start" });
    assert.equal(loadSavedWatch()?.persona, true);
  });

  it("a priority switch alone is saved, keeping the options", () => {
    receptor.runWatchCommand({ action: "start", priorBlock: true, priority: "alpha" });
    receptor.runWatchCommand({ priority: "delta" });
    handOver("gamma");
    assert.equal(receptor.getPriorityProject(), "delta");
    assert.equal(receptor.getWatchOptions().priorBlock, true);
  });
});
