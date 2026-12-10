// ============================================================
// Dedup merge — body of the merged node
// ============================================================
// A near-duplicate push replaces the summary; the earlier body stays,
// marked, one generation deep.
// Run: npx tsx --test src/upper-layer/merge-content.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeContent } from "./index.js";

const PRIOR = '\n\n[earlier content, under summary: "';

describe("mergeContent", () => {
  it("keeps the earlier body after the new one, under the summary it was written for", () => {
    assert.equal(
      mergeContent("old body", "old summary", "new body"),
      `new body${PRIOR}old summary"]\nold body`,
    );
  });

  it("uses the new body alone when the existing node has none", () => {
    assert.equal(mergeContent(undefined, "old summary", "new body"), "new body");
  });

  it("does not repeat the earlier body when the new one already contains it", () => {
    assert.equal(mergeContent("old body", "old summary", "old body, extended"), "old body, extended");
  });

  it("keeps only one earlier generation across repeated merges", () => {
    const first = mergeContent("v1", "s1", "v2")!;
    const second = mergeContent(first, "s2", "v3");
    assert.equal(second, `v3${PRIOR}s2"]\nv2`);
  });

  it("marks the old body as carried when the push brings no body", () => {
    assert.equal(
      mergeContent("old body", "old summary", undefined),
      '[carried from superseded summary: "old summary"]\nold body',
    );
  });

  it("marks a carried body only once, naming the summary it was written under", () => {
    const carried = mergeContent("old body", "s1", undefined)!;
    assert.equal(mergeContent(carried, "s2", undefined), undefined);
    assert.equal(mergeContent(carried, "s2", "new body"), `new body${PRIOR}s1"]\nold body`);
  });
});
