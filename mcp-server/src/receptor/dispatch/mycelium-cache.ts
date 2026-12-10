// ============================================================
// Receptor — Mycelium Cache (fuel loop Phase 3)
// ============================================================
// mycelium is expensive to run (multi-consensus tick simulation).
// This module lets the receptor skip re-running it when the source
// hasn't changed since the last run. A small meta node records the
// source point count at the end of a run. A cache hit is "meta exists
// AND its pointCount matches the source's current count right now" —
// no separate staleness clock needed.
//
// Survivors are not copied into nodes (C12). The run is limited to this
// project, so every survivor is one of this project's own nodes: a copy
// either merged into its original (tagging it out of later runs) or sat
// beside it as a near-duplicate. mycelium-sink already writes each
// point's classification to myceliumMetrics on the original point, so
// the survivors are read from there.
//
// Two entry points, wired into service-loader.ts around callMcpTool:
//   - checkMyceliumCacheGate(args) — pre-check, BEFORE the mycelium
//     MCP call. Hit means skip the call entirely.
//   - pushMyceliumCache(raw, args) — post-process, AFTER a real run.
//     Refreshes the meta node.

const GATEWAY_URL = process.env.GATEWAY_URL || "http://localhost:3100";
const PROJECT_ID = process.env.ENGRAM_PROJECT_ID || "engram";

/** Tag on the meta node. Pass it as excludeTags to mycelium_filter so the
 *  meta node is never filtered as source input. Earlier versions also put
 *  it on cached survivor nodes. */
export const EXCLUDE_TAG = "mycelium-filtered";

export function metaTag(collection: string, hardness: string): string {
  return `mycelium-cache-meta:${collection}:${hardness}`;
}

// ---- Minimal report shape (mirrors mycelium_universal feed-instance.ts) ----

interface ChunkRef {
  pointId?: string;
  classification: string;
}

interface RawReport {
  collection?: string;
  totalChunks?: number;
  survivingChunks?: number;
  chunkDetails?: ChunkRef[]; // survivors (pure + merged)
}

const SURVIVOR_CLASSES = ["pure", "merged"];

// ---- Run scope ----

/**
 * Limit a mycelium_filter run to this project (C12). The source collection
 * is shared by every project; an unscoped run copied other projects'
 * bodies into this one. mycelium reads an engram point's projectId as its
 * sourceId. An explicit filterSourceIds in the rule is kept.
 */
export function scopeToProject(args: Record<string, unknown>): Record<string, unknown> {
  if (args.filterSourceIds) return args;
  return { ...args, filterSourceIds: PROJECT_ID };
}

// ---- Raw Qdrant helpers ----

async function countPoints(qdrantUrl: string, collection: string, filter: object): Promise<number | null> {
  try {
    const res = await fetch(`${qdrantUrl}/collections/${collection}/points/count`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ exact: true, filter }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: { count?: number } };
    return typeof data.result?.count === "number" ? data.result.count : null;
  } catch {
    return null;
  }
}

/**
 * Count the source points that mycelium actually filters: this project's
 * points only (see scopeToProject), without the meta node.
 */
function countSourcePoints(qdrantUrl: string, collection: string, hardness: string): Promise<number | null> {
  return countPoints(qdrantUrl, collection, {
    must: [{ key: "projectId", match: { value: PROJECT_ID } }],
    must_not: [{ key: "tags", match: { any: [EXCLUDE_TAG, metaTag(collection, hardness)] } }],
  });
}

/** This project's points whose last mycelium classification was a survivor. */
function countSurvivors(qdrantUrl: string, collection: string): Promise<number | null> {
  return countPoints(qdrantUrl, collection, {
    must: [
      { key: "projectId", match: { value: PROJECT_ID } },
      { key: "myceliumMetrics.lastClass", match: { any: SURVIVOR_CLASSES } },
    ],
  });
}

// ---- Meta node read ----

interface CacheMeta {
  collection: string;
  pointCount: number;
  ts: number;
  filterHardness: string;
  consensusRuns?: number;
}

async function readCacheMeta(collection: string, hardness: string): Promise<CacheMeta | null> {
  try {
    const scanRes = await fetch(
      `${GATEWAY_URL}/scan/${encodeURIComponent(PROJECT_ID)}?limit=1&tag=${encodeURIComponent(metaTag(collection, hardness))}`,
    );
    if (!scanRes.ok) return null;
    const scan = (await scanRes.json()) as { entries?: Array<{ id: string }> };
    const entryId = scan.entries?.[0]?.id;
    if (!entryId) return null;

    const recallRes = await fetch(`${GATEWAY_URL}/recall`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entryId }),
    });
    if (!recallRes.ok) return null;
    const recall = (await recallRes.json()) as { results?: Array<{ content?: string }> };
    const content = recall.results?.[0]?.content;
    if (!content) return null;

    // Each meta push has the same summary, so the gateway's dedup merges it
    // into the last one and appends the earlier body after the new one.
    // The current meta is the first line.
    const meta = JSON.parse(content.split("\n")[0]) as CacheMeta;
    return typeof meta.pointCount === "number" ? meta : null;
  } catch {
    return null;
  }
}

// ---- Public API: pre-check gate ----

/**
 * Called before callMcpTool. skip:true means the cache is valid and
 * the mycelium run should be skipped entirely — result is a compact
 * summary to route directly instead.
 */
export async function checkMyceliumCacheGate(
  args: Record<string, unknown>,
): Promise<{ skip: boolean; result?: string }> {
  const collection = String(args.collections ?? "");
  if (!collection || collection.includes(",")) {
    return { skip: false }; // MVP: single-collection scoping only
  }
  const hardness = String(args.filterHardness ?? "mid");
  const sourceQdrantUrl = String(args.sourceQdrantUrl ?? "http://localhost:6333");

  const meta = await readCacheMeta(collection, hardness);
  if (!meta) return { skip: false };

  const current = await countSourcePoints(sourceQdrantUrl, collection, hardness);
  if (current == null || current !== meta.pointCount) return { skip: false };

  const survivors = await countSurvivors(sourceQdrantUrl, collection);
  if (survivors == null) return { skip: false };
  return {
    skip: true,
    result: `mycelium-cache: ${collection}:${hardness}: ${survivors} survivor(s) (pointCount=${current}, hit)`,
  };
}

// ---- Public API: post-process meta refresh ----

/**
 * Called after a real mycelium run. If raw is a SurvivorReport[], refreshes
 * the per-scope meta node with the source's current point count. Returns a
 * compact summary, or null if raw wasn't a raw report.
 */
export async function pushMyceliumCache(
  raw: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  let reports: RawReport[];
  try {
    const parsed = JSON.parse(raw);
    reports = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
  if (!reports.some(r => r && r.chunkDetails)) return null;

  const hardness = String(args.filterHardness ?? "mid");
  const consensusRuns = args.consensusRuns as number | undefined;
  const sourceQdrantUrl = String(args.sourceQdrantUrl ?? "http://localhost:6333");

  const collections = [...new Set(reports.map(r => r.collection).filter((c): c is string => !!c))];
  const summaries: string[] = [];

  for (const collection of collections) {
    const survivors = reports
      .filter(r => r.collection === collection)
      .flatMap(r => r.chunkDetails ?? [])
      .filter(c => SURVIVOR_CLASSES.includes(c.classification)).length;

    const pointCount = await countSourcePoints(sourceQdrantUrl, collection, hardness);
    if (pointCount == null) {
      summaries.push(`mycelium-cache: ${collection}:${hardness}: ${survivors} survivor(s), source count unavailable`);
      continue;
    }

    const metaSeed = {
      summary: `mycelium-cache-meta ${collection} ${hardness}`,
      content: JSON.stringify({ collection, pointCount, ts: Date.now(), filterHardness: hardness, consensusRuns }),
      tags: [metaTag(collection, hardness), EXCLUDE_TAG],
    };
    let pushed: string;
    try {
      const res = await fetch(`${GATEWAY_URL}/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capsuleSeeds: [metaSeed], projectId: PROJECT_ID, trigger: "mycelium-cache" }),
      });
      pushed = res.ok ? "meta refreshed" : `meta push failed (${res.status})`;
    } catch (err) {
      pushed = `meta push failed (${(err as Error).message})`;
    }
    if (pushed !== "meta refreshed") console.warn(`[mycelium-cache] ${collection}: ${pushed}`);

    summaries.push(`mycelium-cache: ${collection}:${hardness}: ${survivors} survivor(s), ${pushed} (pointCount=${pointCount})`);
  }

  return summaries.length > 0 ? summaries.join(" | ") : null;
}
