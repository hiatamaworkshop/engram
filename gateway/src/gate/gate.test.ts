// ============================================================
// Gate — push validation (English summary, DCP native)
// ============================================================
// Run: npx tsx --test src/gate/gate.test.ts

import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { validateIngest } from "./gate.js";
import { loadSchemas } from "../schema-registry.js";
import type { IngestRequest, NodeSeed } from "../types.js";

before(() => loadSchemas());

const good: NodeSeed = {
  summary: "Docker port 3100 conflicts with nginx; move the gateway to 3200",
  tags: [],
  native: ["fix", "docker", "port 3100 conflict with nginx", 0.9],
  schema: "knowledge:v1",
};

function check(seed: Partial<NodeSeed>) {
  return validateIngest({ projectId: "engram", capsuleSeeds: [{ ...good, ...seed }] } as IngestRequest);
}
const codes = (r: ReturnType<typeof check>) => (r.warnings ?? []).map((w) => w.code);

describe("English summary", () => {
  it("accepts an English summary without warnings", () => {
    const r = check({});
    assert.equal(r.valid, true);
    assert.deepEqual(r.warnings, undefined);
  });

  it("warns on a Japanese summary but still accepts it", () => {
    const r = check({ summary: "Docker のポート 3100 が nginx と衝突する" });
    assert.equal(r.valid, true);
    assert.deepEqual(codes(r), ["NON_ENGLISH_SUMMARY"]);
  });

  it("warns on Korean and fullwidth forms", () => {
    assert.deepEqual(codes(check({ summary: "도커 포트 충돌 문제를 해결했다" })), ["NON_ENGLISH_SUMMARY"]);
    assert.deepEqual(codes(check({ summary: "Port ３１００ conflicts with nginx" })), ["NON_ENGLISH_SUMMARY"]);
  });

  it("does not flag English punctuation outside ASCII", () => {
    assert.deepEqual(codes(check({ summary: "Dedup cut ≥ 0.92 — merge → keep the earlier body" })), []);
  });
});

describe("DCP native", () => {
  it("recommends DCP when native is missing", () => {
    assert.deepEqual(codes(check({ native: undefined, schema: undefined })), ["DCP_RECOMMENDED"]);
  });

  it("rejects a native that is not an array", () => {
    const r = check({ native: "fix docker" as unknown as unknown[] });
    assert.equal(r.valid, false);
    assert.equal(r.errors[0].code, "NATIVE_NOT_ARRAY");
  });

  it("warns, with the schema's fields, when native does not match its schema", () => {
    const r = check({ native: ["fix", "docker"] });
    assert.equal(r.valid, true);
    assert.equal(codes(r)[0], "DCP_SCHEMA_MISMATCH");
    assert.match(r.warnings![0].message, /fields=\[action,domain,detail,confidence\]/);
  });

  it("warns on an action outside the schema's enum", () => {
    assert.equal(codes(check({ native: ["invent", "docker", "x", 0.9] }))[0], "DCP_SCHEMA_MISMATCH");
  });

  it("warns when native has no schema ID", () => {
    assert.deepEqual(codes(check({ schema: undefined })), ["DCP_NO_SCHEMA"]);
  });
});

describe("structure", () => {
  it("rejects a summary under 10 characters", () => {
    const r = check({ summary: "too short" });
    assert.equal(r.valid, false);
    assert.equal(r.errors[0].code, "SUMMARY_TOO_SHORT");
  });

  it("rejects a request without projectId or seeds", () => {
    assert.equal(validateIngest({ capsuleSeeds: [good] } as IngestRequest).errors[0].code, "MISSING_PROJECT_ID");
    assert.equal(validateIngest({ projectId: "engram", capsuleSeeds: [] } as unknown as IngestRequest).errors[0].code, "NO_SEEDS");
  });
});
