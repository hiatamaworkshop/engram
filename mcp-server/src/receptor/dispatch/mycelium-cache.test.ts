// Run: npx tsx --test src/receptor/dispatch/mycelium-cache.test.ts
//
// fetch is replaced by a fake of the gateway and Qdrant. The fake keeps the
// two behaviours that broke the cache (C11): cache nodes land in the source
// collection, and a meta push is merged into the previous meta with the
// earlier body appended.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { checkMyceliumCacheGate, pushMyceliumCache, EXCLUDE_TAG } from "./mycelium-cache.js";

const SOURCE_POINTS = 100; // points mycelium filters (not cache nodes)

interface Node { summary: string; content: string; tags: string[] }

let nodes: Node[];
let ingestedSeeds: number;
const realFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;

  if (url.pathname.endsWith("/points/count")) {
    // Without the filter, every cache node changes the count.
    const excluded: string[] = body?.filter?.must_not?.[0]?.match?.any ?? [];
    const counted = nodes.filter(n => !n.tags.some(t => excluded.includes(t))).length;
    return Promise.resolve(json({ result: { count: SOURCE_POINTS + counted } }));
  }
  if (url.pathname.endsWith("/points/scroll")) {
    const tag: string = body.filter.must.find((m: { key: string }) => m.key === "tags").match.any[0];
    const points = nodes.filter(n => n.tags.includes(tag)).map(n => ({ payload: { summary: n.summary } }));
    return Promise.resolve(json({ result: { points, next_page_offset: null } }));
  }
  if (url.pathname === "/ingest") {
    for (const seed of body.capsuleSeeds as Node[]) {
      ingestedSeeds++;
      const same = nodes.find(n => n.summary === seed.summary);
      if (same) {
        // gateway dedup merge: new body first, earlier body appended
        same.content = `${seed.content}\n\n[earlier content, under summary: "${same.summary}"]\n${same.content}`;
        same.tags = Array.from(new Set([...same.tags, ...seed.tags]));
      } else {
        nodes.push({ ...seed });
      }
    }
    return Promise.resolve(json({ nodesIngested: body.capsuleSeeds.length }));
  }
  if (url.pathname.startsWith("/scan/")) {
    const tag = url.searchParams.get("tag")!;
    const hits = nodes.map((n, i) => ({ n, id: String(i) })).filter(({ n }) => n.tags.includes(tag));
    return Promise.resolve(json({ total: hits.length, entries: hits.map(h => ({ id: h.id })) }));
  }
  if (url.pathname === "/recall") {
    const n = nodes[Number(body.entryId)];
    return Promise.resolve(json({ results: n ? [{ content: n.content }] : [] }));
  }
  return Promise.reject(new Error(`unexpected fetch ${url}`));
}

function report(texts: string[]): string {
  return JSON.stringify([{
    collection: "engram",
    totalChunks: texts.length,
    survivingChunks: texts.length,
    chunkDetails: texts.map((text, i) => ({ pointId: `p${i}`, classification: "pure", text })),
  }]);
}

const ARGS = { collections: "engram", filterHardness: "mid" };

describe("mycelium cache", () => {
  beforeEach(() => {
    nodes = [];
    ingestedSeeds = 0;
    globalThis.fetch = fakeFetch as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("hits right after the cache is written", async () => {
    await pushMyceliumCache(report(["a", "b", "c"]), ARGS);
    const gate = await checkMyceliumCacheGate(ARGS);
    assert.equal(gate.skip, true);
  });

  it("still hits after the meta has been merged into the previous one", async () => {
    await pushMyceliumCache(report(["a", "b", "c"]), ARGS);
    await pushMyceliumCache(report(["a", "b", "c"]), ARGS);
    const meta = nodes.find(n => n.summary.startsWith("mycelium-cache-meta"))!;
    assert.match(meta.content, /earlier content/);
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, true);
  });

  it("misses when the source itself changed", async () => {
    await pushMyceliumCache(report(["a"]), ARGS);
    nodes.push({ summary: "new user node", content: "", tags: ["docker"] });
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, false);
  });

  it("sends only survivors that are not cached yet", async () => {
    await pushMyceliumCache(report(["a", "b"]), ARGS);
    ingestedSeeds = 0;
    const summary = await pushMyceliumCache(report(["a", "b", "c", "c"]), ARGS);
    // "c" once, plus the meta node
    assert.equal(ingestedSeeds, 2);
    assert.match(summary!, /1 pushed, 3 skipped/);
  });

  it("tags the meta node so mycelium never filters it", async () => {
    await pushMyceliumCache(report(["a"]), ARGS);
    const meta = nodes.find(n => n.summary.startsWith("mycelium-cache-meta"))!;
    assert.ok(meta.tags.includes(EXCLUDE_TAG));
  });
});
