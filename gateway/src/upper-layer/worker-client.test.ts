import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkerClient } from "./worker-client.js";
import { splitVectors } from "./embedding.js";

// Plain-JS workers as data: URLs, so the test needs no model and no build.
function workerUrl(body: string): URL {
  return new URL(`data:text/javascript,${encodeURIComponent(body)}`);
}

const ECHO = `
import { parentPort, workerData } from "node:worker_threads";
parentPort.postMessage({ type: "ready" });
parentPort.on("message", ({ id, payload }) => {
  if (payload.texts.includes("boom")) { parentPort.postMessage({ id, error: "bad input" }); return; }
  if (payload.texts.includes("die")) { process.exit(3); }
  const dim = workerData.dim;
  const data = new Float32Array(payload.texts.length * dim);
  payload.texts.forEach((t, i) => data.fill(t.length, i * dim, (i + 1) * dim));
  parentPort.postMessage({ id, result: { data } }, [data.buffer]);
});
`;

test("WorkerClient answers concurrent requests by id", async () => {
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(ECHO), { dim: 2 }, "t");
  try {
    const [a, b] = await Promise.all([c.request({ texts: ["xx"] }), c.request({ texts: ["xxxxx", "y"] })]);
    assert.deepEqual(Array.from(a.data), [2, 2]);
    assert.deepEqual(splitVectors(b.data, 2, 2), [[5, 5], [1, 1]]);
  } finally {
    await c.stop();
  }
});

test("WorkerClient passes a worker's error to the caller and keeps going", async () => {
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(ECHO), { dim: 1 }, "t");
  try {
    await assert.rejects(c.request({ texts: ["boom"] }), /bad input/);
    const ok = await c.request({ texts: ["abc"] });
    assert.deepEqual(Array.from(ok.data), [3]);
  } finally {
    await c.stop();
  }
});

test("WorkerClient rejects pending requests when the worker dies, then restarts", async () => {
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(ECHO), { dim: 1 }, "t");
  try {
    await assert.rejects(c.request({ texts: ["die"] }), /exited \(code 3\)/);
    assert.equal(c.isRunning, false);
    const ok = await c.request({ texts: ["ab"] });
    assert.deepEqual(Array.from(ok.data), [2]);
  } finally {
    await c.stop();
  }
});

test("WorkerClient reports a worker that fails to start", async () => {
  const fatal = `import { parentPort } from "node:worker_threads"; parentPort.postMessage({ type: "fatal", message: "no model" }); setTimeout(() => {}, 10000);`;
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(fatal), {}, "embedding", {
    startRetryMs: 0,
  });
  try {
    await assert.rejects(c.request({ texts: ["a"] }), /embedding worker failed to start: no model/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(c.isRunning, false);
    // A later request starts a new worker (which fails again here).
    await assert.rejects(c.request({ texts: ["a"] }), /failed to start/);
  } finally {
    await c.stop();
  }
});

test("WorkerClient does not restart a worker that failed to start until the retry time (C18)", async () => {
  const fatal = `import { parentPort } from "node:worker_threads"; parentPort.postMessage({ type: "fatal", message: "no model" }); setTimeout(() => {}, 10000);`;
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(fatal), {}, "embedding", {
    startRetryMs: 500,
  });
  try {
    await assert.rejects(c.request({ texts: ["a"] }), /failed to start: no model/);
    assert.ok(c.startRetryInMs > 0);
    await new Promise((r) => setTimeout(r, 100)); // let the failed worker exit
    assert.equal(c.isRunning, false);
    // Within the retry time: fails with the same error and starts no worker.
    const again = c.start();
    assert.equal(c.isRunning, false);
    await assert.rejects(again, /failed to start: no model/);
    await assert.rejects(c.request({ texts: ["a"] }), /failed to start: no model/);
    assert.equal(c.isRunning, false);
    // After the retry time: a new worker is started.
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(c.startRetryInMs, 0);
    const retry = c.start();
    assert.equal(c.isRunning, true);
    await assert.rejects(retry, /failed to start/);
  } finally {
    await c.stop();
  }
});

test("WorkerClient restarts at once a worker that dies after ready", async () => {
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(ECHO), { dim: 1 }, "t", {
    startRetryMs: 60_000,
  });
  try {
    await assert.rejects(c.request({ texts: ["die"] }), /exited/);
    assert.equal(c.startRetryInMs, 0);
    const ok = await c.request({ texts: ["abc"] });
    assert.deepEqual(Array.from(ok.data), [3]);
  } finally {
    await c.stop();
  }
});

test("WorkerClient does not back off after stop() before ready", async () => {
  const hang = `setTimeout(() => {}, 10000);`;
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(hang), {}, "t", {
    startRetryMs: 60_000,
  });
  const starting = c.start();
  await c.stop();
  await assert.rejects(starting, /exited/);
  assert.equal(c.startRetryInMs, 0);
});

test("WorkerClient keeps a new worker's requests when the old worker exits late", async () => {
  const slow = `
import { parentPort } from "node:worker_threads";
parentPort.postMessage({ type: "ready" });
parentPort.on("message", ({ id, payload }) => {
  setTimeout(() => parentPort.postMessage({ id, result: { data: new Float32Array([payload.texts.length]) } }), 300);
});
`;
  const c = new WorkerClient<{ texts: string[] }, { data: Float32Array }>(workerUrl(slow), {}, "t");
  try {
    await c.start();
    // The old worker reports an error but has not exited yet.
    const old = (c as unknown as { worker: import("node:worker_threads").Worker }).worker;
    old.emit("error", new Error("old worker broke"));
    assert.equal(c.isRunning, false);
    // A new request goes to a new worker; then the old one's exit arrives.
    const pending = c.request({ texts: ["a", "b"] });
    await c.start();
    await old.terminate();
    const res = await pending;
    assert.deepEqual(Array.from(res.data), [2]);
  } finally {
    await c.stop();
  }
});

test("splitVectors checks the size", () => {
  assert.throws(() => splitVectors(new Float32Array(5), 2, 3), /size mismatch/);
});
