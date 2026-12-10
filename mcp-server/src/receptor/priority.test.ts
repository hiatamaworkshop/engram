// ============================================================
// Receptor — priority project and presentation to instances (roadmap C3)
// ============================================================
// Run: npx tsx --test src/receptor/priority.test.ts

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const home = mkdtempSync(join(tmpdir(), "engram-priority-test-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ENGRAM_DATA_DIR = home;
process.env.RECEPTOR_PORT = "0"; // any free port: never collide with a live receptor

const receptor = await import("./index.js");
const http = await import("./ingest/http.js");
const passive = await import("./dispatch/passive.js");
const { ZERO_EMOTION } = await import("./types.js");

/** Queue one notify recommendation, as the presenting scope would. */
function queueNotify(): void {
  passive.onFireSignals([{
    kind: "frustration_spike", intensity: 1, ts: Date.now(),
    emotion: { ...ZERO_EMOTION, frustration: 1 },
    agentState: "stuck", pattern: "trial_error",
  }], { state: passive.createPassiveState(), present: true });
}

function call(port: number, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
      let text = "";
      res.setEncoding("utf-8");
      res.on("data", (c: string) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

after(() => {
  http.stopReceptorHttp();
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

describe("drainPresentation", () => {
  before(() => {
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
    passive.drainRecommendations();
  });

  it("gives nothing to an instance of another project, and keeps it queued", () => {
    queueNotify();
    assert.deepEqual(receptor.drainPresentation("beta", true), []);
    assert.deepEqual(receptor.drainPresentation(undefined, true), []);
    const rows = receptor.drainPresentation("alpha", true);
    assert.ok(rows.some(r => r[0] === "receptor"), JSON.stringify(rows));
  });

  it("the first instance of the priority project consumes it", () => {
    queueNotify();
    assert.ok(receptor.drainPresentation("owner/alpha.git", true).length > 0);
    assert.deepEqual(receptor.drainPresentation("alpha", true), []);
  });
});

describe("switchPriority", () => {
  before(() => {
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("moves presentation to the new project and drops what was queued for the old one", () => {
    queueNotify();
    assert.equal(receptor.switchPriority("beta"), "Priority: alpha → beta");
    assert.equal(receptor.getPriorityProject(), "beta");
    assert.deepEqual(receptor.drainPresentation("beta", true), []);
    assert.deepEqual(receptor.drainPresentation("alpha", true), []);
    queueNotify();
    assert.ok(receptor.drainPresentation("beta", true).length > 0);
  });

  it("presents the new priority's own events", () => {
    for (let i = 0; i < 10; i++) {
      receptor.ingestEvent({ tool_name: "Read", tool_input: { file_path: `/w/beta/f${i % 3}.ts` } }, "beta");
    }
    assert.match(receptor.formatState(), /Priority: beta/);
    assert.match(receptor.formatState(), /\* beta /);
  });

  it("says so when unchanged", () => {
    assert.equal(receptor.switchPriority("beta"), "Priority: beta (unchanged)");
  });
});

describe("primary HTTP for secondaries", () => {
  let port = 0;

  before(async () => {
    const { primary } = await http.startReceptorHttp();
    assert.equal(primary, true);
    port = http.getReceptorPort()!;
    receptor.setPriorityProject("alpha");
    receptor.setWatch(false);
    receptor.setWatch(true);
  });

  it("POST /watch runs engram_watch, including a priority switch", async () => {
    const res = await call(port, "POST", "/watch", JSON.stringify({ priority: "gamma" }));
    assert.equal(res.status, 200);
    assert.match(res.text, /Priority: alpha → gamma/);
    assert.match(res.text, /Receptor: ON/);
    assert.equal(receptor.getPriorityProject(), "gamma");
  });

  it("GET /presentation hands the priority project's rows to the first caller", async () => {
    queueNotify();
    const other = await call(port, "GET", "/presentation?projectId=alpha&carrier=1");
    assert.deepEqual(JSON.parse(other.text), { rows: [] });
    const mine = await call(port, "GET", "/presentation?projectId=gamma&carrier=1");
    assert.ok((JSON.parse(mine.text).rows as unknown[]).length > 0);
    const again = await call(port, "GET", "/presentation?projectId=gamma&carrier=1");
    assert.deepEqual(JSON.parse(again.text), { rows: [] });
  });

  it("POST /watch rejects a body that is not JSON", async () => {
    const res = await call(port, "POST", "/watch", "not json");
    assert.equal(res.status, 400);
  });
});
