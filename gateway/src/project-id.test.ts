// Run: npx tsx --test src/project-id.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeProjectId } from "./project-id.js";

describe("normalizeProjectId", () => {
  for (const raw of [
    "engram",
    "hiatamaworkshop/engram",
    "hiatamaworkshop/engram.git",
    "https://github.com/hiatamaworkshop/engram.git",
    "git@github.com:hiatamaworkshop/engram.git",
    "C:\\Users\\me\\repos\\engram\\",
    "  engram.GIT  ",
  ]) {
    it(`${JSON.stringify(raw)} → engram`, () => {
      assert.equal(normalizeProjectId(raw), "engram");
    });
  }

  it("keeps undefined", () => {
    assert.equal(normalizeProjectId(undefined), undefined);
  });

  it("falls back to the trimmed input when nothing is left", () => {
    assert.equal(normalizeProjectId(" .git "), ".git");
  });
});
