// Run: npx tsx --test src/receptor/experience/sphere-shaper.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildProjectMeta } from "./sphere-shaper.js";
import projectMetaFile from "./project-meta.json" with { type: "json" };

describe("buildProjectMeta", () => {
  it("takes ENGRAM_FACADE_URL with the shipped project-meta.json", () => {
    const meta = buildProjectMeta(projectMetaFile, "http://facade:9000");
    assert.equal(meta.facadeUrl, "http://facade:9000");
    assert.deepEqual(meta.techStack, []);
    assert.deepEqual(meta.domain, []);
  });

  it("prefers the env var over the file", () => {
    const meta = buildProjectMeta({ facadeUrl: "http://file" }, "http://env");
    assert.equal(meta.facadeUrl, "http://env");
  });

  it("falls back to the file when the env var is unset or empty", () => {
    assert.equal(buildProjectMeta({ facadeUrl: "http://file" }, undefined).facadeUrl, "http://file");
    assert.equal(buildProjectMeta({ facadeUrl: "http://file" }, "").facadeUrl, "http://file");
  });

  it("leaves facadeUrl unset when neither is given", () => {
    assert.equal(buildProjectMeta({}, undefined).facadeUrl, undefined);
  });
});
