// Run: npx tsx --test src/receptor/dispatch/mycelium-cache.test.ts
//
// fetch is replaced by a fake of the gateway and Qdrant. The fake keeps the
// behaviours that broke the cache: the meta node lands in the source
// collection, a meta push is merged into the previous meta with the
// earlier body appended (C11), and the source collection is shared by
// every project (C12).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { checkMyceliumCacheGate, pushMyceliumCache, scopeToProject, EXCLUDE_TAG } from "./mycelium-cache.js";

const PROJECT = process.env.ENGRAM_PROJECT_ID || "engram";

interface Node {
  summary: string;
  content: string;
  tags: string[];
  projectId: string;
  lastClass?: string; // myceliumMetrics.lastClass, written by mycelium-sink
}

let nodes: Node[];
let ingestedSeeds: number;
const realFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

type Cond = { key: string; match: { value?: string; any?: string[] } };

function matches(n: Node, c: Cond): boolean {
  if (c.key === "tags") return n.tags.some(t => c.match.any!.includes(t));
  const v = c.key === "projectId" ? n.projectId : c.key === "myceliumMetrics.lastClass" ? n.lastClass : undefined;
  if (c.match.value !== undefined) return v === c.match.value;
  return v !== undefined && c.match.any!.includes(v);
}

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;

  if (url.pathname.endsWith("/points/count")) {
    const must: Cond[] = body?.filter?.must ?? [];
    const mustNot: Cond[] = body?.filter?.must_not ?? [];
    const count = nodes.filter(n => must.every(c => matches(n, c)) && !mustNot.some(c => matches(n, c))).length;
    return Promise.resolve(json({ result: { count } }));
  }
  if (url.pathname === "/ingest") {
    for (const seed of body.capsuleSeeds as Node[]) {
      ingestedSeeds++;
      const same = nodes.find(n => n.summary === seed.summary && n.projectId === body.projectId);
      if (same) {
        // gateway dedup merge: new body first, earlier body appended
        same.content = `${seed.content}\n\n[earlier content, under summary: "${same.summary}"]\n${same.content}`;
        same.tags = Array.from(new Set([...same.tags, ...seed.tags]));
      } else {
        nodes.push({ ...seed, projectId: body.projectId });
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

function node(summary: string, projectId = PROJECT, lastClass?: string): Node {
  return { summary, content: summary, tags: ["t"], projectId, lastClass };
}

function report(survivors: number): string {
  return JSON.stringify([{
    collection: "engram",
    totalChunks: survivors + 1,
    survivingChunks: survivors,
    chunkDetails: Array.from({ length: survivors }, (_, i) => ({ pointId: `p${i}`, classification: "pure" })),
  }]);
}

const ARGS = { collections: "engram", filterHardness: "mid" };

describe("mycelium cache", () => {
  beforeEach(() => {
    nodes = [node("a"), node("b"), node("c"), node("x", "some-other-project")];
    ingestedSeeds = 0;
    globalThis.fetch = fakeFetch as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("hits right after the meta is written", async () => {
    await pushMyceliumCache(report(3), ARGS);
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, true);
  });

  it("still hits after the meta has been merged into the previous one", async () => {
    await pushMyceliumCache(report(3), ARGS);
    await pushMyceliumCache(report(3), ARGS);
    const meta = nodes.find(n => n.summary.startsWith("mycelium-cache-meta"))!;
    assert.match(meta.content, /earlier content/);
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, true);
  });

  it("misses when this project's source changed", async () => {
    await pushMyceliumCache(report(3), ARGS);
    nodes.push(node("new user node"));
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, false);
  });

  it("still hits when another project's points change", async () => {
    await pushMyceliumCache(report(3), ARGS);
    nodes.push(node("other project's node", "some-other-project"));
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, true);
  });

  it("writes only the meta node, never copies of survivors", async () => {
    const before = nodes.length;
    await pushMyceliumCache(report(3), ARGS);
    assert.equal(ingestedSeeds, 1);
    assert.equal(nodes.length, before + 1);
    assert.ok(nodes.at(-1)!.summary.startsWith("mycelium-cache-meta"));
  });

  it("writes the meta even when a run has no survivors", async () => {
    await pushMyceliumCache(report(0), ARGS);
    assert.equal((await checkMyceliumCacheGate(ARGS)).skip, true);
  });

  it("reports this project's survivors from myceliumMetrics on a hit", async () => {
    nodes = [
      node("a", PROJECT, "pure"),
      node("b", PROJECT, "merged"),
      node("c", PROJECT, "dead"),
      node("x", "some-other-project", "pure"),
    ];
    await pushMyceliumCache(report(2), ARGS);
    const gate = await checkMyceliumCacheGate(ARGS);
    assert.equal(gate.skip, true);
    assert.match(gate.result!, /: 2 survivor\(s\) \(pointCount=3, hit\)/);
  });

  it("says so when the gateway rejects the meta push", async () => {
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === "/ingest"
        ? Promise.resolve(new Response('{"error":"fetch failed"}', { status: 400 }))
        : fakeFetch(input, init)) as typeof fetch;
    const summary = await pushMyceliumCache(report(1), ARGS);
    assert.match(summary!, /meta push failed \(400\)/);
  });

  it("tags the meta node so mycelium never filters it", async () => {
    await pushMyceliumCache(report(1), ARGS);
    const meta = nodes.find(n => n.summary.startsWith("mycelium-cache-meta"))!;
    assert.ok(meta.tags.includes(EXCLUDE_TAG));
  });
});

describe("scopeToProject", () => {
  it("limits the run to this project", () => {
    assert.equal(scopeToProject({ collections: "engram" }).filterSourceIds, PROJECT);
  });

  it("keeps filterSourceIds written in the rule", () => {
    assert.equal(scopeToProject({ filterSourceIds: "a,b" }).filterSourceIds, "a,b");
  });
});
