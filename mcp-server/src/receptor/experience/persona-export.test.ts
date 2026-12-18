// ============================================================
// Persona export keeps the persona for the next session (roadmap C25)
// ============================================================
// Run: npx tsx --test src/receptor/experience/persona-export.test.ts

import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The output directory is fixed when the modules load, so set it first.
const home = mkdtempSync(join(tmpdir(), "engram-persona-export-test-"));
process.env.ENGRAM_DATA_DIR = home;

const shaper = await import("./sphere-shaper.js");
const prior = await import("./persona-prior.js");
const { ZERO_EMOTION } = await import("../types.js");
type Persona = import("./persona-snapshot.js").Persona;

function persona(ts: number): Persona {
  return {
    $schema: "receptor-persona-v2",
    ts,
    origin: { model: "test-model", profileHash: "test-hash", cumulativeSessions: 1 },
    emotionProfile: { meanEmotion: { ...ZERO_EMOTION, confidence: 0.4 }, dominantAxis: "confidence" },
    fieldAdjustment: { ...ZERO_EMOTION },
    learnedDelta: {},
    patternDistribution: {} as Persona["patternDistribution"],
    stateDistribution: {} as Persona["stateDistribution"],
    workContext: {},
    sessionMeta: {
      elapsedMs: 60_000, snapshotCount: 3, confidenceAvg: 0.4,
      emotionVariance: { ...ZERO_EMOTION }, entropyAvg: 0.5,
    },
  };
}

const realFetch = globalThis.fetch;
let pushes = 0;

describe("exportPersona", () => {
  before(() => {
    shaper.setProjectMeta(shaper.buildProjectMeta({ facadeUrl: "http://facade.test" }, undefined));
  });
  beforeEach(() => { pushes = 0; });
  after(() => {
    globalThis.fetch = realFetch;
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps the persona locally when the Facade accepts the push", async () => {
    globalThis.fetch = (async () => {
      pushes++;
      return new Response(JSON.stringify({ accepted: 1 }), { status: 200 });
    }) as typeof fetch;

    await shaper.exportPersona(persona(1000));

    assert.equal(pushes, 1);
    const read = prior.readPriorPersona();
    assert.equal(read.source, "sphere-ready.jsonl");
    assert.equal(read.persona?.ts, 1000);
  });

  it("keeps the persona locally when the push fails", async () => {
    globalThis.fetch = (async () => {
      pushes++;
      throw new Error("unreachable");
    }) as typeof fetch;

    await shaper.exportPersona(persona(2000));

    assert.equal(pushes, 1);
    const read = prior.readPriorPersona();
    assert.equal(read.source, "sphere-ready.jsonl");
    assert.equal(read.persona?.ts, 2000);
  });
});
