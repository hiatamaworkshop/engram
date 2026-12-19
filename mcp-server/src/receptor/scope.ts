// ============================================================
// Receptor — per-project scopes (roadmap C2)
// ============================================================
// One scope holds everything the receptor learns from one project's events:
// the flow (heatmap, commander), the emotion (ambient, meta, accumulator,
// hold) and the refractory state of the methods. Events of one project never
// touch another project's scope.
//
// Only the priority scope presents (hotmemo, notify) and feeds the
// experience layer (session points, persona, adoption, labels). Every scope
// records (action_log, file sink, heatmap files) under its own projectId.
// Design: docs/RECEPTOR_PROJECT_SCOPE.md §5.2–§5.4.

import type { EmotionVector, FireSignal } from "./types.js";
import { ZERO_EMOTION } from "./types.js";
import { PathHeatmap } from "./sense/heatmap.js";
import { Commander } from "./sense/commander.js";
import { AmbientEstimator } from "./sense/ambient.js";
import { MetaNeuron } from "./sense/meta.js";
import { EmotionAccumulator, createHoldState, type HoldState } from "./sense/emotion.js";
import { createPassiveState, type PassiveState } from "./dispatch/passive.js";
import { createNormalizerState, type NormalizerState } from "./ingest/normalizer.js";
import { createKeypointTrack, type KeypointTrack } from "./record/action-logger.js";
import type { RecentFailure } from "./record/future-probe.js";

export class ReceptorScope {
  readonly heatmap = new PathHeatmap();
  readonly commander = new Commander();
  readonly ambient = new AmbientEstimator();
  readonly metaNeuron = new MetaNeuron();
  readonly accumulator = new EmotionAccumulator();
  readonly hold: HoldState = createHoldState();
  readonly passive: PassiveState = createPassiveState();
  readonly normalizer: NormalizerState = createNormalizerState();
  readonly keypoints: KeypointTrack = createKeypointTrack();

  /** Events that passed normalize() (what the emotion engine saw). */
  eventCount = 0;
  lastEmotion: EmotionVector = { ...ZERO_EMOTION };
  lastSignals: FireSignal[] = [];
  /**
   * The latest tool failure, for failure recall (C29). Memory only: never
   * recorded, never sent out. The future probe takes it once.
   */
  lastFailure: RecentFailure | null = null;
  /** Wall clock of the last event or turn routed here. Drives expiry. */
  lastSeenAt: number;
  lastHeatmapFlush = 0;

  constructor(readonly projectId: string, now: number = Date.now()) {
    this.lastSeenAt = now;
  }
}

function envInt(name: string, fallback: number): number {
  const v = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Provisional values (2026-12-11, user): revisit with C1's per-project counts. */
export const SCOPE_IDLE_MS = envInt("ENGRAM_RECEPTOR_SCOPE_IDLE_MS", 30 * 60_000);
export const SCOPE_MAX = envInt("ENGRAM_RECEPTOR_SCOPE_MAX", 8);

export interface ScopeTableOptions {
  idleMs?: number;
  max?: number;
  /** Called with a fresh scope before it is used (e.g. to apply the persona). */
  onCreate?: (scope: ReceptorScope) => void;
  /** Called before a scope is dropped, to write out what it should leave behind. */
  onDrop?: (scope: ReceptorScope) => void;
}

/**
 * The scopes alive at one time. A scope is created by its project's first
 * event and dropped after idleMs without one, or, when the table is full,
 * the one unused longest. The priority scope is never dropped.
 */
export class ScopeTable {
  private readonly scopes = new Map<string, ReceptorScope>();
  private readonly idleMs: number;
  private readonly max: number;
  private priorityId: string;

  constructor(priorityId: string, private readonly opts: ScopeTableOptions = {}) {
    this.priorityId = priorityId;
    this.idleMs = opts.idleMs ?? SCOPE_IDLE_MS;
    this.max = Math.max(1, opts.max ?? SCOPE_MAX);
  }

  get priority(): string {
    return this.priorityId;
  }

  /**
   * Change the priority project. The old priority's scope stays and may now
   * expire; the new one is created on demand.
   */
  setPriority(projectId: string): void {
    this.priorityId = projectId;
  }

  isPriority(projectId: string): boolean {
    return projectId === this.priorityId;
  }

  /** The scope of a project, created if missing. Marks it seen at `now`. */
  touch(projectId: string, now: number = Date.now()): ReceptorScope {
    let scope = this.scopes.get(projectId);
    if (!scope) {
      this.expire(now);
      while (this.scopes.size >= this.max && this.dropOldest()) { /* until there is room */ }
      scope = new ReceptorScope(projectId, now);
      this.opts.onCreate?.(scope);
      this.scopes.set(projectId, scope);
    }
    scope.lastSeenAt = now;
    return scope;
  }

  /** The priority scope, created if missing, without marking it seen. */
  priorityScope(): ReceptorScope {
    const existing = this.scopes.get(this.priorityId);
    if (existing) return existing;
    const scope = new ReceptorScope(this.priorityId);
    this.opts.onCreate?.(scope);
    this.scopes.set(this.priorityId, scope);
    return scope;
  }

  get(projectId: string): ReceptorScope | undefined {
    return this.scopes.get(projectId);
  }

  /** Scopes, most recently seen first. */
  list(): ReceptorScope[] {
    return [...this.scopes.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /** Drop scopes idle longer than idleMs (never the priority). Returns how many. */
  expire(now: number = Date.now()): number {
    let n = 0;
    for (const scope of [...this.scopes.values()]) {
      if (this.isPriority(scope.projectId)) continue;
      if (now - scope.lastSeenAt > this.idleMs) {
        this.drop(scope);
        n++;
      }
    }
    return n;
  }

  /** Drop every scope (watch stop), each through onDrop. */
  clear(): void {
    for (const scope of [...this.scopes.values()]) this.drop(scope);
  }

  private dropOldest(): boolean {
    let oldest: ReceptorScope | undefined;
    for (const scope of this.scopes.values()) {
      if (this.isPriority(scope.projectId)) continue;
      if (!oldest || scope.lastSeenAt < oldest.lastSeenAt) oldest = scope;
    }
    if (!oldest) return false;
    this.drop(oldest);
    return true;
  }

  private drop(scope: ReceptorScope): void {
    try {
      this.opts.onDrop?.(scope);
    } catch (err) {
      console.error(`[receptor] scope drop error (${scope.projectId}):`, err);
    }
    this.scopes.delete(scope.projectId);
  }
}
