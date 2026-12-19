// Run: npx tsx --test src/receptor/sense/ambient.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AmbientEstimator } from "./ambient.js";
import { profile } from "./profile.js";
import { ZERO_EMOTION } from "../types.js";
import type { EmotionVector } from "../types.js";

const emotion = (over: Partial<EmotionVector>): EmotionVector => ({ ...ZERO_EMOTION, ...over });
const MIN = 60_000;

/** Feed the same emotion once a minute for `minutes` minutes. */
function sustain(a: AmbientEstimator, e: EmotionVector, minutes: number): void {
  for (let i = 0; i <= minutes; i++) a.update(e, 1_000_000 + i * MIN);
}

describe("seeking baseline", () => {
  it("sustained hunger raises the seeking threshold like sustained curiosity does", () => {
    const hunger = new AmbientEstimator();
    const curiosity = new AmbientEstimator();
    sustain(hunger, emotion({ seeking: -0.6 }), 20);
    sustain(curiosity, emotion({ seeking: 0.6 }), 20);

    assert.ok(hunger.baseline("seeking") > 0.5);
    assert.equal(hunger.baseline("seeking"), curiosity.baseline("seeking"));
    assert.ok(hunger.effectiveThreshold("seeking") > profile.ambient.minThreshold);
    assert.equal(hunger.effectiveThreshold("seeking"), curiosity.effectiveThreshold("seeking"));
  });

  it("the first sample after silence seeds the baseline with the magnitude", () => {
    const a = new AmbientEstimator();
    a.update(emotion({ seeking: -0.4 }), 1_000_000);
    assert.equal(a.baseline("seeking"), 0.4);
  });

  it("a signed prior seeds the seeking baseline with its magnitude", () => {
    const a = new AmbientEstimator();
    a.applyPrior({ seeking: -0.3, frustration: 0.2 }, {});
    assert.equal(a.baseline("seeking"), 0.3);
    assert.equal(a.baseline("frustration"), 0.2);
  });
});

describe("seeded baseline", () => {
  it("is kept through the first event, then tracks the events", () => {
    const a = new AmbientEstimator();
    a.applyPrior({ frustration: 0.4 }, {});
    a.update(emotion({}), 1_000_000);
    assert.equal(a.baseline("frustration"), 0.4);
    a.update(emotion({ frustration: 0.8 }), 1_000_000 + MIN);
    assert.ok(a.baseline("frustration") > 0.4 && a.baseline("frustration") < 0.8);
  });

  it("is replaced after a silence gap, like any baseline", () => {
    const a = new AmbientEstimator();
    a.applyPrior({ frustration: 0.4 }, {});
    a.update(emotion({}), 1_000_000);
    a.update(emotion({ frustration: 0.1 }), 1_000_000 + profile.ambient.silenceGateMs + 1);
    assert.equal(a.baseline("frustration"), 0.1);
  });
});
