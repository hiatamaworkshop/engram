// ============================================================
// Receptor — the future probe recalls knowledge from a failure (C29)
// ============================================================
// Run: npx tsx --test src/receptor/failure-probe.test.ts
//
// fetch stands in for Qdrant, the gateway and a Facade. Every request is
// recorded, so the test can check where the failure's error text went.

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "engram-failure-probe-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
process.env.RECEPTOR_PORT = "0";
process.env.ENGRAM_FACADE_URL = "http://facade.test";
process.env.QDRANT_URL = "http://qdrant.test";
process.env.GATEWAY_URL = "http://gateway.test";

/** Stands for a secret printed in an error (a token, a path, a key). */
const SECRET = "sk-test-SECRET-7f3a";

const knowledge = [
  {
    id: "k-cp932",
    vector: [1, 0, 0],
    payload: {
      summary: "Python MCP stdio server on Japanese Windows must reconfigure stdin and stdout to UTF-8",
      content: "UnicodeEncodeError: 'cp932' codec can't encode character. Fix: sys.stdout.reconfigure(encoding='utf-8').",
      tags: ["gotcha"], trigger: "error-resolved", projectId: "vcp", ingestedAt: "2026-12-01T00:00:00Z",
    },
  },
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `f${i}`, vector: [0, 1, 0],
    payload: { summary: `unrelated milestone number ${i} about layouts`, projectId: "other", ingestedAt: "2026-12-01T00:00:00Z" },
  })),
];

let actionLog: Array<{ vector: number[]; payload: Record<string, unknown> }> = [];
const requests: Array<{ url: string; body: string }> = [];
const realFetch = globalThis.fetch;

globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  const body = String(init?.body ?? "");
  requests.push({ url: u, body });
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (u.endsWith("/collections/engram/points/scroll")) return json({ result: { points: knowledge, next_page_offset: null } });
  if (u.endsWith("/collections/action_log/points/scroll")) return json({ result: { points: actionLog } });
  // The enriched centroid is shaped only when a fixed node lies near it.
  if (u.includes("/points/search") && body.includes('"fixed"')) {
    return json({ result: [{ id: "fx", score: 0.6, payload: { summary: "a fixed node", tags: ["howto"] } }] });
  }
  if (u.includes("/points/search")) return json({ result: [] });
  if (u.startsWith("http://gateway.test/embed")) return json({ vector: [1, 0, 0] });
  if (u === "http://facade.test/lookup") return json({ results: [] });
  if (u === "http://facade.test/push") return json({ error: "down" }, 500);
  return json({ result: {} });
}) as typeof fetch;

const receptor = await import("./index.js");
const passive = await import("./dispatch/passive.js");
const { parseHookPayload } = await import("./ingest/hook-payload.js");
const { runProbe, clearFutureProbe, FAILURE_MAX_AGE_MS } = await import("./record/future-probe.js");
const { clearFailureRecall } = await import("./record/failure-recall.js");
const { RECEPTOR_OUTPUT_DIR } = await import("./data-dir.js");
const { ZERO_EMOTION } = await import("./types.js");

const failurePayload = {
  hook_event_name: "PostToolUseFailure",
  tool_name: "Bash",
  tool_input: { command: "python export.py" },
  error: `Exit code 1\nUnicodeEncodeError: 'cp932' codec can't encode character '\\u2014' (token ${SECRET})`,
};

const sixPoints = () => Array.from({ length: 6 }, (_, i) => ({
  vector: [0.2, 0.9, i * 0.01],
  payload: { entropy: 0.5, ts: 1000 - i, state: "stuck", emotion: { ...ZERO_EMOTION, frustration: 0.7 } },
}));

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 20));
  }
}

const read = (name: string) => {
  const p = join(RECEPTOR_OUTPUT_DIR, name);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
};

after(() => {
  receptor.setWatch(false);
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
});

describe("a failure seen by the receptor", () => {
  before(() => {
    actionLog = sixPoints();
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("is recalled by the future probe, and its error text reaches no record and no Facade", async () => {
    // Queue the future probe as a frustration spike in a stuck state would.
    // The queue is drained by the next event of the scope that fires, so the
    // failure is repeated, as an agent stuck on it would, until one does.
    passive.onFireSignals([{
      kind: "frustration_spike", intensity: 1, ts: Date.now(),
      emotion: { ...ZERO_EMOTION, frustration: 0.7 },
      agentState: "stuck", pattern: "trial_error",
    }], { state: passive.createPassiveState(), present: true });
    const embedded = () => requests.some(r => r.url.startsWith("http://gateway.test/embed") && r.body.includes("cp932"));
    for (let i = 0; i < 40 && !embedded(); i++) {
      receptor.ingestEvent(parseHookPayload(failurePayload)!, "alpha");
      await new Promise(r => setTimeout(r, 10));
    }

    await until(() => read("receptor-results.jsonl").includes("for this failure"));
    assert.ok(read("receptor-results.jsonl").includes("reconfigure stdin and stdout"));

    // The centroid path ran too: the Facade was asked, and the shaped centroid
    // went to /push, then (push failing) to sphere-ready.jsonl.
    await until(() => requests.some(r => r.url === "http://facade.test/push"));
    await until(() => read("sphere-ready.jsonl").length > 0);
    assert.ok(requests.some(r => r.url === "http://facade.test/lookup"));

    const leaked = requests.filter(r => !r.url.startsWith("http://gateway.test/embed") && (r.url + r.body).includes(SECRET));
    assert.deepEqual(leaked.map(r => r.url), []);
    assert.ok(requests.some(r => r.url.startsWith("http://gateway.test/embed") && r.body.includes("cp932")),
      "the error text is embedded by the local gateway to order candidates");
    for (const f of ["sphere-ready.jsonl", "receptor-results.jsonl", "label-queue.jsonl", "adoption.jsonl"]) {
      assert.equal(read(f).includes(SECRET), false, f);
    }
  });
});

describe("runProbe", () => {
  const ctx = (projectId: string) => ({
    topPaths: [], emotion: { ...ZERO_EMOTION, frustration: 0.7 }, agentState: "stuck" as const, entropy: 0.5, projectId,
  });
  const failure = (text: string, ts = Date.now()) => ({ text, command: "python x.py", ts });

  beforeEach(() => {
    actionLog = [];              // no centroid: only failure recall can show anything
    clearFutureProbe();
    clearFailureRecall();
  });

  it("shows nothing when the failure matches no knowledge", async () => {
    assert.deepEqual(await runProbe(ctx("p1"), failure("TypeError: object of type 'int' has no len()")), []);
    assert.deepEqual(await runProbe(ctx("p1"), null), []);
  });

  it("shows a node once per session, again after the watch restarts", async () => {
    const text = "UnicodeEncodeError: 'cp932' codec can't encode character";
    const first = await runProbe(ctx("p2"), failure(text));
    assert.deepEqual(first.map(r => [r.id, r.source]), [["k-cp932", "failure"]]);
    assert.deepEqual(await runProbe(ctx("p2"), failure(text)), []);
    clearFutureProbe();
    assert.equal((await runProbe(ctx("p2"), failure(text))).length, 1);
  });

  it("ignores a failure older than the age limit", async () => {
    const old = failure("UnicodeEncodeError: 'cp932' codec", Date.now() - FAILURE_MAX_AGE_MS - 1);
    assert.deepEqual(await runProbe(ctx("p3"), old), []);
  });

  it("no longer returns action_log entries", async () => {
    actionLog = sixPoints();
    const urls: string[] = [];
    const before = requests.length;
    await runProbe(ctx("p4"), null);
    for (const r of requests.slice(before)) urls.push(r.url);
    assert.equal(urls.some(u => u.includes("/collections/action_log/points/search")), false, urls.join("\n"));
  });
});

describe("a run of failures without edits (C31)", () => {
  const ok = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm run build" }, tool_response: { stdout: "done" } };
  const flowGate = () => /\[A\] Flow gate: (\S+)/.exec(receptor.formatState())?.[1];

  before(() => {
    actionLog = [];
    clearFutureProbe();
    clearFailureRecall();
    receptor.setPriorityProject("beta");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("fires the future probe after work that closed the flow gate", async () => {
    // Steady successful commands first, as in the live check: flow rises.
    for (let i = 0; i < 12; i++) receptor.ingestEvent(parseHookPayload(ok)!, "beta");
    assert.equal(flowGate(), "ACTIVE");

    // Then the same command fails, retried without editing a file.
    const shown = () => read("receptor-results.jsonl").split("\n").some(l => l.includes('"projectId":"beta"') && l.includes("for this failure"));
    for (let i = 0; i < 12 && !shown(); i++) {
      receptor.ingestEvent(parseHookPayload(failurePayload)!, "beta");
      await new Promise(r => setTimeout(r, 20));
    }
    await until(shown);
    assert.equal(flowGate(), "open");
  });
});
