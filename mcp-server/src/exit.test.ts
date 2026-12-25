// ============================================================
// MCP server — every way of ending it stops the watch and exits (C35, C38)
// ============================================================
// Run: npx tsx --test src/exit.test.ts
// Starts the real server with its own home, a free port and no gateway.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Windows cannot deliver a signal to a child without killing it, so the test
// asks the child over IPC to raise it on itself.
const RAISE = 'data:text/javascript,process.on("message",(s)=>process.emit(s,s));process.channel.unref()';

function startServer() {
  const home = mkdtempSync(join(tmpdir(), "engram-exit-test-"));
  const out = join(home, "receptor-output");
  mkdirSync(out, { recursive: true });
  // persona on, so that the stop path reaches the persona finalize
  writeFileSync(join(out, "watch-options.json"), JSON.stringify({ persona: true }));

  const child: ChildProcess = spawn(
    process.execPath, ["--import", "tsx", "--import", RAISE, join(import.meta.dirname, "index.ts")],
    {
      cwd: join(import.meta.dirname, ".."),
      env: {
        ...process.env, HOME: home, USERPROFILE: home, ENGRAM_DATA_DIR: home,
        RECEPTOR_PORT: "0", GATEWAY_URL: "http://127.0.0.1:1", ENGRAM_FACADE_URL: "",
        ENGRAM_PROJECT_ID: "exit-test", ENGRAM_WATCH: "",
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    },
  );
  let log = "";
  child.stderr!.on("data", (c) => { log += c; });
  child.stdout!.resume();
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const portfiles = () => existsSync(join(home, ".engram")) ? readdirSync(join(home, ".engram")) : [];

  after(async () => {
    child.kill("SIGKILL");
    await exited;
    rmSync(home, { recursive: true, force: true });
  });

  async function started(): Promise<void> {
    const end = Date.now() + 20_000;
    while (!log.includes("Receptor watch started")) {
      if (Date.now() > end) throw new Error(`timed out; server log:\n${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(portfiles().length, 1);
    assert.equal(existsSync(join(out, "commander-counts.json")), false);
  }

  async function assertStoppedAndExited(): Promise<void> {
    const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("still running"), 5_000))]);
    assert.equal(code, 0);
    assert.equal(existsSync(join(out, "commander-counts.json")), true); // written only by stop
    assert.match(log, /\[persona\] skip: 0 snapshots/); // the persona finalize ran
    assert.deepEqual(portfiles(), []);
  }

  return { child, started, assertStoppedAndExited };
}

describe("closing stdin", () => {
  const server = startServer();
  it("stops the watch, removes the portfile and exits 0", { timeout: 30_000 }, async () => {
    await server.started();
    server.child.stdin!.end();
    await server.assertStoppedAndExited();
  });
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  describe(signal, () => {
    const server = startServer();
    it("does the same with stdin still open", { timeout: 30_000 }, async () => {
      await server.started();
      server.child.send(signal);
      await server.assertStoppedAndExited();
    });
  });
}
