// ============================================================
// Receptor — Entry point
// ============================================================
// Loosely coupled module within engram MCP.
// Manages watch state, delegates to normalizer → commander/heatmap → emotion.
// Three-layer neuron model: A (flow gate) + B (emotion) + C (meta).
// engram index.ts imports only this file.

import type { ReceptorState, EmotionVector, EmotionAxis, FireSignal, AgentState, PatternKind } from "./types.js";
import { ZERO_EMOTION } from "./types.js";
import { normalize, type RawHookEvent } from "./ingest/normalizer.js";
import type { PathHeatmap } from "./sense/heatmap.js";
import {
  computeImpulse, generateSignals, resetHoldState,
  formatSignals, getHoldSummary,
} from "./sense/emotion.js";
import { ReceptorScope, ScopeTable, SCOPE_IDLE_MS, SCOPE_MAX } from "./scope.js";
import { detectProjectId, normalizeProjectId } from "../project-id.js";
import { UNKNOWN_PROJECT } from "./ingest/project-tally.js";
import { recordForLabel, recordDirectives, sampleForLabel, clearLabelSampler } from "./record/labels.js";
import { matchDirectives } from "./ingest/intent.js";
import {
  onDispatch, onFireSignals, formatRecommendations, drainRecommendations, drainRecommendationsDcp, drainAutoQueue,
  type ScoredMethod,
} from "./dispatch/passive.js";
import { detectStaleness } from "../pre-neuron/staleness-detector.js";
import { formatPreNeuronStatus, formatPreNeuronDcp, skipPreNeuronAlerts } from "../pre-neuron/index.js";
import { stopReceptorHttp } from "./ingest/http.js";
import { loadSavedWatch, saveWatch } from "./watch-resume.js";
import { applyLearnedDelta } from "./sense/learn.js";
import { effectiveDelta } from "./sense/delta.js";
import { buildPackage, savePackage, loadPackage } from "./experience/experience-package.js";
import { observeEvent as observeAdoption, closeAdoption, clearAdoption, setDeliveryCarrier } from "./record/adoption.js";
import {
  openPriorUptake, observePriorUptake, closePriorUptake, clearPriorUptake, markPriorBlockDelivered,
  priorUptakeProgress, notePriorCarrier, PRIOR_UPTAKE_WINDOW,
} from "./record/prior-uptake.js";

// ---- Watch state (process-wide) ----
// Everything learned from events lives in per-project scopes (scope.ts).

let _watching = false;
let _startedAt: number | null = null;
let _eventCount = 0;
let _priorResult: PriorResult | null = null;
/** Persona read at watch start; applied to every scope as it is created (§6: one persona). */
let _priorPersona: import("./experience/persona-prior.js").ReadPriorResult | null = null;
let _learnMode = false;
let _personaMode = false;
let _priorBlockMode = false;
/** A default start's Prior Block, waiting for the priority project's next presentation (C34). */
let _pendingPriorBlock: string | null = null;
/** Where this watch's Prior Block went, for status; null when priorBlock is off. */
let _priorBlockFate: {
  kind: "none" | "reply" | "pending" | "delivered" | "dropped"; at: number;
  why?: string; via?: PriorDelivery;
} | null = null;
/** Claude Code cuts a hook's stdout off above 10,000 characters; room is left for the marker line. */
const PRIOR_BLOCK_HELD_MAX_CHARS = 9_500;
/** What carried a pending Prior Block: an engram response (C34) or a user prompt's hook (C37). */
export type PriorDelivery = "engram" | "prompt";

export interface WatchOptions {
  learn?: boolean;
  persona?: boolean;
  priorBlock?: boolean;
}

// ---- Priority project and scopes ----
// Stage a (docs/RECEPTOR_PROJECT_SCOPE.md §5.4): the priority project is this
// instance's own (ctx.defaultProjectId, set by engram's index.ts). Only its
// scope presents; every scope records.

function defaultPriority(): string {
  const env = process.env.ENGRAM_PROJECT_ID;
  return env ? normalizeProjectId(env) : detectProjectId();
}

const _scopes = new ScopeTable(defaultPriority(), {
  onCreate: (scope) => {
    scope.heatmap.setExpireHandler((vectors) => writeIndexVectors(scope.projectId, vectors));
    if (_priorPersona) applyPriorPersona(_priorPersona, scope.ambient);
  },
  onDrop: (scope) => {
    if (scope.heatmap.totalHits > 0) flushHeatmap(scope);
  },
});

/** When the priority project last had an event or turn, or was chosen (C40). */
let _prioritySeenAt = Date.now();
let _prioritySavedAt = 0;
/** The last move the receptor made by itself, for status. */
let _priorityMoved: { from: string; to: string; at: number } | null = null;
/** How stale the saved prioritySeenAt may be: the file is not written per event. */
const PRIORITY_SEEN_SAVE_MS = 60_000;

/** Set the project whose scope presents. Called once at startup. */
export function setPriorityProject(projectId: string | undefined): void {
  if (!projectId) return;
  _scopes.setPriority(normalizeProjectId(projectId));
  _prioritySeenAt = Date.now();
  _prioritySavedAt = 0; // the new priority's first activity is written at once
}

/** Activity of a project; only the priority project's keeps the priority where it is. */
function markPrioritySeen(projectId: string): void {
  if (!_scopes.isPriority(projectId)) return;
  _prioritySeenAt = Date.now();
  if (_prioritySeenAt - _prioritySavedAt < PRIORITY_SEEN_SAVE_MS) return;
  _prioritySavedAt = _prioritySeenAt;
  if (loadSavedWatch()?.priority === _scopes.priority) saveWatch({ prioritySeenAt: _prioritySeenAt });
}

/**
 * The user prompted another project while the priority project had been quiet
 * for as long as a scope lives: the priority follows the user there (C40).
 * Nothing else moves it by itself, so parallel work does not flip it.
 */
function followPrompt(projectId: string): void {
  if (projectId === UNKNOWN_PROJECT || _scopes.isPriority(projectId)) return;
  if (Date.now() - _prioritySeenAt < SCOPE_IDLE_MS) return;
  const from = _scopes.priority;
  switchPriority(projectId);
  saveWatch({ priority: _scopes.priority, prioritySeenAt: _prioritySeenAt });
  _priorityMoved = { from, to: _scopes.priority, at: _prioritySeenAt };
  console.error(`[receptor] priority moved: ${from} → ${_scopes.priority} (${from} was idle)`);
}

export function getPriorityProject(): string {
  return _scopes.priority;
}

/**
 * Make another project the priority (stage b, §5.4). What belongs to the old
 * priority's presentation is closed: open adoption windows, queued
 * recommendations, the subsystem FIFO, unseen pre-neuron alerts and the label
 * window. The old scope stays and may expire; the new one is created on demand.
 */
export function switchPriority(projectId: string): string {
  const id = normalizeProjectId(projectId);
  const old = _scopes.priority;
  if (id === old) return `Priority: ${id} (unchanged)`;
  closeAdoption("priority switched");
  clearAdoption();
  closePriorUptake("priority switched");
  dropPendingPriorBlock("priority switched"); // it was about the old priority's last session
  drainRecommendations();
  clearSubsystem();
  skipPreNeuronAlerts();
  clearLabelSampler();
  setPriorityProject(id);
  return `Priority: ${old} → ${id}`;
}

type PresentationRow = [string, string, string, string];

/**
 * Hand out a pending Prior Block, once, to a caller of the priority project
 * that is going to show it; the uptake window opens here. A prompt delivery
 * passes the hook's session, which is the only one the window will count (C36);
 * an engram delivery learns it from the carrying call's hook event.
 */
export function takePriorBlock(projectId: string | undefined, via: PriorDelivery, session?: string): string | null {
  if (!_pendingPriorBlock || !projectId) return null;
  const id = normalizeProjectId(projectId);
  if (id !== _scopes.priority || id === UNKNOWN_PROJECT) return null;
  const block = _pendingPriorBlock;
  _pendingPriorBlock = null;
  _priorBlockFate = { kind: "delivered", at: Date.now(), via };
  markPriorBlockDelivered(via === "prompt" ? { session } : { carrier: "engram" });
  return block;
}

/**
 * Drain what the receptor shows to the agent (hotmemo layers 5–7) for one
 * engram instance. Only an instance of the priority project gets anything:
 * the first one to ask consumes it (C3 decision, 2026-12-11).
 * carrierObserved: false when the carrying tool call is not a memory event
 * (engram_status), which adoption needs to know.
 */
export function drainPresentation(projectId: string | undefined, carrierObserved: boolean): PresentationRow[] {
  if (!projectId) return [];
  const id = normalizeProjectId(projectId);
  if (id !== _scopes.priority || id === UNKNOWN_PROJECT) return [];
  setDeliveryCarrier(carrierObserved);
  const block = takePriorBlock(id, "engram");
  const prior: PresentationRow[] = block ? [["receptor", "prior", "block", block]] : [];
  return [
    ...prior,
    ...drainRecommendationsDcp(),
    ...formatSubsystemDcp(),
    ...formatPreNeuronDcp(),
  ];
}

export interface WatchCommand {
  action?: "start" | "stop" | "status";
  learn?: boolean;
  persona?: boolean;
  priorBlock?: boolean;
  /** Project to make the priority, already resolved by the caller. */
  priority?: string;
}

/** engram_watch on the primary, local or forwarded from a secondary over HTTP. */
export function runWatchCommand(cmd: WatchCommand): string {
  const parts: string[] = [];
  if (cmd.priority) {
    parts.push(switchPriority(cmd.priority));
    _prioritySeenAt = Date.now(); // naming the current one again renews it
    saveWatch({ priority: _scopes.priority, prioritySeenAt: _prioritySeenAt });
  }
  if (cmd.action === "start" || cmd.action === "stop") {
    const isStart = cmd.action === "start";
    const opts = isStart ? { learn: cmd.learn, persona: cmd.persona, priorBlock: cmd.priorBlock } : undefined;
    // A start while watching changes nothing, so it saves nothing either
    const takesEffect = isStart && !_watching;
    parts.push(setWatch(isStart, opts).message);
    if (takesEffect) {
      _prioritySeenAt = Date.now();
      saveWatch({
        learn: !!cmd.learn, persona: !!cmd.persona, priorBlock: !!cmd.priorBlock,
        priority: _scopes.priority, prioritySeenAt: _prioritySeenAt,
      });
    }
    return parts.join("\n");
  }
  parts.push(formatState());
  return parts.join("\n\n");
}

/** The priority scope: what status, swapLens and the experience layer read. */
function primaryScope(): ReceptorScope {
  return _scopes.priorityScope();
}

/** Inspection (tests, status): a scope's emotion, signals, event count and top paths. */
export function getScopeState(projectId: string): {
  eventCount: number; emotion: EmotionVector; signals: FireSignal[]; topPaths: string[];
  baseline: Record<EmotionAxis, number> | null;
} | null {
  const scope = _scopes.get(projectId);
  if (!scope) return null;
  return {
    eventCount: scope.eventCount,
    emotion: { ...scope.lastEmotion },
    signals: [...scope.lastSignals],
    topPaths: scope.heatmap.topPaths(10).map(p => p.path),
    baseline: scope.ambient.observedBaseline(),
  };
}

/** Projects with a live scope, most recently seen first. */
export function listScopes(): string[] {
  return _scopes.list().map(s => s.projectId);
}

// ---- Signal listeners (connection targets register here) ----
// Listeners hear the priority scope only: they are a presentation path.

type SignalListener = (signals: FireSignal[]) => void;
const _listeners: SignalListener[] = [];

export function onSignal(listener: SignalListener): void {
  _listeners.push(listener);
}

// ---- Passive receptor (interpretation layer) ----
// Called per scope from ingestEvent(). Human-label sampling (§7) keeps the
// window behind agent-visible dispatches; passive.ts calls dispatch listeners
// for the presenting scope only, which is the priority scope.
onDispatch((fired) => sampleForLabel(fired, primaryScope().lastSignals));

// Re-export passive receptor API for hotmemo integration
export { formatRecommendations, drainRecommendations, drainRecommendationsDcp, drainAutoQueue };

// Re-export DCP formatters for hotmemo
export { formatSubsystemDcp };

// ---- Method executor (via service registry) ----

export interface ExecutorContext {
  topPaths: string[];
  emotion: EmotionVector;
  agentState: AgentState;
  /** Project of the scope whose fire queued the method. Records carry it. */
  projectId: string;
  /** false: the scope presents nothing; routeOutput drops presentation targets. */
  present: boolean;
  pattern: PatternKind;
  entropy: number;
  /** The scope's latest tool failure, handed over once (memory only, C29). */
  takeFailure?: () => RecentFailure | null;
}

// Re-export registry API so callers can register executors via receptor/index
export { registerExecutor, registeredTools } from "./dispatch/registry.js";
export { loadExternalServices } from "./dispatch/service-loader.js";
export { routeOutput, registerSink } from "./dispatch/output-router.js";
export {
  formatSubsystemResults, allSubsystemResults, subsystemCount, clearSubsystem,
} from "./dispatch/subsystem-fifo.js";
import { registerExecutor as _regExec, resolveAndExecute } from "./dispatch/registry.js";
import { routeOutput as _routeOut, type OutputConfig } from "./dispatch/output-router.js";
import { formatSubsystemResults as _fmtSub, formatSubsystemDcp, clearSubsystem } from "./dispatch/subsystem-fifo.js";
import { recordAction, clearActionLogger, type ActionSnapshot } from "./record/action-logger.js";
import { runProbe, buildEnrichedCentroid, formatResults, clearFutureProbe, type ProbeContext, type RecentFailure } from "./record/future-probe.js";
import { failureText } from "./record/failure-recall.js";
import { exportEnrichedCentroid, exportPersona, setProjectMeta, getProjectMeta, buildProjectMeta } from "./experience/sphere-shaper.js";
import projectMetaFile from "./experience/project-meta.json" with { type: "json" };
import {
  captureSnapshot as personaCaptureSnapshot,
  finalizeSession as personaFinalizeSession,
  clearPersonaState, snapshotCount as personaSnapshotCount,
  getSnapshots as personaGetSnapshots,
} from "./experience/persona-snapshot.js";
import {
  loadPrior, readPriorPersona, applyPriorPersona, applyLens, validatePersonaCompat,
  loadSessionPoints, loadWeightSnapshot, summarizeSessionArc, summarizeWeights,
  loadHeatmapSnapshot, loadCommanderCounts, saveCommanderCounts,
  buildPriorBlock, formatPriorBlock, fitPriorBlock,
  type PriorResult, type SwapResult, type CompatResult,
} from "./experience/persona-prior.js";
import {
  updateWorkTime, recordSessionPoints, clearSessionPoints, stopSessionPoints,
  sessionPointCount, setLastPushNodeId, getWorkTimeMs,
  recordEngramWeights, weightEntryCount, flushWeightSnapshot, getDebugSnapshot,
} from "./experience/session-point.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { RECEPTOR_OUTPUT_DIR } from "./data-dir.js";
import { formatProjectTally } from "./ingest/project-tally.js";

// ---- Load project metadata for Sphere Facade routing ----
// Imported (not read with fs) so tsc copies the JSON into dist/.

setProjectMeta(buildProjectMeta(projectMetaFile, process.env.ENGRAM_FACADE_URL));

// ---- Heatmap sink (periodic file snapshot) ----
// Writes topPaths to receptor-output/heatmap.json every HEATMAP_FLUSH_INTERVAL events.
// Overwrite (not append) — always reflects current session state.

const HEATMAP_FLUSH_MIN_MS = 300_000; // minimum 5min between flushes
const _heatmapSinkDir = RECEPTOR_OUTPUT_DIR;

/**
 * heatmap.json is the priority project's: persona-prior reads it for the next
 * session's Prior Block. Other projects write heatmap-<projectId>.json.
 */
function heatmapSinkPath(scope: ReceptorScope): string {
  if (_scopes.isPriority(scope.projectId)) return path.join(_heatmapSinkDir, "heatmap.json");
  const safe = scope.projectId.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(_heatmapSinkDir, `heatmap-${safe}.json`);
}

function flushHeatmap(scope: ReceptorScope): void {
  const heatmap = scope.heatmap;
  try {
    const snapshot = heatmap.snapshot(15);
    fs.mkdirSync(_heatmapSinkDir, { recursive: true });
    fs.writeFileSync(heatmapSinkPath(scope), JSON.stringify(snapshot, null, 2) + "\n");
  } catch (err) {
    console.error("[receptor] heatmap sink error:", err);
  }

  // Run metabolism: expire old HeatNodes → Index Vectors
  try {
    const expired = heatmap.runMetabolism();
    if (expired > 0) {
      console.error(`[receptor] metabolism: ${expired} nodes expired → index vectors`);
    }
  } catch (err) {
    console.error("[receptor] metabolism error:", err);
  }
}

// ---- Index Vector expire handler (sink integration) ----
// Writes expired Index Vectors to receptor-output/index-vectors.jsonl for sink pickup.
// Vectors with trapCount > 0 are candidates for engram push (cross-session memory).

const _indexVectorSinkPath = path.join(_heatmapSinkDir, "index-vectors.jsonl");

/** Expire handler of every scope's heatmap: each vector carries its project. */
function writeIndexVectors(projectId: string, vectors: { trapCount: number }[]): void {
  try {
    fs.mkdirSync(_heatmapSinkDir, { recursive: true });
    const lines = vectors.map((v) => JSON.stringify({ ...v, projectId })).join("\n") + "\n";
    fs.appendFileSync(_indexVectorSinkPath, lines);
    const trapped = vectors.filter((v) => v.trapCount > 0);
    if (trapped.length > 0) {
      console.error(`[receptor] ${trapped.length} trap vectors written to sink (engram push candidates)`);
    }
  } catch (err) {
    console.error("[receptor] index vector sink error:", err);
  }
}

// ---- Internal executor: path_suggest ----
// Reads heatmap directly (no external dependency). Output via routeOutput.

_regExec("path_suggest", {
  type: "internal",
  handler: async (method, context) => {
    const top = _scopes.get(context.projectId)?.heatmap.topPaths(10) ?? [];
    if (top.length === 0) return;

    const raw = JSON.stringify(top);
    _routeOut({
      methodId: method.id,
      toolName: "path_suggest",
      agentState: context.agentState,
      raw,
      output: method.action.output as OutputConfig | undefined,
      projectId: context.projectId,
      present: context.present,
    });
    console.error(`[receptor] path_suggest: ${top.length} paths`);
  },
});

// ---- Internal executor: action_logger ----
// Records behavioral keypoints (state transitions, entropy spikes) to Qdrant action_log.

_regExec("action_logger", {
  type: "internal",
  handler: async (_method, context) => {
    const meta = getProjectMeta();
    const snap: ActionSnapshot = {
      topPaths: context.topPaths,
      emotion: context.emotion,
      agentState: context.agentState,
      pattern: context.pattern,
      entropy: context.entropy,
      techStack: meta?.techStack,
      projectId: context.projectId,
    };
    // Transitions are per project; a dropped scope starts its track afresh.
    const track = _scopes.get(context.projectId)?.keypoints;
    await recordAction(snap, track);
  },
});

// ---- Internal executor: future_probe ----
// Knowledge supply: what the latest failure recalls (C29), then what lies
// near the recent behaviour centroid.

_regExec("future_probe", {
  type: "internal",
  handler: async (method, context) => {
    const probeCtx: ProbeContext = {
      topPaths: context.topPaths,
      emotion: context.emotion,
      agentState: context.agentState,
      entropy: context.entropy,
      projectId: context.projectId,
    };

    const results = await runProbe(probeCtx, context.takeFailure?.() ?? null);
    if (results.length === 0) return;

    const raw = formatResults(results);
    _routeOut({
      methodId: method.id,
      toolName: "future_probe",
      agentState: context.agentState,
      raw,
      output: method.action.output as OutputConfig | undefined,
      projectId: context.projectId,
      present: context.present,
    });
    console.error(`[receptor] future_probe: ${results.length} results (${results.map(r => r.source).join(",")})`);

    // Sphere data shaping: enrich centroid → anonymize → write to sphere-ready.jsonl
    buildEnrichedCentroid(probeCtx).then(enriched => {
      if (enriched) {
        exportEnrichedCentroid(enriched);
      }
    }).catch(err => {
      console.error("[receptor] sphere shaping error:", err);
    });
  },
});

/** Format subsystem FIFO for hotmemo Layer 7. Shows newest 3 entries. */
export function formatSubsystemForHotmemo(): string {
  const body = _fmtSub(3);
  if (!body) return "";
  return `[subsystem]\n${body}`;
}

/** Drain auto queue and dispatch via registry. Non-blocking (fire-and-forget). */
function executeAutoQueue(scope: ReceptorScope, present: boolean): void {
  const queue = drainAutoQueue();
  if (queue.length === 0) return;

  const context: ExecutorContext = {
    topPaths: scope.heatmap.topPaths(5).map(p => p.path),
    emotion: { ...scope.lastEmotion },
    agentState: scope.metaNeuron.state,
    projectId: scope.projectId,
    present,
    pattern: scope.commander.shortSnapshot().pattern,
    entropy: scope.heatmap.entropy(),
    takeFailure: () => {
      const f = scope.lastFailure;
      scope.lastFailure = null;
      return f;
    },
  };

  for (const method of queue) {
    resolveAndExecute(method, context).catch(err => {
      console.error(`[receptor] executor error (${method.id}):`, err);
    });
  }
}

// ---- Turn tracking ----

/**
 * Record a turn boundary event from UserPromptSubmit / Stop hooks, in the
 * scope of its project (the priority project when not given).
 */
export function recordTurn(type: "user" | "agent", projectId?: string): void {
  if (!_watching) return;
  const id = projectId ?? _scopes.priority;
  if (type === "user") followPrompt(id); // before the Prior Block is handed out
  markPrioritySeen(id);
  _scopes.touch(id).commander.recordTurn(type);
}

// ---- Lens swap API ----

/** Validate a persona's compatibility without applying it. */
export function validateLens(persona: import("./experience/persona-snapshot.js").Persona): CompatResult {
  return validatePersonaCompat(persona);
}

/**
 * Swap the current lens mid-session. Clean swap — resets emotion state,
 * re-seeds from new persona. No blending.
 * Returns SwapResult with applied status and any warnings.
 */
export function swapLens(persona: import("./experience/persona-snapshot.js").Persona): SwapResult {
  if (!_watching) {
    return { applied: false, reason: "Receptor not watching" };
  }

  // Clean swap: reset emotion state of the priority scope (the one presenting)
  const scope = primaryScope();
  scope.accumulator.clear();
  scope.ambient.clear();
  scope.lastEmotion = { ...ZERO_EMOTION };
  scope.lastSignals = [];
  resetHoldState(scope.hold);

  // Apply new lens
  const result = applyLens(persona, scope.ambient);

  if (result.applied) {
    _priorResult = {
      applied: true,
      source: "lens-swap",
      dominantAxis: result.dominantAxis,
      dominantState: result.dominantState,
    };
  }

  return result;
}

// Re-export types for external callers
export type { SwapResult, CompatResult };

// Re-export session point API for engram push link tracking + weight recording + debug
export { setLastPushNodeId, getWorkTimeMs, recordEngramWeights, flushWeightSnapshot, getDebugSnapshot };

// ---- Public API ----

/**
 * Toggle watch mode. Returns new state. replyReachesAgent is false when the
 * message goes only to a log (the default start), so a Prior Block in it
 * would never be seen.
 */
export function setWatch(
  enabled: boolean, opts?: WatchOptions, replyReachesAgent = true,
): { watching: boolean; message: string } {
  if (enabled && !_watching) {
    _watching = true;
    _learnMode = opts?.learn ?? false;
    _personaMode = opts?.persona ?? false;
    _priorBlockMode = opts?.priorBlock ?? false;
    _startedAt = Date.now();
    _eventCount = 0;
    // Phase 1: Read all prior data BEFORE clear — files are truncated by clear*()
    // Only load if persona or priorBlock mode is enabled
    const wantPersona = _personaMode;
    const wantPrior = _priorBlockMode;
    const pkg = (wantPersona || wantPrior) ? loadPackage() : null;
    const priorPersona = wantPersona
      ? (pkg
        ? { persona: pkg.persona, source: "experience-package.json" } as import("./experience/persona-prior.js").ReadPriorResult
        : readPriorPersona())
      : { persona: null, source: "disabled" } as import("./experience/persona-prior.js").ReadPriorResult;
    const priorPoints = (wantPrior && !pkg) ? loadSessionPoints() : null;
    const priorWeights = (wantPrior && !pkg) ? loadWeightSnapshot() : null;
    const priorHotPaths = (wantPrior && !pkg) ? loadHeatmapSnapshot() : null;
    const priorMethodCounts = (wantPrior && !pkg) ? loadCommanderCounts() : null;
    // Read with or without priorBlock: uptake compares starts of both kinds (C22)
    const uptakeHotPaths = priorHotPaths ?? loadHeatmapSnapshot();

    // Phase 2: Clear all state + truncate JSONL files for new session.
    // Scopes left from an earlier watch are dropped without a flush: the
    // stop that ended it already flushed them.
    _priorPersona = null;
    _scopes.clear();
    clearSubsystem();
    clearActionLogger();
    clearFutureProbe();
    clearPersonaState();
    clearSessionPoints();
    clearAdoption();
    clearPriorUptake();
    clearLabelSampler();

    // Phase 3: Apply prior persona to the priority scope's fresh ambient,
    // and to every other scope as it is created (one persona, §6).
    _priorResult = applyPriorPersona(priorPersona, primaryScope().ambient);
    if (priorPersona.persona) _priorPersona = priorPersona;
    if (priorPoints) {
      _priorResult.sessionArc = summarizeSessionArc(priorPoints);
      console.error(
        `[persona-prior] session arc: ${_priorResult.sessionArc.pointCount} points, ` +
        `${Math.round(_priorResult.sessionArc.durationMs / 1000)}s, ` +
        `peak=${_priorResult.sessionArc.peakSignal}(${_priorResult.sessionArc.peakIntensity?.toFixed(2)}), ` +
        `valence=${_priorResult.sessionArc.valenceBalance.toFixed(2)}`
      );
    }
    if (priorWeights) {
      _priorResult.weightSummary = summarizeWeights(priorWeights);
      const topSummaries = _priorResult.weightSummary.topNodes
        .map(n => `${n.summary}(w=${n.weight.toFixed(1)})`)
        .join(", ");
      console.error(
        `[persona-prior] knowledge: ${_priorResult.weightSummary.nodeCount} nodes referenced. top: ${topSummaries}`
      );
    }

    // Build Prior Block (AI Native Format) for agent consumption
    // Only if priorBlock mode is enabled
    let priorBlockMsg = "";
    // A block held for later may go out through the prompt hook, so it has to fit there
    const format = (block: Parameters<typeof formatPriorBlock>[0]) =>
      formatPriorBlock(replyReachesAgent ? block : fitPriorBlock(block, PRIOR_BLOCK_HELD_MAX_CHARS));
    if (wantPrior && pkg) {
      if (pkg.priorBlock && pkg.priorBlock.length > 0) {
        const arcCount = pkg.priorBlock.filter(e => Array.isArray(e) && e[0] === "A").length;
        // Cast: Package stores PriorBlock as unknown[][] for serialization; formatPriorBlock expects the internal type
        priorBlockMsg = `\n${format(pkg.priorBlock as Parameters<typeof formatPriorBlock>[0])}`;
        console.error(`[experience-package] prior block loaded: ${arcCount} arc points`);
      }
    } else if (wantPrior && priorPoints) {
      const block = buildPriorBlock(priorPoints, priorWeights, _priorResult, {
        hotPaths: priorHotPaths ?? undefined,
        methodCounts: priorMethodCounts ?? undefined,
      });
      if (block) {
        const arcCount = block.filter(e => Array.isArray(e) && e[0] === "A").length;
        priorBlockMsg = `\n${format(block)}`;
        console.error(`[persona-prior] prior block: ${arcCount} arc points`);
      }
    }

    // The default start's reply goes to stderr, not to an agent (C33): the
    // block waits for the priority project's next prompt (C37) or presentation
    // (C34), and the uptake window opens when it is delivered.
    _pendingPriorBlock = null;
    const pending = !replyReachesAgent && priorBlockMsg !== "";
    if (pending) _pendingPriorBlock = priorBlockMsg.trim();
    _priorBlockFate = !wantPrior ? null
      : { kind: priorBlockMsg === "" ? "none" : pending ? "pending" : "reply", at: Date.now() };
    if (!replyReachesAgent) priorBlockMsg = "";
    // A block in this reply went to whoever called start: its hook event names them (C36)
    openPriorUptake({ priorBlock: wantPrior, injected: priorBlockMsg !== "", pending, carrier: "watch" }, uptakeHotPaths);

    return { watching: true, message: `Receptor watch started.${priorBlockMsg}` };
  }
  if (!enabled && _watching) {
    // Capture session data BEFORE stop (files are still intact)
    const currentSessionPoints = loadSessionPoints();
    const currentWeights = loadWeightSnapshot();
    const primary = primaryScope();
    const currentHotPaths = primary.heatmap.topPaths(10);
    const currentMethodCounts = primary.commander.sessionSnapshot().counts;

    // Stop session point recording
    stopSessionPoints();
    closeAdoption();
    closePriorUptake();
    dropPendingPriorBlock("stopped");
    // Final heatmap flush of every scope before stop
    for (const scope of _scopes.list()) {
      if (scope.heatmap.totalHits > 0) flushHeatmap(scope);
    }
    // Save commander session counts for next session's Prior Block
    saveCommanderCounts(currentMethodCounts);
    const elapsed = _startedAt ? Math.round((Date.now() - _startedAt) / 1000) : 0;

    // Learn mode: auto-calibrate receptor sensitivity from session fire patterns
    let learnMsg = "";
    if (_learnMode) {
      const elapsedMs = _startedAt ? Date.now() - _startedAt : 0;
      const result = applyLearnedDelta(elapsedMs);
      if (result) learnMsg = ` ${result}`;
      _learnMode = false;
    }

    // Persona snapshot: finalize session and conditionally export
    let personaMsg = "";
    let finalizedPersona: import("./experience/persona-snapshot.js").Persona | null = null;
    if (_personaMode || _priorBlockMode) {
      try {
        const model = process.env.ENGRAM_MODEL || undefined;
        finalizedPersona = personaFinalizeSession(
          elapsed * 1000, effectiveDelta(), getProjectMeta() ?? undefined, model,
          primary.ambient.observedBaseline() ?? undefined,
        );
        if (finalizedPersona && _personaMode) {
          exportPersona(finalizedPersona).catch(e => console.error("[receptor] persona export error:", e));
          personaMsg = ` Persona exported (${personaSnapshotCount()} snapshots).`;
        }
      } catch (err) {
        console.error("[receptor] persona finalize error:", err);
      }
    }

    // Experience Package: unify Persona + Prior Block → local sink
    let pkgMsg = "";
    if ((_personaMode || _priorBlockMode) && finalizedPersona && currentSessionPoints) {
      try {
        const dummyPrior: PriorResult = {
          applied: true,
          source: "current-session",
          dominantAxis: finalizedPersona.emotionProfile.dominantAxis,
        };
        const block = buildPriorBlock(currentSessionPoints, currentWeights, dummyPrior, {
          hotPaths: currentHotPaths,
          methodCounts: currentMethodCounts,
        });
        if (block) {
          // Extract stateFlow and valenceBalance from Prior Block header
          const header = block.find(e => Array.isArray(e) && e[0] === "H") as unknown[] | undefined;
          const stateFlow = header ? String(header[8] ?? "") : "";
          const valenceBalance = header ? Number(header[2] ?? 0) : 0;
          // meanIntensity from footer stats
          const footer = block.find(e => Array.isArray(e) && e[0] === "F") as unknown[] | undefined;
          const stats = footer ? (footer[2] as number[]) : [];
          const meanIntensity = stats[4] ?? 0;

          const pkg = buildPackage(
            finalizedPersona,
            block,
            stateFlow,
            valenceBalance,
            meanIntensity,
            _scopes.priority,
          );
          savePackage(pkg);
          pkgMsg = ` Package saved.`;
        }
      } catch (err) {
        console.error("[receptor] experience package error:", err);
      }
    }

    const msg = `Receptor watch stopped. ${_eventCount} events recorded in ${elapsed}s.${personaMsg}${pkgMsg}${learnMsg}`;
    _watching = false;
    _startedAt = null;

    // HTTP server stays bound — port is released only on process exit.
    // ingestEvent() returns early when !_watching, so events are silently dropped
    // while stopped without affecting the discovery file or primary status.

    return { watching: false, message: msg };
  }
  return {
    watching: _watching,
    message: _watching ? "Already watching." : "Already stopped.",
  };
}

/**
 * Ingest a raw hook event into the scope of its project (the priority
 * project when not given). Called from the hook HTTP listener or internally.
 */
export function ingestEvent(raw: RawHookEvent, projectId?: string, sessionId?: string): void {
  if (!_watching) return;

  const scope = _scopes.touch(projectId ?? _scopes.priority);
  markPrioritySeen(scope.projectId);
  // Only the priority scope presents and feeds the experience layer
  // (directives, labels, adoption, session points, persona, pre-neuron).
  // "unknown" (no cwd) is never the priority unless it was set so.
  const present = _scopes.isPriority(scope.projectId) && scope.projectId !== UNKNOWN_PROJECT;

  // Directive terms are read before normalize(): short prompts ("stop",
  // "continue") fall under the length cutoff but are exactly the directives.
  if (present && raw.tool_name === "UserPromptSubmit" && raw.prompt_content) {
    recordDirectives(matchDirectives(raw.prompt_content));
  }

  // The tool call that carried a Prior Block names its recipient (C36). Some
  // carriers (engram_status, engram_watch) are not events, so ask before normalize.
  const carriedPrior = present && notePriorCarrier(raw.tool_name, sessionId);

  const event = normalize(raw, scope.normalizer);
  if (!event) return;

  // Failure recall (C29): keep the latest error text in this scope's memory
  // only. It is not part of the event, so no record or sink sees it.
  if (event.result === "failure" && raw.error_text) {
    const input = raw.tool_input ?? {};
    const command = String(input.command ?? input.pattern ?? input.file_path ?? "").slice(0, 200);
    scope.lastFailure = { text: failureText(raw.error_text), command, ts: event.ts };
  }

  _eventCount++;
  scope.eventCount++;
  const { heatmap, commander, ambient, metaNeuron, accumulator } = scope;

  // Track cumulative work time for SessionPoint recording
  if (present) updateWorkTime(event.ts);

  // Feed to subsystems
  // Dialogue input: skip heatmap and staleness (no file path involved)
  const isDialogue = event.action === "user_prompt";
  // A failed Read / Edit touched nothing — its path may not even exist
  const touchesPath = !isDialogue && event.result !== "failure";
  if (touchesPath) {
    heatmap.agentState = metaNeuron.state;
    heatmap.record(event);
  }
  commander.record(event);
  if (present) {
    observeAdoption(event, commander.shortSnapshot().pattern);
    observePriorUptake(event, sessionId, carriedPrior);
    recordForLabel(event);
  }

  // Pre-neuron monitor: staleness check (fire-and-forget, after record).
  // Its alerts go to hotmemo, so only the presenting scope runs it.
  if (present && touchesPath && event.path && (event.action === "file_read" || event.action === "file_edit")) {
    const normalizedPath = event.path.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
    detectStaleness(normalizedPath, heatmap);
  }

  // Compute impulse from this event (B neuron input)
  const shortSnap = commander.shortSnapshot();
  const sessionMeta = commander.metaStats();
  const impulse = computeImpulse(shortSnap, sessionMeta, event, heatmap);

  // Accumulate with time decay (stateful — all axes decay toward 0)
  scope.lastEmotion = accumulator.update(impulse, event.ts);

  // Update ambient baseline (EMA tracking)
  ambient.update(scope.lastEmotion, event.ts);

  // Heatmap shift → baseline reset (volumechange → recalibration)
  const shift = heatmap.detectShift();
  if (shift.shifted) {
    ambient.reset();
  }

  // Meta neuron C: derive state + adjust ambient field (before signal generation)
  // observe() records previous cycle's signals into FIFO; process() derives current state
  metaNeuron.observe(scope.lastSignals);
  metaNeuron.process(scope.lastEmotion, shortSnap.pattern, ambient, ambient.isSilenced);

  // Generate fire signals with dynamic thresholds + hold/release (B neuron output)
  // Signals carry full context: emotion vector + agentState + pattern
  const heldBack: FireSignal[] = [];
  scope.lastSignals = generateSignals(scope.lastEmotion, ambient, {
    agentState: metaNeuron.state,
    pattern: shortSnap.pattern,
  }, scope.hold, heldBack);
  const signals = scope.lastSignals;

  // Meta: flow disruption (spike during flow → push flow down). It reads the
  // spikes the gate held back: the gated list holds only flow_active, so
  // flow could never be pushed down while it fired (C31).
  const disruptions = metaNeuron.checkFlowDisruption(scope.lastEmotion, [...signals, ...heldBack]);
  for (const d of disruptions) {
    accumulator.disrupt(d.axis, d.delta);
  }
  if (disruptions.length > 0) {
    scope.lastEmotion = accumulator.values;
  }

  if (signals.length > 0) {
    if (present) {
      // Persona: capture snapshot on positive signals only (passive)
      personaCaptureSnapshot(signals, scope.lastEmotion, metaNeuron.state, shortSnap.pattern, ambient, heatmap.entropy());
      // SessionPoint: record ALL signals (good/bad/neutral) for experience trace.
      // learn reads these, so it counts the priority project's fires only (§6).
      recordSessionPoints(signals);
    }

    // Passive receptor: score methods with this scope's refractory state.
    // A scope that does not present drops notify methods and presentation targets.
    try {
      onFireSignals(signals, { state: scope.passive, present });
    } catch (err) {
      console.error("[receptor] passive error:", err);
    }

    // Notify listeners (connection targets): presentation only
    if (present) {
      for (const listener of _listeners) {
        try {
          listener(signals);
        } catch {
          // listeners must not crash receptor
        }
      }
    }

    // Method resolver: execute auto queue (fire-and-forget)
    executeAutoQueue(scope, present);
  }

  // Periodic heatmap flush to file (time-gated, not event-count)
  const now = Date.now();
  if (now - scope.lastHeatmapFlush >= HEATMAP_FLUSH_MIN_MS) {
    scope.lastHeatmapFlush = now;
    flushHeatmap(scope);
  }
}

/**
 * The default start, at launch and on takeover (C33): resume the options and
 * priority of the last explicit start, if any were saved; otherwise start
 * plain with this instance's own project as the priority.
 */
export function startDefaultWatch(): string {
  const saved = loadSavedWatch();
  if (!saved) return setWatch(true, undefined, false).message;
  if (saved.priority) {
    setPriorityProject(saved.priority);
    // A file from before C40 has no time; when it was written is the best known
    _prioritySeenAt = saved.prioritySeenAt ?? saved.savedAt;
  }
  const opts = { learn: saved.learn, persona: saved.persona, priorBlock: saved.priorBlock };
  const on = Object.entries(opts).filter(([, v]) => v).map(([k]) => k);
  // priorBlock stays on, so the next stop still writes the package, but the
  // block is not delivered: the reply is only logged
  const msg = setWatch(true, opts, false).message;
  return `${msg} (resumed: ${on.length ? on.join(", ") : "no options"}, priority ${_scopes.priority})`;
}

/** The options the current watch started with. */
export function getWatchOptions(): Required<WatchOptions> {
  return { learn: _learnMode, persona: _personaMode, priorBlock: _priorBlockMode };
}

/** A pending Prior Block will not be delivered any more. */
function dropPendingPriorBlock(why: string): void {
  if (_pendingPriorBlock) _priorBlockFate = { kind: "dropped", at: Date.now(), why };
  _pendingPriorBlock = null;
}

/** One status line on this watch's Prior Block and its uptake window, or "" when priorBlock is off. */
export function formatPriorBlockFate(): string {
  const f = _priorBlockFate;
  if (!f) return "";
  const at = new Date(f.at).toLocaleTimeString("ja-JP", { hour12: false });
  const progress = priorUptakeProgress();
  const uptake = !progress || progress.pending ? ""
    : progress.resolving ? " · finding out which session received it"
    : ` · uptake ${progress.seen}/${PRIOR_UPTAKE_WINDOW}`;
  switch (f.kind) {
    case "none": return "Prior Block: none (nothing from the previous session)";
    case "reply": return `Prior Block: in the start reply ${at}${uptake}`;
    case "pending": return `Prior Block: pending — goes with ${_scopes.priority}'s next prompt or engram response`;
    case "delivered": return `Prior Block: delivered ${at} ${f.via === "prompt" ? "with a prompt" : "in an engram response"}${uptake}`;
    case "dropped": return `Prior Block: dropped ${at} before delivery (${f.why})`;
  }
}

/** Get current receptor state (for engram_watch status). */
/** Watch state, with the emotion and signals of the priority scope. eventCount spans all scopes. */
export function getState(): ReceptorState {
  const scope = _scopes.get(_scopes.priority);
  return {
    watching: _watching,
    startedAt: _startedAt,
    eventCount: _eventCount,
    lastEmotion: scope ? { ...scope.lastEmotion } : { ...ZERO_EMOTION },
    signals: scope ? [...scope.lastSignals] : [],
  };
}

export function getPriorResult(): PriorResult | null {
  return _priorResult;
}

// ---- Formatting helpers ----

/** ASCII bar: ▓ filled, ░ empty. width = max chars for the bar portion. */
function bar(value: number, max: number, width = 10): string {
  const filled = Math.round((Math.min(value, max) / max) * width);
  return "▓".repeat(filled) + "░".repeat(width - filled);
}

/** Format elapsed time as human-readable. */
function fmtElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

/** Format action counts as compact mini-bar. */
function fmtCounts(snap: { counts: Record<string, number>; total: number }): string {
  const labels: [string, string][] = [
    ["file_read", "Rd"],
    ["file_edit", "Ed"],
    ["search", "Sr"],
    ["shell_exec", "Sh"],
    ["delegation", "Ag"],
    ["memory_read", "Mr"],
    ["memory_write", "Mw"],
    ["user_prompt", "Dl"],
  ];
  const parts: string[] = [];
  for (const [key, label] of labels) {
    const n = snap.counts[key] ?? 0;
    if (n > 0) parts.push(`${label}:${n}`);
  }
  return parts.length > 0 ? parts.join(" ") : "(empty)";
}

/** Render heatmap as indented tree (top branches only, max depth 3). */
function fmtHeatmapTree(hmap: PathHeatmap, maxLeaves = 5): string {
  const top = hmap.topPaths(maxLeaves);
  if (top.length === 0) return "";

  // Build a simple tree from flat paths
  interface TreeNode { count: number; children: Map<string, TreeNode> }
  const root: TreeNode = { count: 0, children: new Map() };

  for (const { path, count } of top) {
    const segs = path.split("/");
    let node = root;
    for (const seg of segs) {
      if (!node.children.has(seg)) {
        node.children.set(seg, { count: 0, children: new Map() });
      }
      node = node.children.get(seg)!;
    }
    node.count = count;
  }

  const lines: string[] = [];
  const renderNode = (node: TreeNode, prefix: string, depth: number): void => {
    const entries = [...node.children.entries()];
    for (let i = 0; i < entries.length; i++) {
      const [name, child] = entries[i];
      const isLast = i === entries.length - 1;
      const connector = isLast ? "└── " : "├── ";
      const countStr = child.count > 0 ? ` (${child.count})` : "";
      lines.push(`${prefix}${connector}${name}${countStr}`);
      if (child.children.size > 0 && depth < 3) {
        renderNode(child, prefix + (isLast ? "    " : "│   "), depth + 1);
      }
    }
  };
  renderNode(root, "    ", 0);
  return lines.join("\n");
}

/** Scope list: * marks the priority (the one presenting). */
function formatScopes(now: number = Date.now()): string[] {
  _scopes.expire(now);
  const scopes = _scopes.list();
  const width = Math.max(...scopes.map(s => s.projectId.length), 1);
  return [
    `Scopes: ${scopes.length}  (drop after ${Math.round(SCOPE_IDLE_MS / 60_000)}m idle, max ${SCOPE_MAX})`,
    ...scopes.map(s => {
      const mark = _scopes.isPriority(s.projectId) ? "*" : " ";
      const ago = fmtElapsed(Math.max(0, Math.round((now - s.lastSeenAt) / 1000)));
      return `  ${mark} ${s.projectId.padEnd(width)}  ${String(s.eventCount).padStart(5)} events  last ${ago} ago  ${s.metaNeuron.state}`;
    }),
  ];
}

/** Format state for MCP tool response — three-layer neuron monitor. */
export function formatState(): string {
  const state = getState();
  if (!state.watching) {
    return "Receptor: OFF\nUse engram_watch(action='start') to begin monitoring.\n\n" +
      formatProjectTally().join("\n");
  }

  const scope = primaryScope();
  const { commander, ambient, heatmap, metaNeuron } = scope;
  const elapsed = state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0;
  const shortSnap = commander.shortSnapshot();
  const mediumSnap = commander.mediumSnapshot();
  const rate = elapsed > 0 ? (state.eventCount / (elapsed / 60)).toFixed(1) : "0.0";

  // ---- Header ----
  const lines: string[] = [
    `Receptor: ON  ${fmtElapsed(elapsed)}  ${state.eventCount} events  ${rate}/min`,
    `Priority: ${scope.projectId}  (the sections below are its scope)`,
  ];
  if (_priorityMoved?.to === scope.projectId) {
    const at = new Date(_priorityMoved.at).toTimeString().slice(0, 8);
    lines.push(`  moved here ${at}: prompted while ${_priorityMoved.from} was idle`);
  }

  // ---- A: Flow gate (hard neuron) ----
  const flowThr = ambient.effectiveThreshold("flow");
  const flowVal = state.lastEmotion.flow;
  const flowFiring = scope.lastSignals.some(s => s.kind === "flow_active");
  const gateNote = flowFiring ? "ACTIVE — suppressing all"
    : flowVal >= flowThr ? "open (stuck: a run of failures is not flow)" : "open";
  lines.push("");
  lines.push(`[A] Flow gate: ${gateNote}`);
  lines.push(`    flow ${bar(flowVal, 1)} ${flowVal.toFixed(2)}  thr=${flowThr.toFixed(2)}`);

  // ---- B: Emotion engine (soft neuron) ----
  lines.push("");
  lines.push("[B] Emotion");

  const axes: EmotionAxis[] = ["frustration", "seeking", "confidence", "fatigue", "flow"];
  const holdSummary = getHoldSummary(scope.hold);

  for (const axis of axes) {
    const val = state.lastEmotion[axis];
    const thr = ambient.effectiveThreshold(axis);
    const base = ambient.baseline(axis);
    const field = ambient.fieldAdjustment[axis];

    // seeking uses absolute value for threshold comparison and bar display
    const displayVal = axis === "seeking" ? Math.abs(val) : val;
    const sign = axis === "seeking" ? (val >= 0 ? "+" : "-") : " ";

    let marker = "  ";
    if (displayVal >= thr) marker = "! ";       // firing
    else if (holdSummary[axis]) marker = "~ ";  // hold (pending release)

    const fieldStr = Math.abs(field) > 0.001 ? ` C:${field > 0 ? "+" : ""}${field.toFixed(2)}` : "";
    // Show threshold marker on the bar
    const thrPos = Math.round(Math.min(thr, 1) * 10);
    const barStr = bar(displayVal, 1);
    const barWithThr = barStr.substring(0, thrPos) + "|" + barStr.substring(thrPos + 1);
    const abbr = axis === "seeking" ? "SEEK" : axis.substring(0, 4).toUpperCase().padEnd(4);
    lines.push(`    ${marker}${abbr} ${barWithThr} ${sign}${displayVal.toFixed(2)}  base=${base.toFixed(2)}${fieldStr}`);
  }

  // Hold states
  const activeHolds = Object.entries(holdSummary);
  if (activeHolds.length > 0) {
    const holdStr = activeHolds.map(([k, v]) => `${k}(${v.pending}/${3})`).join(" ");
    lines.push(`    holds: ${holdStr}`);
  }

  // Signals
  lines.push(`    signals: ${formatSignals(state.signals)}`);

  // ---- C: Meta neuron ----
  lines.push("");
  const pSnaps = personaSnapshotCount();
  const spCount = sessionPointCount();
  const wCount = weightEntryCount();
  const personaStr = pSnaps > 0 ? `  persona:${pSnaps}` : "";
  const spStr = spCount > 0 ? `  sp:${spCount}` : "";
  const wStr = wCount > 0 ? `  ew:${wCount}` : "";
  lines.push(`[C] ${metaNeuron.format()}${personaStr}${spStr}${wStr}`);

  // Field adjustments from C (show only non-zero)
  const fieldParts: string[] = [];
  for (const axis of axes) {
    const f = ambient.fieldAdjustment[axis];
    if (Math.abs(f) > 0.001) {
      fieldParts.push(`${axis}:${f > 0 ? "+" : ""}${f.toFixed(2)}`);
    }
  }
  if (fieldParts.length > 0) {
    lines.push(`    field: ${fieldParts.join(" ")}`);
  }

  // ---- Commander: action breakdown ----
  lines.push("");
  const turnInfo5 = shortSnap.turns > 0 ? `  turns=${shortSnap.turns} t/t=${shortSnap.toolsPerTurn.toFixed(1)}` : "";
  const turnInfo30 = mediumSnap.turns > 0 ? `  turns=${mediumSnap.turns} t/t=${mediumSnap.toolsPerTurn.toFixed(1)}` : "";
  lines.push(`Pattern: ${shortSnap.pattern}(5m) ${mediumSnap.pattern}(30m)  bash_fail=${(shortSnap.bashFailRate * 100).toFixed(0)}%`);
  lines.push(`  5m:  [${fmtCounts(shortSnap)}] n=${shortSnap.total}${turnInfo5}`);
  if (mediumSnap.total !== shortSnap.total) {
    lines.push(`  30m: [${fmtCounts(mediumSnap)}] n=${mediumSnap.total}${turnInfo30}`);
  }

  // ---- Heatmap tree ----
  const tree = fmtHeatmapTree(heatmap, 5);
  if (tree) {
    lines.push("");
    lines.push(`Heatmap (${heatmap.totalHits} hits):`);
    lines.push(tree);
  }

  // ---- Prior persona and Prior Block ----
  const priorBlockLine = formatPriorBlockFate();
  if (_priorResult?.applied || priorBlockLine) lines.push("");
  if (_priorResult?.applied) {
    lines.push(`Prior: ${_priorResult.dominantAxis}/${_priorResult.dominantState} (${_priorResult.snapshotCount} snaps)`);
  }
  if (priorBlockLine) lines.push(priorBlockLine);

  // ---- Shadow Index / Pre-neuron ----
  const shadowStatus = heatmap.shadowIndexStatus();
  if (shadowStatus) {
    lines.push("");
    lines.push(shadowStatus);
  }
  const preNeuronStatus = formatPreNeuronStatus();
  if (preNeuronStatus) {
    lines.push("");
    lines.push(preNeuronStatus);
  }

  if (ambient.isSilenced) {
    lines.push("");
    lines.push("** silence gate active **");
  }

  // ---- Scopes (C2) and arrivals per project (C1) ----
  lines.push("");
  lines.push(...formatScopes());
  lines.push("");
  lines.push(...formatProjectTally());

  return lines.join("\n");
}