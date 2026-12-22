// ============================================================
// Receptor — a pending Prior Block goes out with a prompt (C37)
// ============================================================
// Runs the real turn hook against the real HTTP server.
// Run: npx tsx --test src/receptor/ingest/prior-hook.test.ts

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";

// Isolate HOME and the data dir before http.ts reads them at import time.
const home = mkdtempSync(join(tmpdir(), "engram-prior-hook-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
process.env.RECEPTOR_PORT = "0"; // any free port: never collide with a live receptor

const discoveryDir = join(home, ".engram");
const out = join(home, "receptor-output");
const uptake = join(out, "prior-uptake.jsonl");
const hooksDir = resolve(import.meta.dirname, "..", "..", "..", "..", "hooks");

const http = await import("./http.js");
const receptor = await import("../index.js");
const tally = await import("./project-tally.js");
const { parseHookPayload } = await import("./hook-payload.js");

const bashOk = spawnSync("bash", ["-c", "command -v curl"], { encoding: "utf-8" }).status === 0;

/** Run the turn hook with the test HOME. Async so the in-process server can answer. */
function turnHook(type: "user" | "agent", cwd: string, hookHome = home, session: string | null = "sess-a"): Promise<{ code: number | null; stdout: string }> {
  return new Promise((done) => {
    const child = spawn("bash", [join(hooksDir, "engram-turn-hook.sh")], {
      env: { ...process.env, HOME: hookHome, ENGRAM_TURN_TYPE: type },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (c: string) => { stdout += c; });
    child.on("close", (code) => done({ code, stdout }));
    child.stdin.end(JSON.stringify(type === "user"
      ? { hook_event_name: "UserPromptSubmit", prompt: "go", cwd, session_id: session ?? undefined }
      : { hook_event_name: "Stop", cwd, session_id: session ?? undefined }));
  });
}

const rows = () => existsSync(uptake)
  ? readFileSync(uptake, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const pending = () => /^Prior Block: pending/.test(receptor.formatPriorBlockFate());

/** A saved priorBlock start for gamma, then a default start with a previous session to show. */
function defaultStartWithBlock(): void {
  receptor.setWatch(false);
  receptor.setPriorityProject("gamma");
  receptor.runWatchCommand({ action: "start", priorBlock: true });
  receptor.setWatch(false);
  writeFileSync(join(out, "experience-package.json"), JSON.stringify({
    $schema: "experience-package-v1", ts: Date.now(), persona: null, priorBlock: [["A", "前回の点"]],
  }));
  writeFileSync(join(out, "heatmap.json"), JSON.stringify({ topPaths: [{ path: "/w/hot.ts", count: 3 }] }));
  rmSync(uptake, { force: true });
  receptor.startDefaultWatch();
}

const feed = (n: number, path: string, session?: string) => {
  for (let i = 0; i < n; i++) {
    receptor.ingestEvent(parseHookPayload({
      hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: path }, tool_response: {},
    })!, "gamma", session);
  }
};

after(() => {
  http.stopReceptorHttp();
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("the turn hook delivers a pending Prior Block", { skip: !bashOk && "bash/curl not available" }, () => {
  before(async () => {
    const { primary } = await http.startReceptorHttp();
    assert.equal(primary, true);
    // No git here: name a project by the last path segment.
    tally._resetProjectTally((cwd) => cwd.split(/[\\/]/).pop() ?? "");
  });
  beforeEach(defaultStartWithBlock);

  it("prints it once with the priority project's prompt, and the window counts from there", async () => {
    feed(12, "/w/other.ts"); // before delivery: not counted

    const first = await turnHook("user", "/work/gamma");
    assert.equal(first.code, 0);
    assert.ok(first.stdout.startsWith(http.PRIOR_BLOCK_MARKER), first.stdout);
    assert.ok(first.stdout.includes("前回の点"), first.stdout);
    assert.match(receptor.formatPriorBlockFate(), /^Prior Block: delivered \S+ with a prompt · uptake 0\/10$/);
    assert.equal((await turnHook("user", "/work/gamma")).stdout, "");
    assert.equal(receptor.drainPresentation("gamma", true).filter((r) => r[1] === "prior").length, 0);

    feed(4, "/w/hot.ts", "sess-b");  // another session of the project: not counted
    feed(1, "/w/hot.ts", "sess-a");
    feed(9, "/w/other.ts", "sess-a");
    const [row] = rows();
    assert.deepEqual([row.priorBlock, row.injected, row.verdict, row.seen, row.hits], [true, true, "measured", 10, 1]);
    assert.deepEqual([row.otherSeen, row.session], [4, "sess-a"]);
  });

  it("ends the window undecidable when the hook gives no session", async () => {
    const run = await turnHook("user", "/work/gamma", home, null);
    assert.ok(run.stdout.startsWith(http.PRIOR_BLOCK_MARKER), run.stdout);
    feed(10, "/w/hot.ts", "sess-a");
    const [row] = rows();
    assert.deepEqual([row.injected, row.verdict, row.seen], [true, "undecidable", 0]);
    assert.match(row.reason, /recipient session unknown/);
  });

  it("thins a long arc to fit the hook's limit, keeping the running values", async () => {
    const points = 200;
    const arc = Array.from({ length: points }, (_, i) =>
      ["A", i * 1000, 1000, "exploring", 0.5, 0.01, 0.01, 0.01, 0.01, 0.01, null]);
    receptor.setWatch(false);
    writeFileSync(join(out, "experience-package.json"), JSON.stringify({
      $schema: "experience-package-v1", ts: Date.now(), persona: null, priorBlock: [["---"], ...arc, ["---"]],
    }));
    receptor.startDefaultWatch();

    const { stdout } = await turnHook("user", "/work/gamma");
    assert.ok(stdout.startsWith(http.PRIOR_BLOCK_MARKER), stdout.slice(0, 200));
    assert.ok(stdout.length < 10_000, String(stdout.length));
    const kept = (JSON.parse(stdout.trim().split("\n").at(-1)!) as unknown[][]).filter((e) => e[0] === "A");
    assert.ok(kept.length < points);
    assert.deepEqual([kept[0][1], kept.at(-1)![1]], [0, (points - 1) * 1000]);
    const sum = (i: number) => kept.reduce((n, e) => n + (e[i] as number), 0);
    assert.equal(sum(2), points * 1000); // gaps
    assert.ok(Math.abs(sum(5) - points * 0.01) < 0.05, String(sum(5))); // deltas
  });

  it("prints nothing for another project or on Stop, and keeps the block", async () => {
    assert.equal((await turnHook("user", "/work/delta")).stdout, "");
    assert.equal((await turnHook("agent", "/work/gamma")).stdout, "");
    assert.equal(pending(), true);
  });

  it("prints nothing when no block is held", async () => {
    receptor.setWatch(false);
    receptor.runWatchCommand({ action: "start" });
    const run = await turnHook("user", "/work/gamma");
    assert.deepEqual([run.code, run.stdout], [0, ""]);
  });

  it("keeps the block when the hook does not say it prints the reply (an older hook)", async () => {
    const res = await fetch(`http://127.0.0.1:${http.getReceptorPort()}/turn`, {
      method: "POST",
      body: JSON.stringify({ type: "user", hook: { prompt: "go", cwd: "/work/gamma" } }),
    });
    assert.equal(await res.text(), "ok");
    assert.equal(pending(), true);
  });
});

describe("the turn hook without a receptor to answer", { skip: !bashOk && "bash/curl not available" }, () => {
  for (const [what, handler] of [
    ["answers \"ok\" (an older receptor)", (res: import("node:http").ServerResponse) => { res.end("ok"); }],
    ["never answers", () => {}],
    ["is gone", null],
  ] as const) {
    it(`prints nothing and exits 0 when the port ${what}`, async () => {
      const server = createServer((_req, res) => handler?.(res));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      if (!handler) await new Promise<void>((r) => server.close(() => r()));

      const other = join(home, `other-${port}`);
      mkdirSync(join(other, ".engram"), { recursive: true });
      writeFileSync(join(other, ".engram", "receptor.999003.port"), String(port));
      const run = await turnHook("user", "/work/gamma", other);
      assert.deepEqual([run.code, run.stdout], [0, ""]);

      if (handler) { server.closeAllConnections(); server.close(); }
    });
  }
});
