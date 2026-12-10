// Run: npx tsx --test src/receptor/dispatch/service-loader.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runExclusive, buildCallArgs } from "./service-loader.js";
import rules from "./receptor-rules.json" with { type: "json" };

describe("buildCallArgs", () => {
  const PROJECT = process.env.ENGRAM_PROJECT_ID || "engram";
  const myceliumRule = rules.methods.find(m => m.id === "mycelium_filter")!;

  it("limits mycelium_filter to this project without writing it into the rule", () => {
    const ruleArgs = myceliumRule.action.args as Record<string, unknown>;
    const args = buildCallArgs("mycelium_filter", ruleArgs, []);
    assert.equal(args.filterSourceIds, PROJECT);
    assert.equal(ruleArgs.filterSourceIds, undefined);
  });

  it("leaves other tools' args alone", () => {
    const args = buildCallArgs("mycelium_status", { x: 1 }, []);
    assert.deepEqual(args, { x: 1 });
  });
});

describe("runExclusive", () => {
  it("skips a second run of the same tool while the first is going", async () => {
    let release!: () => void;
    const first = runExclusive("tool", () => new Promise<void>(r => { release = r; }));

    let secondCalled = false;
    const second = await runExclusive("tool", async () => { secondCalled = true; });
    assert.equal(second, false);
    assert.equal(secondCalled, false);

    release();
    assert.equal(await first, true);
  });

  it("runs again once the first run has finished, even if it threw", async () => {
    await assert.rejects(runExclusive("tool", async () => { throw new Error("boom"); }));
    let called = false;
    assert.equal(await runExclusive("tool", async () => { called = true; }), true);
    assert.equal(called, true);
  });

  it("does not block a different tool", async () => {
    let release!: () => void;
    const first = runExclusive("a", () => new Promise<void>(r => { release = r; }));
    assert.equal(await runExclusive("b", async () => {}), true);
    release();
    await first;
  });
});
