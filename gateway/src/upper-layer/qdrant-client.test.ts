import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ensureCollection } from "./qdrant-client.js";

test("ensureCollection accepts 409 when a retried create finds the collection made", async () => {
  let creates = 0;
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "PUT" && req.url === "/collections/c") {
      creates++;
      if (creates === 1) {
        req.socket.destroy(); // created, but the response is lost
        return;
      }
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: { error: "Collection `c` already exists!" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    await ensureCollection(`http://127.0.0.1:${port}`, "c", 4);
    assert.equal(creates, 2);
  } finally {
    server.close();
  }
});
