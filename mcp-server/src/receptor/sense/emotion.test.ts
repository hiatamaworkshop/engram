// Run: npx tsx --test src/receptor/sense/emotion.test.ts

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { generateSignals, resetHoldState } from "./emotion.js";
import { onFireSignals, onDispatch } from "../dispatch/passive.js";
import { ZERO_EMOTION } from "../types.js";
import type { EmotionVector, FireSignal } from "../types.js";

const emotion = (over: Partial<EmotionVector>): EmotionVector => ({ ...ZERO_EMOTION, ...over });

describe("seeking signal strength", () => {
  beforeEach(() => resetHoldState());

  it("hunger-side seeking fires with a positive intensity and keeps its sign in emotion", () => {
    const [s] = generateSignals(emotion({ seeking: -0.9 }), undefined, { agentState: "exploring", pattern: "exploration" });
    assert.equal(s.kind, "seeking_spike");
    assert.equal(s.intensity, 0.9);
    assert.equal(s.emotion.seeking, -0.9);
  });

  it("curiosity-side seeking is unchanged", () => {
    const [s] = generateSignals(emotion({ seeking: 0.9 }), undefined, { agentState: "exploring", pattern: "exploration" });
    assert.equal(s.intensity, 0.9);
  });

  it("a hunger-side seeking spike reaches the methods it triggers", () => {
    const fired: string[] = [];
    onDispatch((methods) => fired.push(...methods.map((m) => m.id)));
    onFireSignals(generateSignals(emotion({ seeking: -0.9 }), undefined, { agentState: "exploring", pattern: "exploration" }));
    assert.ok(fired.includes("path_suggest"), `fired: ${fired.join(", ")}`);
  });

  it("frustration with hunger-side seeking is the stuck compound", () => {
    const kinds = generateSignals(emotion({ frustration: 0.9, seeking: -0.9 }), undefined, { agentState: "stuck", pattern: "trial_error" })
      .map((s) => s.kind);
    assert.deepEqual(kinds, ["compound_frustration_seeking"]);
  });

  it("frustration with curiosity-side seeking is not the stuck compound", () => {
    const kinds = generateSignals(emotion({ frustration: 0.9, seeking: 0.9 }), undefined, { agentState: "exploring", pattern: "exploration" })
      .map((s) => s.kind);
    assert.deepEqual(kinds, ["frustration_spike", "seeking_spike"]);
  });

  it("a hunger-side fire suppresses the same method right after it", () => {
    const fired: string[] = [];
    onDispatch((methods) => fired.push(...methods.map((m) => m.id)));
    const spike = () => onFireSignals(generateSignals(emotion({ seeking: -1 }), undefined, { agentState: "exploring", pattern: "exploration" }));
    spike();
    const afterFirst = fired.filter((id) => id === "path_suggest").length;
    spike();
    assert.equal(fired.filter((id) => id === "path_suggest").length, afterFirst);
  });
});

describe("flow gate (C31)", () => {
  beforeEach(() => resetHoldState());
  const busy = emotion({ flow: 0.9, frustration: 0.9 });

  it("holds back the other signals while flowing, and reports them", () => {
    const heldBack: FireSignal[] = [];
    const kinds = generateSignals(busy, undefined, { agentState: "deep_work", pattern: "implementation" }, undefined, heldBack)
      .map((s) => s.kind);
    assert.deepEqual(kinds, ["flow_active"]);
    assert.deepEqual(heldBack.map((s) => s.kind), ["frustration_spike"]);
  });

  it("stays open while stuck: a run of failures is not flow", () => {
    for (const ctx of [{ agentState: "stuck", pattern: "implementation" }, { agentState: "deep_work", pattern: "trial_error" }] as const) {
      resetHoldState();
      const kinds = generateSignals(busy, undefined, ctx).map((s) => s.kind);
      assert.deepEqual(kinds, ["frustration_spike"], JSON.stringify(ctx));
    }
  });
});
