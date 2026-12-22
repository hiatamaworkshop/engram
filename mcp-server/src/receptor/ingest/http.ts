// ============================================================
// Receptor — HTTP Listener (hook event ingestion)
// ============================================================
// Lightweight HTTP server on localhost:RECEPTOR_PORT (default 3101).
// Receives PostToolUse / PostToolUseFailure hook payloads from Claude Code, extracts
// relevant fields, and feeds into ingestEvent().
//
// The hook script is a dumb pipe (cat | curl). All parsing is in hook-payload.ts.

import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { writeFileSync, unlinkSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ingestEvent, recordTurn, getState, getDebugSnapshot, flushWeightSnapshot, getPriorResult, drainPresentation, takePriorBlock, runWatchCommand, type WatchCommand } from "../index.js";
import { getSnapshots as personaGetSnapshots } from "../experience/persona-snapshot.js";
import { buildPriorBlock, formatPriorBlock, loadWeightSnapshot } from "../experience/persona-prior.js";
import type { SessionPointWithGap } from "../experience/persona-prior.js";
import { parseHookPayload } from "./hook-payload.js";
import { countEvent } from "./project-tally.js";

/** First line of a /turn reply that carries a Prior Block; engram-turn-hook.sh prints only such a reply. */
export const PRIOR_BLOCK_MARKER = "[engram:prior-block]";

const PREFERRED_PORT = parseInt(process.env.RECEPTOR_PORT ?? "3101", 10);
const DISCOVERY_DIR = join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".engram");
const DISCOVERY_FILE = join(DISCOVERY_DIR, `receptor.${process.pid}.port`);

let _server: Server | null = null;
let _boundPort: number | null = null;
let _isPrimary = false;

/** Whether this instance owns the receptor port (primary instance). */
export function isReceptorPrimary(): boolean {
  return _isPrimary;
}

/** Write the bound port to discovery file so hook scripts can find it. */
function writeDiscovery(port: number): boolean {
  try {
    mkdirSync(DISCOVERY_DIR, { recursive: true });
    writeFileSync(DISCOVERY_FILE, String(port), "utf-8");
    return true;
  } catch (err) {
    console.error(`[engram] Failed to write discovery file: ${(err as Error).message}`);
    return false;
  }
}

// ---- Discovery watch (primary only) ----
// Hooks remove a portfile when its connection is refused, and a user may
// delete ~/.engram by hand. The primary checks its own file and rewrites it
// so hooks find the receptor again without an MCP restart. Secondaries own
// no port and never write one.
const _checkMs = parseInt(process.env.ENGRAM_DISCOVERY_CHECK_MS ?? "", 10);
const DISCOVERY_CHECK_MS = Number.isFinite(_checkMs) && _checkMs > 0 ? _checkMs : 5000;
let _discoveryTimer: ReturnType<typeof setInterval> | null = null;

/** Rewrite this primary's discovery file if it is missing. Returns true if rewritten. */
export function ensureDiscovery(): boolean {
  if (!_isPrimary || _boundPort === null) return false;
  if (existsSync(DISCOVERY_FILE)) return false;
  if (!writeDiscovery(_boundPort)) return false;
  console.error(`[engram] Discovery file was missing — rewrote ${DISCOVERY_FILE}`);
  return true;
}

function startDiscoveryWatch(): void {
  if (_discoveryTimer) return;
  _discoveryTimer = setInterval(ensureDiscovery, DISCOVERY_CHECK_MS);
  _discoveryTimer.unref();
}

function stopDiscoveryWatch(): void {
  if (_discoveryTimer) {
    clearInterval(_discoveryTimer);
    _discoveryTimer = null;
  }
}

/** Port this instance listens on, or null when it is not primary. */
export function getReceptorPort(): number | null {
  return _boundPort;
}

/** Remove discovery file on shutdown. */
function removeDiscovery(): void {
  try {
    unlinkSync(DISCOVERY_FILE);
  } catch {
    // file may already be gone
  }
}

/** Remove discovery files whose PID is no longer alive. */
function cleanStaleDiscovery(): void {
  try {
    const files = readdirSync(DISCOVERY_DIR);
    for (const f of files) {
      const m = f.match(/^receptor\.(\d+)\.port$/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      if (pid === process.pid) continue; // skip self
      try {
        process.kill(pid, 0); // probe — throws if dead
      } catch {
        // PID is dead — remove stale file
        try {
          unlinkSync(join(DISCOVERY_DIR, f));
          console.error(`[engram] Cleaned stale discovery file: ${f}`);
        } catch { /* ignore */ }
      }
    }
  } catch {
    // DISCOVERY_DIR may not exist yet
  }
}

/** Probe whether something is actually listening on the given port. */
function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/debug", method: "GET", timeout: 1000 }, (res) => {
      // Only consider alive if we get a 200 with valid JSON body.
      // TIME_WAIT ghosts on Windows can sometimes accept connections briefly.
      if (res.statusCode !== 200) {
        res.resume();
        resolve(false);
        return;
      }
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk; });
      res.on("end", () => {
        try {
          JSON.parse(body);
          resolve(true);
        } catch {
          resolve(false);
        }
      });
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.end();
  });
}

// ---- HTTP request handler (extracted so it can be reused on retry) ----

function requestHandler(req: IncomingMessage, res: ServerResponse): void {
  // ---- GET debug endpoints (test/inspection) ----
  if (req.method === "GET") {
    res.setHeader("Content-Type", "application/json");

    // GET /presentation?projectId=..&carrier=0|1 — a secondary of the priority
    // project takes what the receptor shows (C3). The first caller consumes it.
    if (req.url?.startsWith("/presentation")) {
      const q = new URL(req.url, "http://127.0.0.1").searchParams;
      const rows = drainPresentation(q.get("projectId") ?? undefined, q.get("carrier") !== "0");
      res.writeHead(200);
      res.end(JSON.stringify({ rows }));
      return;
    }

    // GET /debug — full debug snapshot (session points, weights, persona snapshots, emotion)
    if (req.url === "/debug") {
      const sp = getDebugSnapshot();
      const persona = personaGetSnapshots();
      const state = getState();
      res.writeHead(200);
      res.end(JSON.stringify({
        receptor: {
          watching: state.watching,
          eventCount: state.eventCount,
          emotion: state.lastEmotion,
          signals: state.signals.map(s => ({ kind: s.kind, intensity: s.intensity })),
        },
        sessionPoints: sp.sessionPoints,
        weightEntries: sp.weightEntries,
        personaSnapshots: persona,
        priorResult: getPriorResult(),
        meta: {
          workTimeMs: sp.workTimeMs,
          sessionActive: sp.sessionActive,
          recentFires: sp.recentFires,
        },
      }, null, 2));
      return;
    }

    // GET /debug/prior-block — generate Prior Block from current session data (test endpoint)
    if (req.url === "/debug/prior-block") {
      const sp = getDebugSnapshot();
      const points: SessionPointWithGap[] = sp.sessionPoints.map((p: any, i: number, arr: any[]) => ({
        point: p,
        gapMs: i === 0 ? 0 : p.t - arr[i - 1].t,
      }));
      if (points.length === 0) {
        res.writeHead(200);
        res.end(JSON.stringify({ error: "no session points yet", pointCount: 0 }));
        return;
      }
      const weights = sp.weightEntries.length > 0 ? sp.weightEntries : loadWeightSnapshot();
      const prior = getPriorResult() ?? { applied: false, source: "none" };
      const block = buildPriorBlock(points, weights, prior);
      if (!block) {
        res.writeHead(200);
        res.end(JSON.stringify({ error: "buildPriorBlock returned null" }));
        return;
      }
      const formatted = formatPriorBlock(block);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.writeHead(200);
      res.end(formatted);
      return;
    }

    // GET /debug/flush — manual flush: write weight snapshot + session points to disk now
    if (req.url === "/debug/flush") {
      flushWeightSnapshot();
      res.writeHead(200);
      res.end(JSON.stringify({ flushed: true, ts: Date.now() }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(404);
    res.end();
    return;
  }

  // /watch — engram_watch forwarded from a secondary instance (C3)
  if (req.url === "/watch") {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk; });
    req.on("end", () => {
      try {
        const cmd = JSON.parse(body) as WatchCommand;
        const text = runWatchCommand(cmd);
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(text);
      } catch {
        res.writeHead(400);
        res.end("bad request");
      }
    });
    return;
  }

  // /turn — turn boundary marker + optional dialogue ingestion
  if (req.url === "/turn") {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk; });
    req.on("end", () => {
      try {
        const json = JSON.parse(body);
        const type = json.type as string; // "user" or "agent"
        // Both turn hooks forward their stdin as `hook`, which carries cwd.
        const projectId = countEvent(json.hook?.cwd);
        const session = typeof json.hook?.session_id === "string" ? json.hook.session_id : undefined;
        recordTurn(type === "user" ? "user" : "agent", projectId);

        // Dialogue ingestion: engram-turn-hook.sh forwards the UserPromptSubmit
        // stdin as `hook` ({ prompt }); `content` is the older direct form.
        const content = typeof json.content === "string" ? json.content
          : typeof json.hook?.prompt === "string" ? json.hook.prompt
          : undefined;
        if (type === "user" && content !== undefined) {
          ingestEvent({
            tool_name: "UserPromptSubmit",
            prompt_content: content,
          }, projectId, session);
        }

        // A pending Prior Block goes out with the priority project's prompt
        // (C37), only to a hook that says it prints the reply: an older hook
        // discards it, and the block would count as delivered unseen.
        const block = type === "user" && json.accepts === "prior-block"
          ? takePriorBlock(projectId, "prompt", session) : null;
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(block
          ? `${PRIOR_BLOCK_MARKER} The previous watch session's Prior Block, delivered once.\n${block}`
          : "ok");
      } catch {
        res.writeHead(400);
        res.end("bad request");
      }
    });
    return;
  }

  if (req.url !== "/receptor") {
    res.writeHead(404);
    res.end();
    return;
  }

  let body = "";
  req.on("data", (chunk: Buffer) => { body += chunk; });
  req.on("end", () => {
    try {
      const json = JSON.parse(body);
      const projectId = countEvent(json.cwd);
      const event = parseHookPayload(json);
      if (event) {
        ingestEvent(event, projectId, typeof json.session_id === "string" ? json.session_id : undefined);
      }
      res.writeHead(200);
      res.end("ok");
    } catch {
      res.writeHead(400);
      res.end("bad request");
    }
  });
}

// ---- Secondary → primary (C3) ----
// A secondary owns no receptor. It asks the primary on PREFERRED_PORT for its
// project's presentation and forwards engram_watch. Failures read as "nothing".

function callPrimary(method: "GET" | "POST", path: string, body: string | undefined, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1", port: PREFERRED_PORT, path, method, timeout: timeoutMs,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    }, (res) => {
      let data = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => resolve(res.statusCode === 200 ? data : null));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(body);
  });
}

type PresentationRow = [string, string, string, string];

/** Presentation rows for this secondary's project, or [] when there is none or no primary. */
export async function fetchPresentation(projectId: string | undefined, carrierObserved: boolean): Promise<PresentationRow[]> {
  if (!projectId || _isPrimary) return [];
  const qs = `projectId=${encodeURIComponent(projectId)}&carrier=${carrierObserved ? 1 : 0}`;
  const text = await callPrimary("GET", `/presentation?${qs}`, undefined, 500);
  if (!text) return [];
  try {
    const rows = (JSON.parse(text) as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows as PresentationRow[] : [];
  } catch {
    return [];
  }
}

/** Run engram_watch on the primary. null when no primary answers. */
export function forwardWatch(cmd: WatchCommand): Promise<string | null> {
  return callPrimary("POST", "/watch", JSON.stringify(cmd), 5000);
}

// ---- Bind helpers ----

// ---- Retry configuration ----
// VSCode restart takes a few seconds; Windows TIME_WAIT can hold the port
// for up to 30s after the previous process exits. Graduated retries cover
// the realistic window without blocking startup for too long.
const RETRY_DELAYS_MS = [1500, 3000, 5000, 5000]; // total ~14.5s max wait

/** Try to bind once. Resolves true on success, false on EADDRINUSE. Rejects on other errors. */
function attemptBind(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    _server = createServer(requestHandler);
    _server.listen(PREFERRED_PORT, "127.0.0.1", () => {
      _boundPort = (_server!.address() as { port: number }).port;
      _isPrimary = true;
      writeDiscovery(_boundPort);
      startDiscoveryWatch();
      resolve(true);
    });
    _server.on("error", (err: NodeJS.ErrnoException) => {
      _server?.close();
      _server = null;
      if (err.code === "EADDRINUSE") {
        resolve(false);
      } else {
        reject(err);
      }
    });
  });
}

/** Attempt to bind to PREFERRED_PORT with graduated retries for TIME_WAIT recovery. */
async function tryBind(resolve: (result: { primary: boolean }) => void): Promise<void> {
  // First attempt — may succeed immediately
  try {
    if (await attemptBind()) {
      console.error(`[engram] Receptor HTTP on 127.0.0.1:${_boundPort} (primary)`);
      resolve({ primary: true });
      return;
    }
  } catch (err) {
    console.error(`[engram] Receptor HTTP error: ${(err as Error).message}`);
    _isPrimary = false;
    resolve({ primary: false });
    return;
  }

  // Port is in use — check if a live instance actually owns it
  const alive = await probePort(PREFERRED_PORT);
  if (alive) {
    console.error(`[engram] Port ${PREFERRED_PORT} in use by live instance — running as secondary (will take over if it exits).`);
    _isPrimary = false;
    resolve({ primary: false });
    scheduleTakeover();
    return;
  }

  // Port held by dead/ghost process (TIME_WAIT) — retry with graduated delays
  console.error(`[engram] Port ${PREFERRED_PORT} EADDRINUSE but no live listener — retrying...`);

  for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
    await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[i]));
    try {
      if (await attemptBind()) {
        console.error(`[engram] Receptor HTTP on 127.0.0.1:${_boundPort} (primary, retry ${i + 1})`);
        resolve({ primary: true });
        return;
      }
    } catch (err) {
      console.error(`[engram] Retry ${i + 1} error: ${(err as Error).message}`);
      break;
    }
    // Still EADDRINUSE — check again if something new claimed it
    const nowAlive = await probePort(PREFERRED_PORT);
    if (nowAlive) {
      console.error(`[engram] Port ${PREFERRED_PORT} now claimed by live instance — running as secondary.`);
      _isPrimary = false;
      resolve({ primary: false });
      scheduleTakeover();
      return;
    }
    console.error(`[engram] Retry ${i + 1}/${RETRY_DELAYS_MS.length} — port still in TIME_WAIT...`);
  }

  console.error(`[engram] All retries exhausted — running as secondary (will take over when the port is free).`);
  _isPrimary = false;
  resolve({ primary: false });
  scheduleTakeover();
}

/**
 * Bind the receptor port, or stay secondary while another instance holds it.
 * onPromoted runs once if this instance starts secondary and takes over later.
 */
export function startReceptorHttp(onPromoted?: () => void): Promise<{ primary: boolean }> {
  if (_server) return Promise.resolve({ primary: _isPrimary });
  _onPromoted = onPromoted;

  cleanStaleDiscovery();

  return new Promise((resolve) => {
    tryBind(resolve);
  });
}

// ---- Takeover ----
// A secondary keeps trying to bind the port for as long as it runs, so the
// receptor comes back when the primary's session closes (or when TIME_WAIT
// outlasts the startup retries). The bind itself is the liveness test: it
// fails with EADDRINUSE while another instance holds the port. The new primary
// starts with its own, empty receptor state; its default start resumes the
// last explicit start's options and priority (watch-resume.ts, C33).

const _promoteMs = parseInt(process.env.ENGRAM_PROMOTE_CHECK_MS ?? "", 10);
const PROMOTE_CHECK_MS = Number.isFinite(_promoteMs) && _promoteMs > 0 ? _promoteMs : 10_000;
let _promoteTimer: ReturnType<typeof setTimeout> | null = null;
let _onPromoted: (() => void) | undefined;

function scheduleTakeover(): void {
  if (_promoteTimer) return;

  const tick = async () => {
    try {
      if (await attemptBind()) {
        _promoteTimer = null;
        cleanStaleDiscovery(); // the previous primary may have left its portfile
        console.error(`[engram] Receptor HTTP on 127.0.0.1:${_boundPort} (primary, took over)`);
        _onPromoted?.();
        return;
      }
    } catch (err) {
      console.error(`[engram] Receptor takeover stopped: ${(err as Error).message}`);
      _promoteTimer = null;
      return;
    }
    arm();
  };

  // unref: the timer alone must not keep a disconnected instance running
  const arm = () => {
    _promoteTimer = setTimeout(tick, PROMOTE_CHECK_MS);
    _promoteTimer.unref();
  };
  arm();
}

/** Stop HTTP server and clean up discovery file. */
export function stopReceptorHttp(): void {
  if (_promoteTimer) {
    clearTimeout(_promoteTimer);
    _promoteTimer = null;
  }
  stopDiscoveryWatch();
  if (_server) {
    _server.close();
    _server = null;
    _boundPort = null;
    removeDiscovery();
  }
}
