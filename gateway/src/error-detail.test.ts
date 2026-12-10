import { test } from "node:test";
import assert from "node:assert/strict";
import { describeError, describeErrorWithStack } from "./error-detail.js";

test("describeError follows the cause chain with codes", () => {
  const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const err = new TypeError("fetch failed", { cause: socket });
  assert.equal(describeError(err), "fetch failed <- UND_ERR_SOCKET: other side closed");
});

test("describeError handles plain errors and non-errors", () => {
  assert.equal(describeError(new Error("boom")), "boom");
  assert.equal(describeError("text"), "text");
  assert.equal(describeError(new Error("outer", { cause: 42 })), "outer <- 42");
});

test("describeError stops on a cause cycle", () => {
  const a = new Error("a");
  const b = new Error("b", { cause: a });
  (a as { cause?: unknown }).cause = b;
  assert.equal(describeError(a).split(" <- ").length, 5);
});

test("describeErrorWithStack adds stack frames", () => {
  const out = describeErrorWithStack(new Error("boom"));
  assert.match(out, /^boom\n\s+at /);
});
