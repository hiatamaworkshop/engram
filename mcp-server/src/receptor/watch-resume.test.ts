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

describe("Prior Block on the default start", () => {
  const pkgPath = join(home, "receptor-output", "experience-package.json");
  const uptake = join(home, "receptor-output", "prior-uptake.jsonl");
  const lastUptake = () => JSON.parse(readFileSync(uptake, "utf-8").trim().split("\n").pop()!);
  const writePackage = () => writeFileSync(pkgPath, JSON.stringify({
    $schema: "experience-package-v1", ts: Date.now(), persona: null, priorBlock: [["A", 1]],
  }));

  it("is not shown or recorded as injected, since its reply only goes to a log", () => {
    receptor.runWatchCommand({ action: "start", priorBlock: true });
    receptor.setWatch(false);
    writePackage();
    receptor.setPriorityProject("gamma");
    const msg = receptor.startDefaultWatch();
    assert.equal(receptor.getWatchOptions().priorBlock, true);
    assert.doesNotMatch(msg, /\["A",1\]/);
    assert.deepEqual([lastUptake().priorBlock, lastUptake().injected], [true, false]);
  });

  it("is shown and recorded as injected on an explicit start", () => {
    writePackage();
    const msg = receptor.runWatchCommand({ action: "start", priorBlock: true });
    assert.match(msg, /\["A",1\]/);
    assert.deepEqual([lastUptake().priorBlock, lastUptake().injected], [true, true]);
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
