// ============================================================
// UpperLayer — public API (Engram v2)
// ============================================================
//
// Gateway 内蔵モジュール。Qdrant + @xenova/transformers で
// NodeSeed を即座に検索可能にする。
//
// [設計]
//   initUpperLayer()       — 起動時1回 (collection 確保 + embedding warm-up)
//   ingestNodes()          — ingest handler から直接呼出
//   searchNodes()          — recall handler から呼出 (hitCount++ 含む)
//   listNodes()            — scan handler から呼出
//   getNodeById()          — recall sense mode
//   getNodeCounts()        — status handler

import { randomUUID } from "node:crypto";
import type { NodeSeed, RecallResult, ScanEntry, NodeStatus, FeedbackSignal, FeedbackResponse } from "../types.js";
import type { UpperLayerConfig, SearchOptions, UpperLayerPointPayload } from "./types.js";
import { DEFAULT_UPPER_LAYER_CONFIG } from "./types.js";
import { configureEmbedding, embedText, embedTexts, isReady } from "./embedding.js";
import { recordRecall } from "../recall-log.js";
import { recordDedup } from "../dedup-log.js";
import {
  ensureCollection,
  upsertPoints,
  searchPoints,
  scrollPoints,
  countPoints,
  getPointById,
  setPayload,
  checkQdrantHealth,
} from "./qdrant-client.js";
import { queueBump, getCachedCounts, getCachedProjectList } from "../digestor.js";

let config: UpperLayerConfig = { ...DEFAULT_UPPER_LAYER_CONFIG };
let initialized = false;
let retrying = false;

/** Weight added per search hit — throttled to once per batch window in queueBump.
 *  Net per batch: +0.35 - 0.1 decay = +0.25 → promotion (weight≥2) in ~8 batches (~80min). */
const RECALL_WEIGHT_BUMP = 0.35;

/** Weight added per focused recall (entryId fetch) — throttled to once per batch window. */
const FOCUSED_WEIGHT_BUMP = 1.0;

/** Round to 2 decimal places to avoid floating-point drift. */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---- Init ----

export async function initUpperLayer(partial?: Partial<UpperLayerConfig>): Promise<void> {
  config = { ...DEFAULT_UPPER_LAYER_CONFIG, ...partial };

  configureEmbedding(config.embeddingModel, config.embeddingDimension);

  const healthy = await checkQdrantHealth(config.qdrantUrl);
  if (!healthy) {
    console.warn(
      `[upper-layer] Qdrant unreachable at ${config.qdrantUrl} — starting background retry`,
    );
    scheduleRetry();
    return;
  }

  await finishInit();
}

async function finishInit(): Promise<void> {
  await ensureCollection(config.qdrantUrl, config.collection, config.embeddingDimension);

  // Embedding warm-up — preload model so first query is instant
  await embedText("warm-up");

  initialized = true;
  retrying = false;
  console.log(
    `[upper-layer] initialized: collection=${config.collection} dim=${config.embeddingDimension}`,
  );
}

const RETRY_DELAYS = [5_000, 10_000, 30_000, 60_000];

function scheduleRetry(): void {
  if (retrying) return;
  retrying = true;

  let attempt = 0;
  const tryConnect = async (): Promise<void> => {
    const delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
    attempt++;

    setTimeout(async () => {
      if (initialized) { retrying = false; return; }

      const ok = await checkQdrantHealth(config.qdrantUrl);
      if (ok) {
        try {
          await finishInit();
          console.log(`[upper-layer] reconnected after ${attempt} attempt(s)`);
        } catch (err) {
          console.warn(`[upper-layer] init failed on retry: ${(err as Error).message}`);
          tryConnect();
        }
      } else {
        console.warn(`[upper-layer] retry #${attempt} — Qdrant still unreachable (next in ${RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] / 1000}s)`);
        tryConnect();
      }
    }, delay);
  };

  tryConnect();
}

// ---- Ingest ----

const DEDUP_THRESHOLD = 0.92;

/**
 * Prefix for content carried across a summary-replacing merge without a
 * replacement body. Greppable; recall surfaces it as-is so the reader sees
 * the content predates the current wording.
 */
const SUPERSEDED_MARK = "[carried from superseded summary: ";

/**
 * Separator for the previous body kept after a merge that brings its own
 * content. A near-duplicate push is as often an elaboration as a correction,
 * so the old body is not the merge's to discard — it stays, marked as the
 * earlier version. One generation only: the existing node's own carried
 * section is dropped first, so repeated merges cannot grow the body.
 */
const PRIOR_MARK = "\n\n[earlier content, under summary: ";

/**
 * The newest body a stored node holds and the summary it was written under.
 * A body carried by SUPERSEDED_MARK names its own summary; anything after
 * PRIOR_MARK is an older generation and is dropped.
 */
function latestBody(content: string, summary: string): { body: string; summary: string } {
  if (content.startsWith(SUPERSEDED_MARK)) {
    const end = content.indexOf('"]\n');
    if (end >= 0) {
      return {
        body: latestBody(content.slice(end + 3), summary).body,
        summary: content.slice(SUPERSEDED_MARK.length + 1, end),
      };
    }
  }
  const at = content.indexOf(PRIOR_MARK);
  return { body: (at >= 0 ? content.slice(0, at) : content).trim(), summary };
}

/**
 * Body of a node after a merge. Exported for the merge-content check.
 * Returns undefined when the existing body should stay as it is.
 */
export function mergeContent(
  existingContent: string | undefined,
  existingSummary: string | undefined,
  newContent: string | undefined,
): string | undefined {
  const oldSummary = (existingSummary ?? "").slice(0, 120);

  // No new body: the old one survives under a wording it was not written
  // for. Kept for traceability but marked, so the mismatch is declared
  // instead of silent. Marked once — the marker names the summary the
  // content was authored under, and a second carry must not overwrite that.
  if (!newContent) {
    if (existingContent && !existingContent.startsWith(SUPERSEDED_MARK)) {
      return `${SUPERSEDED_MARK}"${oldSummary}"]\n${existingContent}`;
    }
    return undefined;
  }

  const prior = latestBody(existingContent ?? "", oldSummary);
  if (!prior.body || newContent.includes(prior.body)) return newContent;
  return `${newContent}${PRIOR_MARK}"${prior.summary}"]\n${prior.body}`;
}

export async function ingestNodes(
  nodes: NodeSeed[],
  projectId: string,
  trigger = "session-end",
  sessionId = "unknown",
  userId?: string,
): Promise<{ ingested: number; deduped: number; mergedInto: string[] }> {
  if (!initialized || nodes.length === 0) return { ingested: 0, deduped: 0, mergedInto: [] };

  const texts = nodes.map((n) => n.summary || "");

  // Batch embed
  const vectors = await embedTexts(texts);

  // Dedup: for each node, check if a near-identical node already exists in this project
  const projectFilter = { must: [{ key: "projectId", match: { value: projectId } }] };
  const newPoints: Array<{ id: string; vector: number[]; payload: UpperLayerPointPayload }> = [];
  const now = Date.now();
  let deduped = 0;
  const mergedInto: string[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const vector = vectors[i];

    const hits = await searchPoints(config.qdrantUrl, config.collection, vector, projectFilter, 1);
    const top = hits[0];
    const willMerge = Boolean(top && top.score >= DEDUP_THRESHOLD);

    // Observe every dedup decision, merged or not. The 0.92 cut discards
    // its own evidence otherwise — see dedup-log.ts.
    recordDedup({
      summary: node.summary ?? "",
      projectId,
      topScore: top ? top.score : -1,
      merged: willMerge,
      targetSummary: top?.payload?.summary ?? "",
      targetStatus: top?.payload?.status ?? "",
      ts: now,
    });

    if (top && willMerge) {
      // Merge into existing node: union tags, new content first with the
      // previous body kept beneath it, new DCP fields if provided.
      //
      // The summary and its vector are replaced too. Keeping the old index
      // while swapping the body is the incoherent middle: only the summary
      // is embedded, so a node updated that way stays reachable solely by
      // the wording it no longer says, and metabolism then kills it for
      // not being recalled — punishing the correction, not the error.
      // At >= 0.92 the two summaries are near-synonymous, so old queries
      // still land. weight / status / ingestedAt stay untouched: a merge
      // must not buy authority or reset the decay clock.
      const existing = top.payload;
      const mergedTags = Array.from(new Set([...(existing.tags ?? []), ...(node.tags ?? [])]));

      const content = mergeContent(existing.content, existing.summary, node.content);

      // Whole-point replace in ONE request. setPayload + updateVectors was
      // two requests, and a failure between them left the new summary
      // indexed under the old vector — the exact incoherence this merge
      // path exists to prevent.
      const mergedPayload: UpperLayerPointPayload = {
        ...existing,
        summary: node.summary,
        tags: mergedTags,
        ...(content !== undefined ? { content } : {}),
        ...(node.native ? { native: node.native } : {}),
        ...(node.schema ? { schema: node.schema } : {}),
        ...(node.index ? { index: node.index } : {}),
      };
      await upsertPoints(config.qdrantUrl, config.collection, [
        { id: top.id, vector, payload: mergedPayload },
      ]);
      deduped++;
      mergedInto.push(String(top.id));
    } else {
      newPoints.push({
        id: randomUUID(),
        vector,
        payload: {
          summary: node.summary,
          tags: node.tags,
          content: node.content ?? "",
          projectId,
          source: "mcp-ingest",
          trigger,
          sessionId,
          ...(userId ? { userId } : {}),
          status: "recent" as NodeStatus,
          hitCount: 0,
          weight: 0,
          ingestedAt: now,
          ...(node.native ? { native: node.native } : {}),
          ...(node.schema ? { schema: node.schema } : {}),
          ...(node.index ? { index: node.index } : {}),
        } satisfies UpperLayerPointPayload,
      });
    }
  }

  if (newPoints.length > 0) {
    await upsertPoints(config.qdrantUrl, config.collection, newPoints);
  }

  if (deduped > 0) {
    console.log(`[upper-layer] ingested: project=${projectId} new=${newPoints.length} deduped=${deduped}`);
  } else {
    console.log(`[upper-layer] ingested: project=${projectId} nodes=${newPoints.length}`);
  }

  return { ingested: newPoints.length, deduped, mergedInto };
}

// ---- Search ----

export async function searchNodes(options: SearchOptions): Promise<RecallResult[]> {
  if (!initialized) return [];

  const { query, projectId, limit = 10, minWeight, status } = options;

  const queryVector = await embedText(query);

  const must: Array<Record<string, unknown>> = [];
  if (projectId) {
    must.push({ key: "projectId", match: { value: projectId } });
  }
  if (minWeight !== undefined) {
    must.push({ key: "weight", range: { gte: minWeight } });
  }
  if (status) {
    must.push({ key: "status", match: { value: status } });
  }
  const filter = must.length > 0 ? { must } : undefined;

  const rawHits = await searchPoints(
    config.qdrantUrl,
    config.collection,
    queryVector,
    filter,
    limit,
  );

  // Filter out noise below minimum relevance threshold
  const minRelevance = 1 - config.maxDistance;
  const hits = rawHits.filter((hit) => hit.score >= minRelevance);

  // Observe the miss side. What gets dropped here is the only evidence
  // that a query found nothing — record it before it disappears.
  recordRecall({
    query,
    projectId,
    topScore: rawHits.length > 0 ? rawHits[0].score : -1,
    returned: hits.length,
    ts: Date.now(),
  });

  // Queue hit bumps — Digestor flushes at next batch tick
  // (mycelium "read": appeared in recall results — weak usage signal)
  for (const hit of hits) {
    queueBump(hit.id, 1, RECALL_WEIGHT_BUMP, "read");
  }

  return hits.map((hit) => ({
    id: hit.id,
    relevance: hit.score,
    summary: hit.payload.summary,
    tags: hit.payload.tags,
    hitCount: (hit.payload.hitCount ?? 0) + 1,
    weight: round2((hit.payload.weight ?? 0) + RECALL_WEIGHT_BUMP),
    status: hit.payload.status ?? "recent",
    content: hit.payload.content || undefined,
    // DCP native fields
    ...(hit.payload.native ? { native: hit.payload.native } : {}),
    ...(hit.payload.schema ? { schema: hit.payload.schema } : {}),
    ...(hit.payload.index ? { index: hit.payload.index } : {}),
  }));
}

// ---- List (scan pattern) ----

export interface ListFilters {
  tag?: string;
  status?: NodeStatus;
  sort?: "recent" | "weight";
}

export async function listNodes(projectId: string, limit: number, filters?: ListFilters): Promise<ScanEntry[]> {
  if (!initialized) return [];

  const must: Array<Record<string, unknown>> = [
    { key: "projectId", match: { value: projectId } },
  ];
  if (filters?.tag) {
    must.push({ key: "tags", match: { value: filters.tag } });
  }
  if (filters?.status) {
    must.push({ key: "status", match: { value: filters.status } });
  }

  // Sort mapping: "recent" → newest first, "weight" → heaviest first
  const orderBy = filters?.sort === "recent"
    ? { key: "ingestedAt", direction: "desc" as const }
    : filters?.sort === "weight"
      ? { key: "weight", direction: "desc" as const }
      : undefined;

  const points = await scrollPoints(
    config.qdrantUrl,
    config.collection,
    { must },
    limit,
    orderBy,
  );

  return points.map((p) => ({
    id: p.id,
    summary: p.payload.summary,
    tags: p.payload.tags,
    hitCount: p.payload.hitCount ?? 0,
    weight: p.payload.weight ?? 0,
    status: (p.payload.status as NodeStatus) ?? "recent",
  }));
}

// ---- Single node fetch (sense pattern) ----

export async function getNodeById(entryId: string): Promise<RecallResult | null> {
  if (!initialized) return null;

  const point = await getPointById(config.qdrantUrl, config.collection, entryId);
  if (!point) return null;

  // Queue focused bump — Digestor flushes at next batch tick
  // (mycelium "hit": deliberate fetch by id — strong usage signal)
  queueBump(point.id, 1, FOCUSED_WEIGHT_BUMP, "hit");

  return {
    id: point.id,
    relevance: 1,
    summary: point.payload.summary,
    tags: point.payload.tags,
    hitCount: (point.payload.hitCount ?? 0) + 1,
    weight: round2((point.payload.weight ?? 0) + FOCUSED_WEIGHT_BUMP),
    status: (point.payload.status as NodeStatus) ?? "recent",
    content: point.payload.content || undefined,
    // DCP native fields
    ...(point.payload.native ? { native: point.payload.native } : {}),
    ...(point.payload.schema ? { schema: point.payload.schema } : {}),
    ...(point.payload.index ? { index: point.payload.index } : {}),
  };
}

// ---- Feedback (weight adjustment) ----

const WEIGHT_DELTAS: Record<FeedbackSignal, number> = {
  outdated: -2,
  incorrect: -3,
  superseded: -2,
  merged: -1,
};

export async function applyFeedback(
  entryId: string,
  signal: FeedbackSignal,
  _reason?: string,
): Promise<FeedbackResponse> {
  if (!initialized) {
    return { status: "error", entryId, signal };
  }

  const point = await getPointById(config.qdrantUrl, config.collection, entryId);
  if (!point) {
    return { status: "not-found", entryId, signal };
  }

  const delta = WEIGHT_DELTAS[signal] ?? -1;
  const currentWeight = point.payload.weight ?? 0;
  const newWeight = currentWeight + delta;

  // Demote fixed → recent on negative feedback so Digestor can eventually expire it
  const currentStatus = (point.payload.status as NodeStatus) ?? "recent";
  const demote = currentStatus === "fixed";

  const patch: Partial<UpperLayerPointPayload> = { weight: newWeight };
  if (demote) {
    (patch as Record<string, unknown>).status = "recent";
  }

  await setPayload(
    config.qdrantUrl,
    config.collection,
    [entryId],
    patch,
  );

  console.log(
    `[upper-layer] feedback: id=${entryId} signal=${signal} weight=${currentWeight}->${newWeight}${demote ? " (demoted to recent)" : ""}`,
  );

  return { status: "applied", entryId, signal, newWeight, summary: point.payload.summary };
}

// ---- Embedding API (for external callers like receptor) ----

export async function embedForExternal(text: string): Promise<number[]> {
  return embedText(text);
}

// ---- Stats / Health ----

export async function checkUpperLayerHealth(): Promise<boolean> {
  if (!initialized) return false;
  return checkQdrantHealth(config.qdrantUrl);
}

export function getUpperLayerStats(): {
  initialized: boolean;
  embeddingReady: boolean;
  collection: string;
} {
  return {
    initialized,
    embeddingReady: isReady(),
    collection: config.collection,
  };
}

export async function listProjects(): Promise<Array<{ projectId: string; count: number }>> {
  if (!initialized) return [];

  // Try Digestor cache first
  const cached = getCachedProjectList();
  if (cached) return cached;

  // Fallback: scroll all points
  const points = await scrollPoints(
    config.qdrantUrl,
    config.collection,
    {},
    1000,
    undefined,
  );

  const counts = new Map<string, number>();
  for (const p of points) {
    const pid = p.payload.projectId;
    if (pid) counts.set(pid, (counts.get(pid) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .map(([projectId, count]) => ({ projectId, count }))
    .sort((a, b) => b.count - a.count);
}

export async function getNodeCounts(projectId?: string): Promise<{
  total: number;
  recent: number;
  fixed: number;
}> {
  if (!initialized) return { total: 0, recent: 0, fixed: 0 };

  // Try Digestor cache first
  const cached = getCachedCounts(projectId);
  if (cached) return cached;

  // Fallback: direct DB query
  const projectFilter = projectId
    ? [{ key: "projectId", match: { value: projectId } }]
    : [];

  const [total, fixed] = await Promise.all([
    countPoints(config.qdrantUrl, config.collection,
      projectFilter.length > 0 ? { must: projectFilter } : undefined,
    ),
    countPoints(config.qdrantUrl, config.collection, {
      must: [...projectFilter, { key: "status", match: { value: "fixed" } }],
    }),
  ]);

  return { total, recent: total - fixed, fixed };
}
