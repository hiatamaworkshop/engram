// ============================================================
// MCP server — a client closing stdin stops the watch and exits (C35)
// ============================================================
// Run: npx tsx --test src/exit.test.ts
// Starts the real server with its own home, a free port and no gateway.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "engram-exit-test-"));
const out = join(home, "receptor-output");
mkdirSync(out, { recursive: true });
// persona on, so that the stop path reaches the persona finalize
writeFileSync(join(out, "watch-options.json"), JSON.stringify({ persona: true }));

const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "index.ts")], {
  cwd: join(import.meta.dirname, ".."),
  env: {
    ...process.env, HOME: home, USERPROFILE: home, ENGRAM_DATA_DIR: home,
    RECEPTOR_PORT: "0", GATEWAY_URL: "http://127.0.0.1:1", ENGRAM_FACADE_URL: "",
    ENGRAM_PROJECT_ID: "exit-test", ENGRAM_WATCH: "",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
let log = "";
child.stderr.on("data", (c) => { log += c; });
child.stdout.resume();
const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
const portfiles = () => existsSync(join(home, ".engram")) ? readdirSync(join(home, ".engram")) : [];

async function until(ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out; server log:\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

after(async () => {
  child.kill();
  await exited;
  rmSync(home, { recursive: true, force: true });
});

describe("closing stdin", () => {
  it("stops the watch, removes the portfile and exits 0", { timeout: 30_000 }, async () => {
    await until(() => log.includes("Receptor watch started"), 20_000);
    assert.equal(portfiles().length, 1);
    assert.equal(existsSync(join(out, "commander-counts.json")), false);

    child.stdin.end();
    const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("still running"), 5_000))]);

    assert.equal(code, 0);
    assert.equal(existsSync(join(out, "commander-counts.json")), true); // written only by stop
    assert.match(log, /\[persona\] skip: 0 snapshots/); // the persona finalize ran
    assert.deepEqual(portfiles(), []);
  });
});
