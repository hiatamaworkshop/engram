// ============================================================
// Engram MCP Server → Gateway HTTP client
// ============================================================

import type { EngramContext, NodeSeed, NodeStatus, IngestTrigger, FeedbackSignal } from "./types.js";

// ---- Gateway response types ----

export interface RecallResult {
  id: string;
  relevance: number;
  summary: string;
  tags: string[];
  hitCount: number;
  weight: number;
  status: NodeStatus;
  content?: string;
  // DCP native fields
  native?: unknown[];
  schema?: string;
  index?: string;
}

export interface RecallResponse {
  results: RecallResult[];
  source: string;
  message?: string;
}

export interface IngestResponse {
  status: "accepted" | "rejected";
  reason?: string;
  projectId?: string;
  nodesIngested?: number;
  merged?: number;
  mergedInto?: string[];
  dcpWarnings?: string[];
  schemaHint?: string;     // Interactive Schema: abbreviated or expanded hint
}

export interface StatusResponse {
  store: {
    initialized: boolean;
    embeddingReady: boolean;
    collection: string;
  } | null;
  totalNodes: number | null;
  recentNodes: number | null;
  fixedNodes: number | null;
  projects?: Array<{ projectId: string; count: number }>;
}

export interface ScanEntry {
  id: string;
  summary: string;
  tags: string[];
  hitCount: number;
  weight: number;
  status: NodeStatus;
}

export interface FeedbackResponse {
  status: "applied" | "not-found" | "error";
  entryId: string;
  signal: string;
  newWeight?: number;
  summary?: string;
}

export interface ScanResponse {
  entries: ScanEntry[];
  total: number;
}

// ---- Schema fetching (for tool descriptions) ----

export interface GatewaySchema {
  $dcp: "schema";
  id: string;
  description: string;
  fields: string[];
  fieldCount: number;
  types: Record<string, { type: string | string[]; enum?: (string | number)[] }>;
  examples?: unknown[][];
}

export async function fetchSchemas(gatewayUrl: string): Promise<GatewaySchema[]> {
  try {
    const listRes = await fetch(`${gatewayUrl}/schemas`);
    if (!listRes.ok) return [];
    const { schemas } = (await listRes.json()) as { schemas: string[] };

    const results: GatewaySchema[] = [];
    for (const id of schemas) {
      try {
        const res = await fetch(`${gatewayUrl}/schemas/${encodeURIComponent(id)}`);
        if (res.ok) results.push((await res.json()) as GatewaySchema);
      } catch { /* skip */ }
    }
    return results;
  } catch {
    return [];
  }
}

export function formatSchemaHint(schemas: GatewaySchema[]): string {
  if (schemas.length === 0) return "";
  const lines = schemas.map((s) => {
    const fieldDefs = s.fields.map((f) => {
      const t = s.types[f];
      if (!t) return f;
      const typeStr = Array.isArray(t.type) ? t.type.join("|") : t.type;
      const enumStr = t.enum ? `(${t.enum.join("|")})` : "";
      return `${f}:${typeStr}${enumStr}`;
    });
    return `  ${s.id} → [${fieldDefs.join(", ")}]`;
  });
  return `\nDCP schemas (use with native + schema fields):\n${lines.join("\n")}`;
}

// ---- Health (cached) ----

export interface HealthResult {
  ok: boolean;
  diagnosis: string;
}

let _healthCache: { ok: boolean; diagnosis: string; at: number } | null = null;
const HEALTH_CACHE_TTL = 30_000;

export async function checkHealth(ctx: EngramContext): Promise<HealthResult> {
  if (_healthCache && Date.now() - _healthCache.at < HEALTH_CACHE_TTL) {
    return { ok: _healthCache.ok, diagnosis: _healthCache.diagnosis };
  }
  try {
    const res = await fetch(`${ctx.gatewayUrl}/health`);
    if (res.ok) {
      _healthCache = { ok: true, diagnosis: "", at: Date.now() };
      return { ok: true, diagnosis: "" };
    }
    const body = await res.text().catch(() => "");
    const diagnosis = `Gateway returned HTTP ${res.status}. ${body}`.trim();
    _healthCache = { ok: false, diagnosis, at: Date.now() };
    return { ok: false, diagnosis };
  } catch (err) {
    const diagnosis = diagnoseConnectionError(err, ctx.gatewayUrl);
    _healthCache = { ok: false, diagnosis, at: Date.now() };
    return { ok: false, diagnosis };
  }
}

function diagnoseConnectionError(err: unknown, gatewayUrl: string): string {
  const msg = (err as Error).message ?? String(err);
  const code = (err as NodeJS.ErrnoException).code ?? "";

  if (code === "ECONNREFUSED" || msg.includes("ECONNREFUSED")) {
    return `Connection refused at ${gatewayUrl}. Docker is likely not running.\nFix: docker compose up -d (in your engram directory)`;
  }
  if (code === "ENOTFOUND" || msg.includes("ENOTFOUND")) {
    return `DNS lookup failed for ${gatewayUrl}. Check GATEWAY_URL in your MCP config.`;
  }
  if (code === "ETIMEDOUT" || msg.includes("ETIMEDOUT") || msg.includes("timeout")) {
    return `Connection timed out to ${gatewayUrl}. Gateway may be starting up — retry in a few seconds.`;
  }
  if (msg.includes("fetch failed")) {
    return `Cannot reach ${gatewayUrl}. Is Docker running?\nFix: docker compose up -d`;
  }
  return `Gateway unreachable: ${msg}`;
}

// ---- Recall (search mode) ----

export async function recallNodes(
  ctx: EngramContext,
  query: string,
  projectId?: string,
  limit = 10,
  minWeight?: number,
  status?: string,
  queryType?: "human" | "agent",
): Promise<RecallResponse> {
  const body: Record<string, unknown> = { query, projectId, limit };
  if (minWeight !== undefined) body.minWeight = minWeight;
  if (status) body.status = status;
  if (queryType) body.queryType = queryType;
  const res = await fetch(`${ctx.gatewayUrl}/recall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Gateway /recall ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as RecallResponse;
}

// ---- Recall (sense mode — single node by ID) ----

export async function recallById(
  ctx: EngramContext,
  entryId: string,
): Promise<RecallResponse> {
  const res = await fetch(`${ctx.gatewayUrl}/recall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entryId }),
  });
  if (!res.ok) {
    throw new Error(`Gateway /recall ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as RecallResponse;
}

// ---- Scan ----

export async function scan(
  ctx: EngramContext,
  projectId: string,
  limit = 10,
  tag?: string,
  status?: string,
  sort?: string,
): Promise<ScanResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (tag) params.set("tag", tag);
  if (status) params.set("status", status);
  if (sort) params.set("sort", sort);
  const res = await fetch(
    `${ctx.gatewayUrl}/scan/${encodeURIComponent(projectId)}?${params}`,
  );
  if (!res.ok) {
    throw new Error(`Gateway /scan ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as ScanResponse;
}

// ---- Ingest (v2: minimal params) ----

export async function ingest(
  ctx: EngramContext,
  capsuleSeeds: NodeSeed[],
  projectId: string,
  trigger: IngestTrigger,
  sessionId?: string,
): Promise<IngestResponse> {
  const body: Record<string, unknown> = {
    capsuleSeeds,
    projectId,
    trigger,
  };
  if (sessionId) body.sessionId = sessionId;
  if (ctx.userId && ctx.userId !== "default") body.userId = ctx.userId;

  const res = await fetch(`${ctx.gatewayUrl}/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Gateway /ingest ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as IngestResponse;
}

// ---- Feedback (weight adjustment) ----

export async function feedback(
  ctx: EngramContext,
  entryId: string,
  signal: FeedbackSignal,
  reason?: string,
): Promise<FeedbackResponse> {
  const body: Record<string, unknown> = { entryId, signal };
  if (reason) body.reason = reason;

  const res = await fetch(`${ctx.gatewayUrl}/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Gateway /feedback ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as FeedbackResponse;
}

// ---- Activate / Deactivate (Digestor project scope) ----

export async function activateProject(
  ctx: EngramContext,
  projectId: string,
  ttlSeconds?: number,
): Promise<void> {
  const body: Record<string, unknown> = { projectId };
  if (ttlSeconds) body.ttlSeconds = ttlSeconds;
  const res = await fetch(`${ctx.gatewayUrl}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Gateway /activate ${res.status}: ${await res.text()}`);
  }
}

export async function deactivateProject(
  ctx: EngramContext,
  projectId: string,
): Promise<void> {
  const res = await fetch(`${ctx.gatewayUrl}/deactivate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
  if (!res.ok) {
    throw new Error(`Gateway /deactivate ${res.status}: ${await res.text()}`);
  }
}

// ---- Status ----

export async function getStatus(
  ctx: EngramContext,
  projectId?: string,
): Promise<StatusResponse> {
  const params = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const res = await fetch(`${ctx.gatewayUrl}/status${params}`);
  if (!res.ok) {
    throw new Error(`Gateway /status ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as StatusResponse;
}

export interface RecallProbe {
  query: string;
  projectId?: string;
  topScore: number;
  returned: number;
  ts: number;
}

export interface RecallLogStats {
  total: number;
  weak: number;
  weakRate: number;
  empty: number;
  weakThreshold: number;
  buckets: Record<string, number>;
  worst: RecallProbe[];
}

/**
 * Miss observation across the gateway's lifetime — wider than one agent
 * session, since the gateway container outlives the MCP process.
 * Returns null on any failure: this is diagnostics, never load-bearing.
 */
export async function getRecallLog(
  ctx: EngramContext,
  worst = 5,
): Promise<RecallLogStats | null> {
  try {
    const res = await fetch(`${ctx.gatewayUrl}/recall-log?worst=${worst}`);
    if (!res.ok) return null;
    return (await res.json()) as RecallLogStats;
  } catch {
    return null;
  }
}

export interface DedupProbe {
  summary: string;
  projectId: string;
  topScore: number;
  merged: boolean;
  targetSummary: string;
  targetStatus: string;
  ts: number;
}

export interface DedupLogStats {
  total: number;
  merged: number;
  mergedIntoFixed: number;
  nearThreshold: number;
  threshold: number;
  buckets: Record<string, number>;
  borderline: DedupProbe[];
}

/**
 * Write-path observation — how close each ingest came to the dedup cut.
 * Returns null on any failure: diagnostics, never load-bearing.
 */
export async function getDedupLog(
  ctx: EngramContext,
  limit = 5,
): Promise<DedupLogStats | null> {
  try {
    const res = await fetch(`${ctx.gatewayUrl}/dedup-log?limit=${limit}`);
    if (!res.ok) return null;
    return (await res.json()) as DedupLogStats;
  } catch {
    return null;
  }
}

export interface LifecycleEvent {
  kind: "death" | "demotion" | "promotion";
  summary: string;
  projectId: string;
  weight: number;
  hitCount: number;
  ageMs: number;
  ts: number;
}

export interface DigestLogStats {
  ticks: number;
  promoted: number;
  expired: number;
  demoted: number;
  diedUnseen: number;
  unseenRate: number;
  deathAges: Record<string, number>;
  recent: LifecycleEvent[];
}

/**
 * Metabolism observation — what the digestor promoted, demoted and killed.
 * Returns null on any failure: diagnostics, never load-bearing.
 */
export async function getDigestLog(
  ctx: EngramContext,
  recent = 5,
): Promise<DigestLogStats | null> {
  try {
    const res = await fetch(`${ctx.gatewayUrl}/digest-log?recent=${recent}`);
    if (!res.ok) return null;
    return (await res.json()) as DigestLogStats;
  } catch {
    return null;
  }
}
