// ============================================================
// Receptor — Failure recall (C28)
// ============================================================
// Given a tool failure (its error text and the command or pattern that
// failed), return at most one stored engram node that is likely about the
// same problem, or nothing.
//
// Why not the action_log centroid (record/future-probe.ts): its labels
// ("editing, deep work, scattered") carry no content, so stored knowledge is
// never near them (best same-project cosine 0.30 on 2026-12-19). Why not the
// error text's embedding alone: above 0.45 most top hits were unrelated, so
// no threshold separates hits from misses. What did separate them was rare
// identifiers shared by the error and a node (cp932, UnicodeEncodeError,
// tool_input), so those gate the candidates and the embedding only orders
// them. Rules only, no LLM.
//
// Only engram nodes are searched. git-commit nodes (auto-recorded commit
// subjects) and _engram_system conventions are not knowledge about a
// failure, and action_log is never a source.

// ---- Config ----

const QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const ENGRAM_COLLECTION = "engram";

/**
 * A token is rare when at most this many nodes contain it, or at most
 * RARE_FRACTION of the nodes once that is more: a fixed count would drop a
 * recurring problem's identifiers as the knowledge grows.
 */
export const MAX_DOC_FREQ = 3;
const RARE_FRACTION = 0.025;

export function rareLimit(nodeCount: number): number {
  return Math.max(MAX_DOC_FREQ, Math.floor(nodeCount * RARE_FRACTION));
}

/** Rare tokens a node must share with the failure to be a candidate. */
export const MIN_SHARED = 2;

/**
 * Candidates whose embedding is less similar than this are not returned (C32).
 * Each node is shown once a session, so repeated failures walk down the
 * candidates; on the 2026-12-19 run the second firing returned an unrelated
 * node at 0.10. Hits and misses both lay at 0.27–0.38, so this drops only
 * such outliers and does not separate hits from misses. A candidate with no
 * similarity (no vector on either side) is kept and ordered by rarity.
 */
export const MIN_SIMILARITY = 0.2;

/** Characters of the failure text kept as the query. */
const FAILURE_TEXT_MAX = 300;

/** Knowledge is re-read from Qdrant at most this often. */
const CACHE_TTL_MS = 5 * 60_000;

/** After a failed read, Qdrant is not asked again for this long. */
const FAILURE_BACKOFF_MS = 30_000;

/** Projects whose nodes are instructions, not knowledge. */
const EXCLUDED_PROJECTS = new Set(["_engram_system"]);

/**
 * Words that are rare in a small knowledge base but say nothing about a
 * specific problem when shared.
 */
const STOP = new Set([
  "error", "errors", "failed", "failure", "cannot", "found", "file", "files",
  "directory", "such", "command", "line", "exit", "code", "true", "false",
  "null", "undefined", "https", "http", "with", "from", "this", "that",
  "github.com", "localhost",
  // log levels: all caps, so they would pass as identifiers
  "warning", "warn", "info", "debug", "fatal", "notice", "import",
  // other common words that pass as identifiers when printed in caps
  "fail", "pass", "test", "path", "home", "json", "post", "head", "main",
  "none", "todo", "html", "yaml", "usage",
]);

// ---- Types ----

export interface KnowledgeNode {
  id: string;
  summary: string;
  content?: string;
  tags?: string[];
  trigger?: string;
  projectId?: string;
  /** ms since epoch; 0 when unknown. */
  ingestedAt?: number;
  vector?: number[];
}

export interface FailureQuery {
  /** Error text, already cut with failureText(). */
  text: string;
  /** The command, pattern or file name that failed. */
  command?: string;
  /** Embedding of text; orders candidates when given. */
  vector?: number[];
  /** Tokens never to match on (segments of the cwd and home dir). */
  ignore?: Iterable<string>;
  /** Node ids never to return (already shown this session). */
  exclude?: ReadonlySet<string>;
}

export interface Recall {
  node: KnowledgeNode;
  /** Rare tokens shared by the failure and the node. */
  shared: string[];
  /** Sum of log(N / docFreq) over the shared tokens. */
  lexical: number;
  /** Cosine between the query vector and the node's, when both exist. */
  similarity?: number;
}

interface IndexedNode {
  node: KnowledgeNode;
  tokens: Set<string>;
}

export interface RecallIndex {
  docs: IndexedNode[];
  docFreq: Map<string, number>;
}

// ---- Failure text ----

const ERROR_LINE = /error|fail|cannot|not found|refused|invalid|unable|missing|exception|denied/i;

/**
 * Cut a raw error into the query text: drop "Exit code N" lines, prefer the
 * lines that look like errors, keep the first three, cap the length.
 */
export function failureText(raw: string): string {
  const lines = raw.split("\n").map(s => s.trim()).filter(s => s && !/^Exit code \d+$/.test(s));
  const errorLines = lines.filter(s => ERROR_LINE.test(s));
  return (errorLines.length > 0 ? errorLines : lines).slice(0, 3).join(" ").slice(0, FAILURE_TEXT_MAX);
}

// ---- Tokens ----

// ASCII only: an error with no ASCII identifier (a Japanese-only message from
// a localized shell) never matches, as stored knowledge is written in English.
const TOKEN = /[A-Za-z_][A-Za-z0-9_.\-]{3,}/g;

/** Last parts that make a dotted token a file or host name, not a member access. */
const FILE_OR_HOST = /\.(md|ts|tsx|js|mjs|cjs|json|jsonl|txt|py|sh|ps1|cmd|bat|ya?ml|toml|log|html?|css|lock|exe|dll|com|org|io|dev|net)$/i;

/**
 * Lowercased tokens of s, each with whether it looks like an identifier. A
 * dotted member access (fs.readFileSync) also yields its parts, each judged
 * on its own shape; a file or host name (items.md) does not.
 */
export function tokenize(s: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const add = (raw: string) => {
    if (raw.length < 4) return;
    const key = raw.toLowerCase();
    out.set(key, (out.get(key) ?? false) || isIdentifier(raw));
  };
  for (const m of s.match(TOKEN) ?? []) {
    const raw = m.replace(/[.\-]+$/, "");
    add(raw);
    if (raw.includes(".") && !FILE_OR_HOST.test(raw)) for (const part of raw.split(".")) add(part);
  }
  return out;
}

/**
 * Shaped like a name in code rather than a word in prose: has a digit or
 * underscore, camelCase, or is all caps (ENOENT). Left out: ledger ids (C21,
 * c199), since the same id means different items in different projects, and
 * dotted or hyphenated words (items.md, opt-in), which on the 2026-12-19
 * replay matched file names in printed output rather than the problem (a
 * dotted token's parts are judged separately, see tokenize). Numbers alone
 * (401, 3100) are not tokens: they are line numbers and counts as often.
 */
export function isIdentifier(raw: string): boolean {
  if (/^[A-Za-z]\d+$/.test(raw)) return false;
  if (/[.\-]/.test(raw) && !/\d/.test(raw)) return false;
  return /[0-9_]/.test(raw)
    || /[a-z][A-Z]/.test(raw)
    || /^[A-Z]{4,}$/.test(raw);
}

/**
 * Directory segments of the paths in s (all but each path's last segment).
 * Where a file lives says nothing about what went wrong, and on the replay
 * shared folder names (programming, dockerfiles) were the commonest false
 * match. Returned as tokens, so a segment glued to other text
 * (`open(my_dir/a.ts)`) still drops `my_dir`. URLs and npm scopes
 * (`@scope/pkg`) are names, not folders, and are kept.
 */
export function pathDirectories(s: string): string[] {
  const out: string[] = [];
  for (const chunk of s.split(/[\s'"`]+/)) {
    if (!/[\\/]/.test(chunk) || chunk.includes("://")) continue;
    const segs = chunk.split(/[\\/]+/).filter(Boolean);
    for (const seg of segs.slice(0, -1)) {
      if (seg.startsWith("@")) continue;
      out.push(...tokenize(seg).keys());
    }
  }
  return out;
}

// ---- Index ----

/** True when the node can be returned at all. */
export function isRecallable(node: KnowledgeNode): boolean {
  if (node.trigger === "git-commit") return false;
  if (node.tags?.includes("git-commit")) return false;
  if (node.projectId && EXCLUDED_PROJECTS.has(node.projectId)) return false;
  return true;
}

export function buildIndex(nodes: KnowledgeNode[]): RecallIndex {
  const docs: IndexedNode[] = [];
  const docFreq = new Map<string, number>();
  for (const node of nodes) {
    if (!isRecallable(node)) continue;
    const text = [node.summary, node.content ?? "", (node.tags ?? []).join(" ")].join(" ");
    const tokens = new Set(tokenize(text).keys());
    docs.push({ node, tokens });
    for (const t of tokens) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
  }
  return { docs, docFreq };
}

// ---- Recall ----

/**
 * The one node most likely about this failure, or null.
 *
 * A node is a candidate when it shares at least MIN_SHARED rare tokens with
 * the failure, at least one of them an identifier from the error text itself
 * (the command only adds supporting tokens: an env var or flag in it is not
 * what failed). Directory segments of paths never match. Candidates are
 * ordered by embedding similarity when vectors exist, otherwise by the
 * rarity of what they share; one below MIN_SIMILARITY is dropped.
 */
export function recall(index: RecallIndex, query: FailureQuery): Recall | null {
  const command = query.command ?? "";
  const ignore = new Set([
    ...[...(query.ignore ?? [])].flatMap(t => [...tokenize(t).keys()]),
    ...pathDirectories(query.text), ...pathDirectories(command),
  ]);
  const textTokens = tokenize(query.text);
  const qTokens = new Map(textTokens);
  for (const t of tokenize(command).keys()) if (!qTokens.has(t)) qTokens.set(t, false);
  const n = index.docs.length;
  const maxDocFreq = rareLimit(n);
  const candidates: Recall[] = [];

  for (const doc of index.docs) {
    if (query.exclude?.has(doc.node.id)) continue;
    const shared: string[] = [];
    let lexical = 0;
    let identifier = false;
    for (const [t, shaped] of qTokens) {
      if (!doc.tokens.has(t) || STOP.has(t) || ignore.has(t)) continue;
      const df = index.docFreq.get(t) ?? 0;
      if (df === 0 || df > maxDocFreq) continue;
      shared.push(t);
      lexical += Math.log(n / df);
      identifier ||= shaped; // only error-text tokens carry the shape
    }
    if (shared.length < MIN_SHARED || !identifier) continue;
    const similarity = query.vector && doc.node.vector ? cosine(query.vector, doc.node.vector) : undefined;
    if (similarity !== undefined && similarity < MIN_SIMILARITY) continue;
    candidates.push({ node: doc.node, shared, lexical, similarity });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    (b.similarity ?? -Infinity) - (a.similarity ?? -Infinity) || b.lexical - a.lexical);
  return candidates[0];
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

// ---- Knowledge from Qdrant ----

let _cache: { at: number; nodes: KnowledgeNode[] } | null = null;
let _failedAt = 0;

/**
 * All engram nodes with their vectors, across projects (a gotcha met in one
 * project is often the answer in another). Cached for CACHE_TTL_MS. When
 * Qdrant fails, returns the last nodes read ([] if none) and does not ask
 * again for FAILURE_BACKOFF_MS, so a stopped Qdrant does not cost a timeout
 * on every failure.
 */
export async function loadKnowledge(opts: { fresh?: boolean } = {}): Promise<KnowledgeNode[]> {
  if (!opts.fresh && _cache && Date.now() - _cache.at < CACHE_TTL_MS) return _cache.nodes;
  if (!opts.fresh && Date.now() - _failedAt < FAILURE_BACKOFF_MS) return _cache?.nodes ?? [];
  const failed = () => { _failedAt = Date.now(); return _cache?.nodes ?? []; };
  const nodes: KnowledgeNode[] = [];
  let offset: unknown = undefined;
  try {
    do {
      const res = await fetch(`${QDRANT_URL}/collections/${ENGRAM_COLLECTION}/points/scroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 256, with_payload: true, with_vector: true, offset }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return failed();
      const data = (await res.json()) as {
        result: { points: Array<{ id: string; vector?: number[]; payload: Record<string, any> }>; next_page_offset?: unknown };
      };
      for (const p of data.result?.points ?? []) nodes.push(toNode(p));
      offset = data.result?.next_page_offset ?? undefined;
    } while (offset !== undefined && offset !== null);
  } catch {
    return failed();
  }
  _failedAt = 0;
  _cache = { at: Date.now(), nodes };
  return nodes;
}

function toNode(p: { id: string; vector?: number[]; payload: Record<string, any> }): KnowledgeNode {
  const born = p.payload.ingestedAt;
  return {
    id: String(p.id),
    summary: String(p.payload.summary ?? ""),
    content: typeof p.payload.content === "string" ? p.payload.content : undefined,
    tags: Array.isArray(p.payload.tags) ? p.payload.tags : [],
    trigger: p.payload.trigger,
    projectId: p.payload.projectId,
    ingestedAt: typeof born === "number" ? born : Date.parse(born) || 0,
    vector: Array.isArray(p.vector) ? p.vector : undefined,
  };
}

/** Reset the knowledge cache (for testing). */
export function clearFailureRecall(): void {
  _cache = null;
  _failedAt = 0;
}
