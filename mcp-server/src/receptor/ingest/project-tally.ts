// ============================================================
// Receptor — events per project (measurement only)
// ============================================================
// Every hook event that reaches the receptor is counted under the project of
// its cwd. Nothing else reads these counts: emotion, fires and records are
// unchanged. They show how many projects run side by side, which sets the
// lifetime and the limit of per-project scopes (roadmap C1 → C2,
// docs/RECEPTOR_PROJECT_SCOPE.md §5.1, §5.5).
//
// Counted at arrival, whether or not watch is on.

import { detectProjectId } from "../../project-id.js";

/** Project of an event that carries no cwd (an older hook). */
export const UNKNOWN_PROJECT = "unknown";

/** cwd → projectId. detectProjectId runs git, so each cwd is resolved once. */
const CWD_CACHE_MAX = 256;
const _cwdCache = new Map<string, string>();

export interface ProjectCount {
  projectId: string;
  events: number;
  lastAt: number;
}

const _tally = new Map<string, ProjectCount>();

let _resolve: (cwd: string) => string = detectProjectId;

/** Project of a hook event's cwd; "unknown" when cwd is missing. */
export function projectOf(cwd: unknown): string {
  if (typeof cwd !== "string" || cwd.trim() === "") return UNKNOWN_PROJECT;
  const cached = _cwdCache.get(cwd);
  if (cached !== undefined) return cached;
  const id = _resolve(cwd);
  if (_cwdCache.size >= CWD_CACHE_MAX) {
    // Drop the oldest entry (Map keeps insertion order).
    const oldest = _cwdCache.keys().next().value;
    if (oldest !== undefined) _cwdCache.delete(oldest);
  }
  _cwdCache.set(cwd, id);
  return id;
}

/** Count one event under the project of its cwd. Returns that project. */
export function countEvent(cwd: unknown, now: number = Date.now()): string {
  const projectId = projectOf(cwd);
  const entry = _tally.get(projectId);
  if (entry) {
    entry.events++;
    entry.lastAt = now;
  } else {
    _tally.set(projectId, { projectId, events: 1, lastAt: now });
  }
  return projectId;
}

/** Counts per project, most recent first. */
export function projectTally(): ProjectCount[] {
  return [..._tally.values()]
    .map(e => ({ ...e }))
    .sort((a, b) => b.lastAt - a.lastAt);
}

function fmtAgo(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return min % 60 > 0 ? `${h}h${min % 60}m` : `${h}h`;
}

/** Status lines: one per project with its event count and time since its last event. */
export function formatProjectTally(now: number = Date.now()): string[] {
  const rows = projectTally();
  if (rows.length === 0) return ["Projects: (no events yet)"];
  const width = Math.max(...rows.map(r => r.projectId.length));
  return [
    `Projects: ${rows.length}`,
    ...rows.map(r =>
      `    ${r.projectId.padEnd(width)}  ${String(r.events).padStart(5)} events  last ${fmtAgo(now - r.lastAt)} ago`),
  ];
}

/** Test hook: clear counts and cache, optionally replace the cwd resolver. */
export function _resetProjectTally(resolve: (cwd: string) => string = detectProjectId): void {
  _tally.clear();
  _cwdCache.clear();
  _resolve = resolve;
}
