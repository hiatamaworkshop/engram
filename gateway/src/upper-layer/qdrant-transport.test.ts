import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { isRetryableTransportError, withTransportRetry, qdrantFetch } from "./qdrant-transport.js";

test("isRetryableTransportError finds the code in the cause chain", () => {
  const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  assert.equal(isRetryableTransportError(new TypeError("fetch failed", { cause: socket })), true);
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(isRetryableTransportError(reset), true);
  assert.equal(isRetryableTransportError(new Error("Qdrant search failed (500): x")), false);
  const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  assert.equal(isRetryableTransportError(new TypeError("fetch failed", { cause: refused })), false);
});

test("withTransportRetry retries once on a dropped connection", async () => {
  let calls = 0;
  const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const out = await withTransportRetry("t", async () => {
    calls++;
    if (calls === 1) throw new TypeError("fetch failed", { cause: socket });
    return "ok";
  });
  assert.equal(out, "ok");
  assert.equal(calls, 2);
});

test("withTransportRetry does not retry other errors, nor twice", async () => {
  let calls = 0;
  await assert.rejects(withTransportRetry("t", async () => { calls++; throw new Error("bad request"); }), /bad request/);
  assert.equal(calls, 1);

  calls = 0;
  const socket = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  await assert.rejects(withTransportRetry("t", async () => {
    calls++;
    throw new TypeError("fetch failed", { cause: socket });
  }), /fetch failed/);
  assert.equal(calls, 2);
});

test("qdrantFetch survives a server that drops the first connection", async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (requests === 1) {
      req.socket.destroy(); // the server closes the connection without answering
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: "ok" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await qdrantFetch(`http://127.0.0.1:${port}/collections/x/points/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { result: "ok" });
    assert.equal(requests, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
