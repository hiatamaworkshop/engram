// Run: npx tsx --test src/types.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isWatchDisabled } from "./types.js";

describe("isWatchDisabled", () => {
  it("keeps watch on when ENGRAM_WATCH is unset or empty", () => {
    assert.equal(isWatchDisabled(undefined), false);
    assert.equal(isWatchDisabled(""), false);
  });

  it("disables watch for off, 0 and false in any case", () => {
    for (const v of ["off", "OFF", " Off ", "0", "false", "False"]) {
      assert.equal(isWatchDisabled(v), true, v);
    }
  });

  it("keeps watch on for any other value", () => {
    for (const v of ["on", "1", "true", "yes"]) {
      assert.equal(isWatchDisabled(v), false, v);
    }
  });
});
