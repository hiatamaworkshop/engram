// Run: npx tsx --test src/receptor/dispatch/passive.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { onFireSignals, onDispatch } from "./passive.js";
import { ZERO_EMOTION } from "../types.js";
import type { FireSignal, FireSignalKind, AgentState } from "../types.js";
import rules from "./receptor-rules.json" with { type: "json" };
import profile from "../sense/emotion-profile.json" with { type: "json" };

const fired: string[] = [];
onDispatch((methods) => fired.push(...methods.map((m) => m.id)));

// Each signal lands far past every cooldown, so earlier fires never suppress it.
let clock = Date.now();
function fire(kind: string, intensity: number, agentState: string): string[] {
  clock += 10 * 3_600_000;
  fired.length = 0;
  const signal: FireSignal = {
    kind: kind as FireSignalKind,
    intensity,
    ts: clock,
    emotion: { ...ZERO_EMOTION },
    agentState: agentState as AgentState,
    pattern: "exploration",
  };
  onFireSignals([signal]);
  return [...fired];
}

describe("receptor-rules reachability", () => {
  for (const method of rules.methods) {
    it(`${method.id} can fire on its strongest matching signal`, () => {
      const kind = method.trigger.signals[0] === "*" ? "confidence_sustained" : method.trigger.signals[0];
      assert.ok(fire(kind, 1, method.trigger.states[0]).includes(method.id));
    });
  }

  it("action_logger accepts a signal at the minimum threshold", () => {
    assert.ok(fire("fatigue_rising", profile.ambient.minThreshold, "idle").includes("action_logger"));
  });
});
