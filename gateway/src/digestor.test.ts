// ============================================================
// Digestor — per-node verdicts (promotion / death / demotion)
// ============================================================
// Run: npx tsx --test src/digestor.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { judgeRecent, judgeFixed, computeDensity, DEFAULT_DIGESTOR_CONFIG, type DigestorConfig } from "./digestor.js";
import type { UpperLayerPointPayload } from "./upper-layer/types.js";

// promotion: weight >= 2 && hits >= 3; one batch = 600s; death under weight 1.
const cfg: DigestorConfig = { ...DEFAULT_DIGESTOR_CONFIG };

function node(over: Partial<UpperLayerPointPayload>): UpperLayerPointPayload {
  return {
    summary: "s", tags: [], content: "", projectId: "p", source: "test", trigger: "test",
    sessionId: "x", status: "recent", hitCount: 0, weight: 0, ingestedAt: 0, ...over,
  };
}

describe("judgeRecent", () => {
  it("promotes when both weight and hit count reach their thresholds", () => {
    assert.deepEqual(judgeRecent(node({ weight: 2, hitCount: 3 }), cfg, 0.1), { kind: "promote" });
  });

  it("does not promote on weight alone or hits alone", () => {
    assert.equal(judgeRecent(node({ weight: 5, hitCount: 2, ttl: 10_000 }), cfg, 0.1).kind, "update");
    assert.equal(judgeRecent(node({ weight: 1.9, hitCount: 9, ttl: 10_000 }), cfg, 0.1).kind, "update");
  });

  it("decays weight and counts the TTL down by one batch interval", () => {
    assert.deepEqual(judgeRecent(node({ weight: 1, ttl: 10_000 }), cfg, 0.25), { kind: "update", ttl: 9_400, weight: 0.75 });
  });

  it("starts a node without a TTL from the configured TTL", () => {
    assert.deepEqual(judgeRecent(node({ weight: 1 }), cfg, 0.1), { kind: "update", ttl: 21_000, weight: 0.9 });
  });

  it("dies when the TTL runs out and the decayed weight is under half the promotion threshold", () => {
    assert.deepEqual(judgeRecent(node({ weight: 0.5, ttl: 600 }), cfg, 0.1), { kind: "expire" });
  });

  it("survives an expired TTL while its weight stays at half the threshold or above", () => {
    assert.deepEqual(judgeRecent(node({ weight: 1.1, ttl: 600 }), cfg, 0.1), { kind: "update", ttl: 0, weight: 1 });
  });

  it("does not die while TTL remains, however low the weight", () => {
    assert.equal(judgeRecent(node({ weight: 0, ttl: 601 }), cfg, 0.1).kind, "update");
  });
});

describe("judgeFixed", () => {
  it("decays weight by the half-life over one batch interval", () => {
    const halfLife: DigestorConfig = { ...cfg, intervalMs: 86_400_000, fixedHalfLifeDays: 1 };
    assert.deepEqual(judgeFixed(node({ status: "fixed", weight: 4 }), halfLife), { kind: "update", weight: 2 });
  });

  it("demotes when the decayed weight falls under the demotion threshold", () => {
    assert.deepEqual(judgeFixed(node({ status: "fixed", weight: 0.99 }), cfg), { kind: "demote" });
  });

  it("keeps a fixed node at the threshold or above", () => {
    const v = judgeFixed(node({ status: "fixed", weight: 1.01 }), cfg);
    assert.deepEqual(v, { kind: "update", weight: 1.01 });
  });
});

describe("gateway.config.json", () => {
  // The file overrode the promotion thresholds back to 3 / 5 after 2a9850d
  // lowered the defaults to 2 / 3, so the lower values never ran (C6).
  it("does not override the promotion thresholds away from the defaults", () => {
    const file = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "gateway.config.json"), "utf-8"));
    const d = (file.digestor ?? {}) as Partial<DigestorConfig>;
    assert.equal(d.promotionThreshold ?? cfg.promotionThreshold, cfg.promotionThreshold);
    assert.equal(d.promotionHitCount ?? cfg.promotionHitCount, cfg.promotionHitCount);
  });
});

describe("computeDensity", () => {
  const at = (hours: number) => ({ payload: node({ ingestedAt: hours * 3_600_000 }) });

  it("slows decay for scarce knowledge", () => {
    assert.equal(computeDensity([at(0), at(10)]).decayMultiplier, 0.6); // 0.2 n/h
  });

  it("speeds decay for a flood and caps the multiplier at 3", () => {
    const flood = Array.from({ length: 100 }, () => at(0)); // 100 n/h over the 1h floor
    assert.equal(computeDensity(flood).decayMultiplier, 3);
  });
});
