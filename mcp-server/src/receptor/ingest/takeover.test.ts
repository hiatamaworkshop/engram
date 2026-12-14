// ============================================================
// Receptor HTTP — a secondary takes over the port
// ============================================================
// While another instance holds the port this one stays secondary, for as long
// as that takes; once the port is free it binds it.
// Run: npx tsx --test src/receptor/ingest/takeover.test.ts

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

/** A stand-in primary: holds a port and answers the liveness probe. */
async function holdPort(port: number): Promise<Server> {
  const s = createServer((_req, res) => res.end("{}"));
  await new Promise<void>((r) => s.listen(port, "127.0.0.1", r));
  return s;
}

async function release(s: Server): Promise<void> {
  s.closeAllConnections();
  await new Promise<void>((r) => s.close(() => r()));
}

// http.ts reads the port at import time, so pick a free one first.
const probe = await holdPort(0);
const PORT = (probe.address() as { port: number }).port;
await release(probe);

const CHECK_MS = 50;
const home = mkdtempSync(join(tmpdir(), "engram-takeover-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
process.env.RECEPTOR_PORT = String(PORT);
process.env.ENGRAM_PROMOTE_CHECK_MS = String(CHECK_MS);

const http = await import("./http.js");
const portfile = join(home, ".engram", `receptor.${process.pid}.port`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(25);
  }
  return cond();
}

after(() => {
  http.stopReceptorHttp();
  rmSync(home, { recursive: true, force: true });
});

describe("secondary takeover", () => {
  it("stops trying once the receptor is stopped", async () => {
    const holder = await holdPort(PORT);
    let promoted = 0;
    const { primary } = await http.startReceptorHttp(() => { promoted++; });
    assert.equal(primary, false);

    http.stopReceptorHttp();
    await release(holder);
    await sleep(CHECK_MS * 6);
    assert.equal(promoted, 0);
    assert.equal(http.isReceptorPrimary(), false);
  });

  it("does not keep an otherwise idle process running", async () => {
    const holder = await holdPort(PORT);
    const code = `const h = await import(${JSON.stringify(new URL("./http.ts", import.meta.url).href)});`
      + `const r = await h.startReceptorHttp(); process.exitCode = r.primary ? 1 : 0;`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { stdio: "ignore" });
    const exit = await new Promise<number | string | null>((done) => {
      // Generous: tsx compiles the receptor in the child while other tests run
      const timer = setTimeout(() => { child.kill(); done("still running"); }, 60_000);
      child.on("close", (c) => { clearTimeout(timer); done(c); });
    });
    await release(holder);
    assert.equal(exit, 0);
  });

  it("stays secondary while the port is held, then takes over", async () => {
    const holder = await holdPort(PORT);
    let promoted = 0;
    const { primary } = await http.startReceptorHttp(() => { promoted++; });
    assert.equal(primary, false);

    // Many checks against a live primary must not end the watch
    await sleep(CHECK_MS * 10);
    assert.equal(http.isReceptorPrimary(), false);
    assert.equal(existsSync(portfile), false);

    await release(holder);
    assert.equal(await waitFor(() => http.isReceptorPrimary(), 2000), true);
    assert.equal(readFileSync(portfile, "utf-8"), String(PORT));
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/debug`)).status, 200);

    await sleep(CHECK_MS * 4);
    assert.equal(promoted, 1);
  });
});
