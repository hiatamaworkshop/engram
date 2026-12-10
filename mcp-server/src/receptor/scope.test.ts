// ============================================================
// Receptor — per-project scopes (roadmap C2)
// ============================================================
// Run: npx tsx --test src/receptor/scope.test.ts

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate the data dir before the receptor reads it at import time.
const home = mkdtempSync(join(tmpdir(), "engram-scope-test-"));
process.env.ENGRAM_DATA_DIR = home;

const { ScopeTable } = await import("./scope.js");
const receptor = await import("./index.js");
const passive = await import("./dispatch/passive.js");
const router = await import("./dispatch/output-router.js");
const { ZERO_EMOTION } = await import("./types.js");
const { RECEPTOR_OUTPUT_DIR } = await import("./data-dir.js");

after(() => {
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("ScopeTable", () => {
  it("creates a scope on its project's first touch, once", () => {
    const created: string[] = [];
    const t = new ScopeTable("p", { onCreate: (s) => created.push(s.projectId) });
    const a = t.touch("a", 0);
    assert.equal(t.touch("a", 1), a);
    assert.deepEqual(created, ["a"]);
  });

  it("drops a scope idle longer than idleMs, through onDrop, but never the priority", () => {
    const dropped: string[] = [];
    const t = new ScopeTable("p", { idleMs: 100, onDrop: (s) => dropped.push(s.projectId) });
    t.touch("p", 0);
    t.touch("a", 0);
    t.touch("b", 90);
    assert.equal(t.expire(150), 1);
    assert.deepEqual(dropped, ["a"]);
    assert.deepEqual(t.list().map(s => s.projectId).sort(), ["b", "p"]);
  });

  it("drops the scope unused longest when full, never the priority", () => {
    const dropped: string[] = [];
    const t = new ScopeTable("p", { max: 3, idleMs: 1e9, onDrop: (s) => dropped.push(s.projectId) });
    t.touch("p", 0);
    t.touch("a", 1);
    t.touch("b", 2);
    t.touch("a", 3);
    t.touch("c", 4);
    assert.deepEqual(dropped, ["b"]);
    assert.deepEqual(t.list().map(s => s.projectId).sort(), ["a", "c", "p"]);
  });

  it("clear() drops every scope through onDrop", () => {
    const dropped: string[] = [];
    const t = new ScopeTable("p", { onDrop: (s) => dropped.push(s.projectId) });
    t.touch("p");
    t.touch("a");
    t.clear();
    assert.deepEqual(dropped.sort(), ["a", "p"]);
    assert.equal(t.list().length, 0);
  });
});

/** Events that make the emotion engine fire within a few events. */
function feed(projectId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    receptor.ingestEvent({ tool_name: "Bash", tool_input: { command: "npm test" }, exit_code: 1 }, projectId);
    receptor.ingestEvent({ tool_name: "Read", tool_input: { file_path: `/w/${projectId}/src/f${i % 3}.ts` } }, projectId);
  }
}

describe("events of one project do not touch another project's scope", () => {
  before(() => {
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("beta's events leave alpha's emotion, heatmap and signals empty", () => {
    feed("beta", 15);
    const beta = receptor.getScopeState("beta")!;
    assert.ok(beta.eventCount > 0);
    assert.ok(beta.topPaths.length > 0);
    assert.notDeepEqual(beta.emotion, ZERO_EMOTION);

    const alpha = receptor.getScopeState("alpha")!;
    assert.equal(alpha.eventCount, 0);
    assert.deepEqual(alpha.emotion, ZERO_EMOTION);
    assert.deepEqual(alpha.signals, []);
    assert.deepEqual(alpha.topPaths, []);
  });

  it("alpha's events leave beta's state as it was", () => {
    const beforeBeta = receptor.getScopeState("beta")!;
    feed("alpha", 15);
    assert.deepEqual(receptor.getScopeState("beta"), beforeBeta);
    assert.ok(receptor.getScopeState("alpha")!.topPaths.every(p => p.includes("alpha")));
  });

  it("an event without a project goes to the priority scope", () => {
    const n = receptor.getScopeState("alpha")!.eventCount;
    receptor.ingestEvent({ tool_name: "Read", tool_input: { file_path: "/w/alpha/x.ts" } });
    assert.equal(receptor.getScopeState("alpha")!.eventCount, n + 1);
  });

  it("status lists the scopes and marks the priority", () => {
    const text = receptor.formatState();
    assert.match(text, /Priority: alpha/);
    assert.match(text, /Scopes: 2/);
    assert.match(text, /\* alpha /);
    assert.match(text, /  beta /);
  });
});

describe("executors run with the project of the scope that fired", () => {
  const seen: { projectId: string; present: boolean }[] = [];

  before(() => {
    // action_logger matches every signal, so any fire queues it.
    receptor.registerExecutor("action_logger", {
      type: "internal",
      handler: async (_m, ctx) => { seen.push({ projectId: ctx.projectId, present: ctx.present }); },
    });
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("carries projectId and present per scope", async () => {
    feed("gamma", 10);
    feed("alpha", 10);
    await new Promise((r) => setImmediate(r));
    assert.ok(seen.some(s => s.projectId === "gamma" && s.present === false), JSON.stringify(seen));
    assert.ok(seen.some(s => s.projectId === "alpha" && s.present === true), JSON.stringify(seen));
    assert.ok(seen.every(s => s.projectId === "gamma" || s.projectId === "alpha"));
  });
});

describe("presentation is dropped for a scope that does not present", () => {
  const signal = (kind: "frustration_spike") => ({
    kind, intensity: 1, ts: Date.now(),
    emotion: { ...ZERO_EMOTION, frustration: 1 },
    agentState: "stuck" as const, pattern: "trial_error" as const,
  });

  beforeEach(() => {
    passive.drainRecommendations();
    passive.drainAutoQueue();
  });

  it("notify methods queue only when presenting", () => {
    passive.onFireSignals([signal("frustration_spike")], { state: passive.createPassiveState(), present: false });
    assert.deepEqual(passive.drainRecommendations(), []);
    passive.onFireSignals([signal("frustration_spike")], { state: passive.createPassiveState(), present: true });
    assert.ok(passive.drainRecommendations().some(m => m.id === "frustration_alert"));
  });

  it("refractory state is per scope", () => {
    const scoreOf = (state: ReturnType<typeof passive.createPassiveState>): number => {
      passive.onFireSignals([signal("frustration_spike")], { state, present: true });
      return passive.drainRecommendations().find(m => m.id === "frustration_alert")?.score ?? 0;
    };
    const a = passive.createPassiveState();
    const first = scoreOf(a);
    assert.ok(first > 0);
    // The same scope again is suppressed by its own refractory state
    assert.ok(scoreOf(a) < first);
    // A fresh scope is not suppressed by a's fires
    assert.equal(scoreOf(passive.createPassiveState()), first);
  });

  it("routeOutput skips hotmemo and subsystem, and the file sink records the projectId", () => {
    const hits: string[] = [];
    router.registerSink("hotmemo", () => { hits.push("hotmemo"); });
    router.registerSink("subsystem", () => { hits.push("subsystem"); });
    router.registerSink("log", () => { hits.push("log"); });
    router.routeOutput({
      methodId: "m", toolName: "t", agentState: "stuck", raw: "x",
      output: { targets: ["hotmemo", "subsystem", "log", "file"] },
      projectId: "gamma", present: false,
    });
    assert.deepEqual(hits, ["log"]);
    const file = join(RECEPTOR_OUTPUT_DIR, "receptor-results.jsonl");
    assert.ok(existsSync(file));
    const last = JSON.parse(readFileSync(file, "utf-8").trim().split("\n").pop()!);
    assert.equal(last.projectId, "gamma");
  });
});
