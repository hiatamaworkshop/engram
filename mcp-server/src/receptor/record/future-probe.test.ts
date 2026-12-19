// ============================================================
// Future probe — selection under strong triggers (C21)
// ============================================================
// Run: npx tsx --test src/receptor/record/future-probe.test.ts
//
// executeSearch is driven with a stubbed fetch that answers like Qdrant:
// it returns the candidates whose score is at least the requested
// score_threshold. No Qdrant, no gateway, no facade.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { EmotionVector, ProjectMeta } from "../types.js";
import { executeSearch, type ProbeQuery } from "./future-probe.js";
import { setProjectMeta } from "../experience/sphere-shaper.js";

interface Candidate {
  id: string;
  score: number;
  payload: Record<string, unknown>;
}

const realFetch = globalThis.fetch;
let engramCandidates: Candidate[] = [];
let requestedThresholds: number[] = [];

function stubQdrant(): void {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const pool = u.includes("/collections/engram/") ? engramCandidates : [];
    requestedThresholds.push(body.score_threshold);
    const result = pool
      .filter(c => c.score >= body.score_threshold)
      .map(c => ({ ...c, vector: undefined }));
    return new Response(JSON.stringify({ result }), { status: 200 });
  }) as typeof fetch;
}

const calm: EmotionVector = { frustration: 0, seeking: 0, confidence: 0, fatigue: 0, flow: 0 };
const frustrated: EmotionVector = { frustration: 0.8, seeking: 0, confidence: 0, fatigue: 0, flow: 0 };

function query(emotion: EmotionVector, triggerStrength: number): ProbeQuery {
  return {
    vector: [1, 0, 0],
    delta: [0, 0, 0],
    emotion,
    agentState: "stuck",
    triggerStrength,
    alpha: 0.5,
    windowSize: 3,
  };
}

const node = (id: string, score: number, tags: string[] = []): Candidate =>
  ({ id, score, payload: { summary: id, tags } });

beforeEach(() => {
  engramCandidates = [];
  requestedThresholds = [];
  stubQdrant();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("future probe threshold", () => {
  it("asks for a higher threshold when the trigger is stronger", async () => {
    await executeSearch(query(calm, 0));
    const weak = requestedThresholds[0];
    requestedThresholds = [];
    await executeSearch(query(calm, 1));
    const strong = requestedThresholds[0];
    assert.ok(strong > weak, `strong=${strong} should exceed weak=${weak}`);
  });

  it("does not admit under a strong trigger a candidate it rejects under a weak one", async () => {
    engramCandidates = [node("far", 0.44)];
    const weak = await executeSearch(query(calm, 0));
    const strong = await executeSearch(query(calm, 1));
    assert.ok(strong.length <= weak.length);
    assert.equal(strong.length, 0);
  });
});

describe("future probe post-filter", () => {
  it("does not let tags lift a weak match over a clearly closer one", async () => {
    // gotcha + error-resolved under frustration, stuck history, resolved outcome:
    // the strongest tag boost the heuristics give.
    engramCandidates = [
      { id: "weak-tagged", score: 0.56, payload: { summary: "weak-tagged", tags: ["gotcha"], state: "stuck", outcome: "resolved" } },
      node("close", 0.8),
    ];
    const results = await executeSearch(query(frustrated, 1));
    assert.equal(results[0].id, "close");
  });

  it("caps the tag lift at MAX_SCORE_ADJUST", async () => {
    // Unbounded, this weight (1.5 × 1.3 × 1.3) would add 0.15 and put 0.56 above 0.68.
    engramCandidates = [
      { id: "weak-tagged", score: 0.56, payload: { summary: "weak-tagged", tags: ["gotcha"], state: "stuck", outcome: "resolved" } },
      node("closer", 0.68),
    ];
    const results = await executeSearch(query(frustrated, 1));
    assert.equal(results[0].id, "closer");
  });

  it("still lets the heuristics break a near-tie", async () => {
    engramCandidates = [
      { id: "tagged", score: 0.6, payload: { summary: "tagged", tags: ["gotcha"], state: "stuck" } },
      node("plain", 0.62),
    ];
    const results = await executeSearch(query({ ...calm, frustration: 0.6 }, 0.5));
    assert.equal(results[0].id, "tagged");
  });
});

describe("future probe facade results", () => {
  afterEach(() => setProjectMeta(null as unknown as ProjectMeta));

  it("drops facade results below the same threshold as the local ones", async () => {
    setProjectMeta({ techStack: [], domain: [], facadeUrl: "http://facade.test" });
    globalThis.fetch = (async (url: string | URL) => {
      if (!String(url).startsWith("http://facade.test/")) return new Response(JSON.stringify({ result: [] }));
      const results = [
        { id: "remote-far", score: 0.5, summary: "far", sphereId: "s" },
        { id: "remote-close", score: 0.7, summary: "close", sphereId: "s" },
      ];
      return new Response(JSON.stringify({ results }));
    }) as typeof fetch;

    const ids = (await executeSearch(query(calm, 1))).map(r => r.id); // threshold 0.55
    assert.deepEqual(ids, ["remote-close"]);
  });
});

describe("future probe result count", () => {
  const many = () => [node("a", 0.9), node("b", 0.85), node("c", 0.8), node("d", 0.75)];

  it("returns a single result when frustration is high", async () => {
    engramCandidates = many();
    const results = await executeSearch(query(frustrated, 0.5));
    assert.equal(results.length, 1);
    assert.equal(results[0].id, "a");
  });

  it("returns several results when frustration is low", async () => {
    engramCandidates = many();
    const results = await executeSearch(query(calm, 0.5));
    assert.equal(results.length, 4);
  });
});
