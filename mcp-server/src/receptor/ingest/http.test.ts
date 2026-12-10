// ============================================================
// Receptor HTTP — portfile lifecycle (roadmap C4)
// ============================================================
// The hooks remove a portfile only when the connection is refused, and the
// primary rewrites its own portfile when it goes missing.
// Run: npx tsx --test src/receptor/ingest/http.test.ts

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, unlinkSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";

// Isolate HOME and the data dir before http.ts reads them at import time.
const home = mkdtempSync(join(tmpdir(), "engram-http-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
process.env.RECEPTOR_PORT = "0"; // any free port: never collide with a live receptor
process.env.ENGRAM_DISCOVERY_CHECK_MS = "100";

const discoveryDir = join(home, ".engram");
const hooksDir = resolve(import.meta.dirname, "..", "..", "..", "..", "hooks");

const http = await import("./http.js");
const receptor = await import("../index.js");
const tally = await import("./project-tally.js");

const bashOk = spawnSync("bash", ["-c", "command -v curl"], { encoding: "utf-8" }).status === 0;

/** Run a hook script with the test HOME. Async so in-process servers can answer. */
function runHook(script: string, input: string, env: Record<string, string> = {}): Promise<number | null> {
  return new Promise((done) => {
    const child = spawn("bash", [join(hooksDir, script)], {
      env: { ...process.env, HOME: home, ...env },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("close", done);
    child.stdin.end(input);
  });
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

/** A port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const readPayload = JSON.stringify({
  hook_event_name: "PostToolUse",
  tool_name: "Read",
  tool_input: { file_path: "/repo/src/a.ts" },
  tool_response: { type: "text", file: { filePath: "/repo/src/a.ts", content: "x" } },
});

after(() => {
  http.stopReceptorHttp();
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("primary rewrites its own portfile", () => {
  let portfile = "";

  before(async () => {
    const { primary } = await http.startReceptorHttp();
    assert.equal(primary, true);
    portfile = join(discoveryDir, `receptor.${process.pid}.port`);
  });

  it("writes the portfile on bind", () => {
    assert.equal(readFileSync(portfile, "utf-8"), String(http.getReceptorPort()));
  });

  it("rewrites it within the check interval after it is removed", async () => {
    unlinkSync(portfile);
    assert.equal(await waitFor(() => existsSync(portfile), 2000), true);
    assert.equal(readFileSync(portfile, "utf-8"), String(http.getReceptorPort()));
  });

  it("hook events reach the receptor through the rewritten portfile", { skip: !bashOk && "bash/curl not available" }, async () => {
    receptor.setWatch(true);
    unlinkSync(portfile);
    assert.equal(await waitFor(() => existsSync(portfile), 2000), true);

    const before = receptor.getState().eventCount;
    await runHook("engram-receptor-hook.sh", readPayload);
    assert.equal(await waitFor(() => receptor.getState().eventCount > before, 2000), true);
    assert.equal(existsSync(portfile), true);
  });
});

describe("hooks carry cwd to the per-project count (C1)", { skip: !bashOk && "bash/curl not available" }, () => {
  before(async () => {
    const { primary } = await http.startReceptorHttp();
    assert.equal(primary, true);
    // No git here: name a project by the last path segment.
    tally._resetProjectTally((cwd) => cwd.split(/[\\/]/).pop() ?? "");
  });

  const total = () => tally.projectTally().reduce((n, r) => n + r.events, 0);
  const eventsOf = (id: string) => tally.projectTally().find((r) => r.projectId === id)?.events ?? 0;

  it("counts tool events, user turns and agent turns under the cwd's project", async () => {
    const withCwd = (cwd: string, extra: object) => JSON.stringify({ ...JSON.parse(readPayload), cwd, ...extra });
    await runHook("engram-receptor-hook.sh", withCwd("/work/alpha", {}));
    await runHook("engram-turn-hook.sh", JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "go", cwd: "/work/alpha" }), { ENGRAM_TURN_TYPE: "user" });
    await runHook("engram-turn-hook.sh", JSON.stringify({ hook_event_name: "Stop", cwd: "/work/beta" }), { ENGRAM_TURN_TYPE: "agent" });
    assert.equal(await waitFor(() => total() >= 3, 2000), true);
    assert.equal(eventsOf("alpha"), 2);
    assert.equal(eventsOf("beta"), 1);
  });

  it("counts an event without cwd as unknown", async () => {
    await runHook("engram-turn-hook.sh", "", { ENGRAM_TURN_TYPE: "agent" });
    assert.equal(await waitFor(() => eventsOf(tally.UNKNOWN_PROJECT) === 1, 2000), true);
  });
});

describe("hooks remove a portfile only on connection refused", { skip: !bashOk && "bash/curl not available" }, () => {
  let hanging: Server;
  let hangingPort = 0;

  before(async () => {
    mkdirSync(discoveryDir, { recursive: true });
    // Accepts the connection and never answers: curl hits --max-time 1.
    hanging = createServer(() => { /* never respond */ });
    await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
    hangingPort = (hanging.address() as { port: number }).port;
  });

  after(() => {
    hanging.closeAllConnections();
    hanging.close();
  });

  for (const [script, env] of [
    ["engram-receptor-hook.sh", {}],
    ["engram-turn-hook.sh", { ENGRAM_TURN_TYPE: "agent" }],
  ] as const) {
    it(`${script}: refused → removed`, async () => {
      const f = join(discoveryDir, "receptor.999001.port");
      writeFileSync(f, String(await closedPort()));
      await runHook(script, readPayload, env);
      assert.equal(existsSync(f), false);
    });

    it(`${script}: timeout → kept`, async () => {
      const f = join(discoveryDir, "receptor.999002.port");
      writeFileSync(f, String(hangingPort));
      await runHook(script, readPayload, env);
      assert.equal(existsSync(f), true);
      unlinkSync(f);
    });
  }
});
