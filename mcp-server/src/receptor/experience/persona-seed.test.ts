// ============================================================
// Receptor — persona seeds the ambient baseline (roadmap C23)
// ============================================================
// Run: npx tsx --test src/receptor/experience/persona-seed.test.ts

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmotionVector, FireSignal } from "../types.js";
import type { Persona } from "./persona-snapshot.js";

// Isolate the data dir before the receptor reads it at import time, and keep
// the network out of it.
const home = mkdtempSync(join(tmpdir(), "engram-persona-seed-test-"));
process.env.ENGRAM_DATA_DIR = home;
globalThis.fetch = async () => { throw new Error("offline"); };

const receptor = await import("../index.js");
const { captureSnapshot, getProfileHash } = await import("./persona-snapshot.js");
const { applyPriorPersona } = await import("./persona-prior.js");
const { AmbientEstimator } = await import("../sense/ambient.js");
const { RECEPTOR_OUTPUT_DIR } = await import("../data-dir.js");
const { ZERO_EMOTION } = await import("../types.js");

after(() => {
  receptor.setWatch(false);
  rmSync(home, { recursive: true, force: true });
});

const PROJECT = "seed";
const emotion: EmotionVector = { ...ZERO_EMOTION, frustration: 0.4, confidence: 0.8, flow: 0.5 };

function failingRun(): void {
  receptor.ingestEvent({ tool_name: "Bash", tool_input: { command: "npm test" }, exit_code: 1 }, PROJECT);
}

/** Two positive moments, which is what a persona needs to be built. */
function capturePositiveSnapshots(): void {
  const signals = [{ kind: "confidence_sustained" }] as unknown as FireSignal[];
  for (let i = 0; i < 2; i++) {
    captureSnapshot(signals, { ...emotion, confidence: 0.9 }, "exploring", "exploring" as never, new AmbientEstimator(), 0.5);
  }
}

describe("persona emaSeed", () => {
  it("is the priority scope's baseline at stop, and survives the next session's first event", () => {
    receptor.switchPriority(PROJECT);
    receptor.setWatch(true, { persona: true });
    for (let i = 0; i < 6; i++) failingRun();
    capturePositiveSnapshots();
    const atStop = receptor.getScopeState(PROJECT)!.baseline!;
    assert.ok(atStop.frustration > 0, "the session must leave a baseline to carry over");
    receptor.setWatch(false);

    const lines = readFileSync(join(RECEPTOR_OUTPUT_DIR, "sphere-ready.jsonl"), "utf-8").trim().split("\n");
    const persona = JSON.parse(lines[lines.length - 1]).persona as Persona;
    const round3 = (v: number) => Math.round(v * 1000) / 1000;
    for (const [axis, value] of Object.entries(atStop)) {
      assert.equal(persona.emotionProfile.emaSeed![axis as keyof typeof atStop], round3(value), axis);
    }

    receptor.setWatch(true, { persona: true });
    receptor.ingestEvent({ tool_name: "Read", tool_input: { file_path: "/w/seed/a.ts" } }, PROJECT);
    assert.deepEqual(receptor.getScopeState(PROJECT)!.baseline, persona.emotionProfile.emaSeed);
  });

  it("is not replaced by meanEmotion when a persona has none", () => {
    const ambient = new AmbientEstimator();
    const old = {
      $schema: "receptor-persona-v2",
      ts: Date.now(),
      origin: { model: "unknown", profileHash: getProfileHash(), cumulativeSessions: 1 },
      emotionProfile: { meanEmotion: { ...emotion }, dominantAxis: "confidence" },
      fieldAdjustment: { frustration: 0.03, seeking: 0, confidence: 0, fatigue: 0, flow: 0 },
      stateDistribution: {},
      sessionMeta: { snapshotCount: 2 },
    } as unknown as Persona;

    assert.equal(applyPriorPersona({ persona: old, source: "test" }, ambient).applied, true);
    assert.equal(ambient.baseline("frustration"), 0);
    assert.equal(ambient.baseline("confidence"), 0);
    assert.equal(ambient.fieldAdjustment.frustration, 0.03);
    assert.equal(ambient.isSilenced, true);
  });
});
