#!/usr/bin/env node
// ============================================================
// Engram — MCP Server (v2)
// ============================================================
//
// Cross-session semantic memory for AI coding assistants.
// Tools:
//   engram_pull    — search for relevant knowledge
//   engram_push    — submit capsuleSeeds (Claude extracts these)
//   engram_status  — statistics
//   engram_flag    — negative weight signal
//   engram_ls      — lightweight listing
//   engram_watch   — receptor control (start/stop/status)
// Resources:
//   engram://scan/{projectId} — lightweight listing
//
// Transport: stdio (Claude Code spawns this process directly)
//
// Environment:
//   GATEWAY_URL        — Gateway HTTP endpoint (default: http://localhost:3100)
//   ENGRAM_USER_ID     — User identifier (default: "default")
//   ENGRAM_PROJECT_ID  — Override auto-detected project ID
//   ENGRAM_WATCH       — "off" / "0" / "false" keeps the receptor watch from starting at launch

import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadContext, isWatchDisabled } from "./types.js";
import type { NodeSeed } from "./types.js";
import {
  checkHealth, recallNodes, recallById, ingest, getStatus, getRecallLog, getDedupLog, getDigestLog, scan, feedback, activateProject, deactivateProject,
} from "./gateway-client.js";
import { memoAdd, memoFormat, memoRecordRecall, type ToolContext, type DcpRow } from "./hot-memo.js";
import { formatRecallDcp, formatScanDcp } from "./dcp-format.js";
import { setWatch, startDefaultWatch, registerExecutor, loadExternalServices, routeOutput, registerSink, setLastPushNodeId, recordEngramWeights, setPriorityProject, drainPresentation, runWatchCommand, type WatchCommand } from "./receptor/index.js";
import { startReceptorHttp, isReceptorPrimary, stopReceptorHttp, fetchPresentation, forwardWatch } from "./receptor/ingest/http.js";
import { closeAllMcpClients } from "./receptor/dispatch/mcp-executor.js";

const ctx = loadContext();

/**
 * The hot memo for a tool response, with what the receptor shows this
 * instance: drained locally on the primary, asked of the primary on a
 * secondary. Either way only an instance of the priority project gets any.
 * engram_status is the one carrier that is not a memory_read/write event.
 */
async function memo(context: ToolContext): Promise<string> {
  const carrier = context !== "status";
  let rows: DcpRow[] = [];
  try {
    rows = isReceptorPrimary()
      ? drainPresentation(ctx.defaultProjectId, carrier)
      : await fetchPresentation(ctx.defaultProjectId, carrier);
  } catch (err) {
    console.error("[engram] receptor presentation error:", err);
  }
  return memoFormat(context, rows);
}

const server = new McpServer({
  name: "engram",
  version: "2.0.0",
});

// ============================================================
// Tool: engram_pull
// ============================================================

server.tool(
  "engram_pull",
  "Search stored knowledge by meaning (query), or fetch one node by its id (entryId). Scoped to the current project unless crossProject is true. Use it when starting a task that earlier sessions may have covered; to browse by tag without a query, use engram_ls. Each search result counts as a recall hit and raises that node's weight, so flag results that turn out wrong with engram_flag. Each result carries summary, content, tags, id, weight, hits, status and a relevance score; an empty search returns ways to widen it.",
  {
    query: z.string().optional().describe("Natural language search query (omit if using entryId)"),
    entryId: z.string().optional().describe("Fetch a specific node by ID (omit if using query)"),
    crossProject: z.boolean().default(false).describe("Set true to search across all projects"),
    projectId: z.string().optional().describe("Override project scope (defaults to ENGRAM_PROJECT_ID or auto-detected)"),
    limit: z.number().min(1).max(30).default(5).describe("Max results to return"),
    minWeight: z.number().optional().describe("Only return nodes with weight >= this value (higher = more trusted)"),
    status: z.enum(["recent", "fixed"]).optional().describe("Only return nodes with this status"),
    queryType: z.enum(["human", "agent"]).optional().describe("DCP: 'agent' returns native payload only (compact), 'human' returns full natural language. Default: human."),
  },
  async ({ query, entryId, crossProject, projectId: explicitProjectId, limit, minWeight, status, queryType }) => {
    const health = await checkHealth(ctx);
    if (!health.ok) {
      return {
        content: [{ type: "text", text: health.diagnosis }],
        isError: true,
      };
    }

    const projectId = crossProject ? undefined : (explicitProjectId || ctx.defaultProjectId);

    try {
      // ---- sense mode ----
      if (entryId) {
        const response = await recallById(ctx, entryId);
        if (response.results.length === 0) {
          return {
            content: [{ type: "text", text: response.message ?? `Node ${entryId} not found.` }],
          };
        }
        const r = response.results[0];
        const detail = [
          r.summary,
          r.content ? `    ${r.content}` : null,
          r.native ? `    native: ${JSON.stringify(r.native)}` : null,
          r.schema ? `    schema: ${r.schema}` : null,
          `    hits=${r.hitCount} weight=${r.weight} status=${r.status}`,
          `    tags: ${r.tags.join(", ") || "(none)"}`,
          `    id: ${r.id}`,
        ].filter(Boolean).join("\n");
        return { content: [{ type: "text", text: detail + (await memo("pull")) }] };
      }

      // ---- search mode ----
      if (!query) {
        return {
          content: [{ type: "text", text: "Provide either query (search) or entryId (fetch by ID)." }],
        };
      }

      const response = await recallNodes(ctx, query, projectId, limit, minWeight, status, queryType);

      // Observe the miss side before any early return — a recall that finds
      // nothing is the one case that used to leave no trace anywhere.
      memoRecordRecall(
        query,
        response.results.length > 0
          ? Math.max(...response.results.map((r) => r.relevance))
          : -1,
      );

      if (response.results.length === 0) {
        const scope = projectId ? ` in project:${projectId}` : "";
        const hints = [
          `No results for "${query}"${scope}.`,
          "",
          "Try:",
          "- Broaden your query (fewer specific terms)",
          minWeight !== undefined ? `- Remove minWeight filter (currently ${minWeight})` : null,
          projectId ? `- Search cross-project: crossProject=true` : null,
          "- Check engram_status() for project list and node counts",
          "- Browse tags with engram_ls",
        ].filter(Boolean).join("\n");
        return {
          content: [{ type: "text", text: hints + (await memo("pull")) }],
        };
      }

      // Record engram weights for persona loading weight distribution snapshot
      recordEngramWeights(response.results, "pull");

      // DCP compact output for agent consumers
      if (queryType === "agent") {
        return {
          content: [{ type: "text", text: formatRecallDcp(response.results) + (await memo("pull")) }],
        };
      }

      const formatted = response.results.map((r, i) => {
        return [
          `[${i + 1}] ${r.summary}`,
          r.content ? `    ${r.content}` : null,
          r.native ? `    native: ${JSON.stringify(r.native)}` : null,
          r.schema ? `    schema: ${r.schema}` : null,
          `    hits=${r.hitCount} weight=${r.weight} status=${r.status} relevance=${r.relevance.toFixed(3)}`,
          `    tags: ${r.tags.join(", ") || "(none)"}`,
          `    id: ${r.id}`,
        ]
          .filter(Boolean)
          .join("\n");
      });

      const scope = projectId ? ` (project: ${projectId})` : " (cross-project)";
      const header = `Found ${response.results.length} results for "${query}"${scope}:\n`;

      return {
        content: [{ type: "text", text: header + formatted.join("\n\n") + (await memo("pull")) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Recall failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  },
);

// ============================================================
// Tool: engram_push
// ============================================================

const nodeSeedSchema = z.object({
  summary: z.string().min(10).max(200).describe("Knowledge headline (10-200 chars), ENGLISH ONLY. Specific, starts with verb/noun. English is not a style rule: this is the only embedded field, and the 0.92 dedup cut behaves differently per language — a negation of an existing summary scores 0.7958 in English (kept separate) but 0.9221 in Japanese (silently merged into the claim it contradicts)."),
  tags: z.array(z.string()).min(0).max(5).default([]).describe("0-5 lowercase hyphenated tags. Auto-generated from summary if empty."),
  content: z.string().optional().describe("Detailed explanation, rationale, gotchas for future reference. English."),
  // DCP native fields (recommended — see DATA_COST_PROTOCOL.md)
  native: z.array(z.unknown()).optional().describe("DCP compact positional array. Recommended for AI-to-AI efficiency. e.g. [\"fix\",\"docker\",\"port conflict\",0.9]"),
  schema: z.string().optional().describe("DCP schema ID. e.g. \"knowledge:v1\". Required when native is provided."),
  index: z.string().optional().describe("Human-readable restore key for search + reverse translation. e.g. \"docker port-conflict fix\""),
});

server.tool(
  "engram_push",
  `Submit 1-8 knowledge seeds. 1 seed = 1 topic. Summary and content are ENGLISH ONLY (the dedup threshold is language-dependent — see the summary field). DCP native format expected (include native + schema fields). Primary schema: knowledge:v1 → [action:string(add|replace|remove|fix|discover|configure|gotcha), domain:string, detail:string|object, confidence:number(0-1)]. Example: native:["fix","docker","port 3100 conflict",0.9], schema:"knowledge:v1". Other schemas available via gateway GET /schemas.`,
  {
    capsuleSeeds: z.array(nodeSeedSchema).min(1).max(8).describe("Pre-extracted knowledge nodes (1-8 NodeSeeds)"),
    projectId: z.string().optional().describe("Project identifier (defaults to ENGRAM_PROJECT_ID)"),
    trigger: z.enum(["session-end", "milestone", "git-commit", "error-resolved", "manual", "design-decision", "environment"])
      .default("session-end").describe("What triggered this ingestion"),
    sessionId: z.string().optional().describe("Session identifier (auto-generated if omitted)"),
  },
  async ({ capsuleSeeds, projectId, trigger, sessionId }) => {
    const health = await checkHealth(ctx);
    if (!health.ok) {
      return {
        content: [{ type: "text", text: health.diagnosis }],
        isError: true,
      };
    }

    const resolvedProjectId = projectId || ctx.defaultProjectId;
    if (!resolvedProjectId) {
      return {
        content: [{ type: "text", text: "projectId is required. Set ENGRAM_PROJECT_ID or pass projectId explicitly." }],
        isError: true,
      };
    }

    const resolvedSessionId = sessionId || randomUUID();

    try {
      const result = await ingest(
        ctx,
        capsuleSeeds as NodeSeed[],
        resolvedProjectId,
        trigger,
        resolvedSessionId,
      );

      memoAdd(capsuleSeeds as Array<{ summary: string; tags?: string[]; native?: unknown[] }>);

      // Link session points to this push event
      setLastPushNodeId(resolvedSessionId);

      let line = `Ingest ${result.status}: ${result.nodesIngested ?? 0} nodes stored for project:${result.projectId}.`;

      // A merged seed is stored too, inside an existing node: name it, or
      // "0 nodes stored" reads as a silent drop.
      if (result.merged) {
        line += `\n${result.merged} merged into existing nodes (similarity >= 0.92): ${result.mergedInto?.join(", ") ?? "ids unavailable"}`;
      }

      // Surface DCP warnings from gateway validator
      if (result.dcpWarnings?.length) {
        line += `\n⚠ DCP: ${result.dcpWarnings.join(" | ")}`;
      }

      // Interactive Schema: embed hint in response for agent's next-turn context
      if (result.schemaHint) {
        line += `\n${result.schemaHint}`;
      }

      return {
        content: [{ type: "text", text: line + (await memo("push")) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Ingest failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  },
);

// ============================================================
// Tool: engram_status
// ============================================================

server.tool(
  "engram_status",
  "Show store health and counts: total, recent and fixed nodes, every project with its node count, and whether this instance owns the receptor. Also reports recent recall misses (the weakest queries), metabolism verdicts (nodes promoted, died or demoted) and dedup near-misses. Use it to find the right projectId or to see why recall comes back weak. Read-only.",
  {
    projectId: z.string().optional().describe("Project filter"),
  },
  async ({ projectId }) => {
    const health = await checkHealth(ctx);
    if (!health.ok) {
      return {
        content: [{ type: "text", text: health.diagnosis }],
        isError: true,
      };
    }

    try {
      const status = await getStatus(ctx, projectId);

      const instanceMode = isReceptorPrimary() ? "primary" : "secondary (receptor disabled)";
      const lines: string[] = [`Engram Status (user: ${ctx.userId}, instance: ${instanceMode})`];

      if (status.store) {
        const s = status.store;
        lines.push(
          "",
          "Store:",
          `  initialized: ${s.initialized}`,
          `  embedding:   ${s.embeddingReady ? "ready" : "loading"}`,
          `  collection:  ${s.collection}`,
        );
      }

      lines.push(
        "",
        `Total nodes:  ${status.totalNodes ?? "unknown"}`,
        `Recent nodes: ${status.recentNodes ?? "unknown"}`,
        `Fixed nodes:  ${status.fixedNodes ?? "unknown"}`,
      );

      if (status.projects && status.projects.length > 0) {
        lines.push("", "Projects:");
        for (const p of status.projects) {
          lines.push(`  ${p.projectId} (${p.count} nodes)`);
        }
      }

      // Miss observation — what was searched for and not found.
      const recallLog = await getRecallLog(ctx, 5);
      if (recallLog && recallLog.total > 0) {
        lines.push(
          "",
          `Recall misses: ${recallLog.weak}/${recallLog.total} below ${recallLog.weakThreshold}` +
            ` (empty: ${recallLog.empty})`,
        );
        const dist = Object.entries(recallLog.buckets)
          .filter(([, n]) => n > 0)
          .map(([edge, n]) => `${edge}:${n}`)
          .join(" ");
        if (dist) lines.push(`  score distribution: ${dist}`);
        if (recallLog.worst.length > 0) {
          lines.push("  weakest queries:");
          for (const w of recallLog.worst) {
            const score = w.topScore < 0 ? "none" : w.topScore.toFixed(2);
            const scope = w.projectId ? ` [${w.projectId}]` : "";
            lines.push(`    ${score}  ${w.query}${scope}`);
          }
        }
      }

      // Metabolism observation — the arbiter's rulings, previously console-only.
      const digestLog = await getDigestLog(ctx, 5);
      if (digestLog && (digestLog.promoted + digestLog.expired + digestLog.demoted) > 0) {
        lines.push(
          "",
          `Metabolism: promoted ${digestLog.promoted}, died ${digestLog.expired}, demoted ${digestLog.demoted}` +
            ` (${digestLog.ticks} active ticks)`,
        );
        if (digestLog.expired > 0) {
          lines.push(`  died unseen (never recalled): ${digestLog.diedUnseen}/${digestLog.expired}`);
          const ages = Object.entries(digestLog.deathAges)
            .map(([label, n]) => `${label}:${n}`)
            .join(" ");
          if (ages) lines.push(`  death age: ${ages}`);
        }
        if (digestLog.recent.length > 0) {
          lines.push("  recent verdicts:");
          for (const e of digestLog.recent) {
            const age = e.ageMs < 0 ? "?" : `${Math.round(e.ageMs / 3_600_000 * 10) / 10}h`;
            lines.push(
              `    ${e.kind.padEnd(9)} w=${e.weight} hits=${e.hitCount} age=${age}  ${e.summary} [${e.projectId}]`,
            );
          }
        }
      }

      // Write-path observation — how close each ingest came to the dedup cut.
      const dedupLog = await getDedupLog(ctx, 5);
      if (dedupLog && dedupLog.total > 0) {
        lines.push(
          "",
          `Dedup: ${dedupLog.merged}/${dedupLog.total} merged at >= ${dedupLog.threshold}` +
            ` (into fixed: ${dedupLog.mergedIntoFixed}, near cut: ${dedupLog.nearThreshold})`,
        );
        const dist = Object.entries(dedupLog.buckets)
          .filter(([, n]) => n > 0)
          .map(([edge, n]) => `${edge}:${n}`)
          .join(" ");
        if (dist) lines.push(`  score distribution: ${dist}`);
        if (dedupLog.borderline.length > 0) {
          lines.push("  closest calls:");
          for (const b of dedupLog.borderline) {
            const verb = b.merged ? "merged" : "kept  ";
            const target = b.targetSummary ? ` -> ${b.targetSummary}` : "";
            lines.push(`    ${b.topScore.toFixed(3)} ${verb}  ${b.summary}${target}`);
          }
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") + (await memo("status")) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Status failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  },
);

// ============================================================
// Tool: engram_flag
// ============================================================

server.tool(
  "engram_flag",
  "Lower a node's weight when recalled knowledge is outdated, incorrect, superseded by another node, or merged into another. Take entryId from engram_pull or engram_ls results. There is no positive counterpart: appearing in engram_pull results already raises weight. Returns the node's new weight; an unknown id returns not found.",
  {
    entryId: z.string().describe("The node ID to send feedback for (from recall/scan results)"),
    signal: z.enum(["outdated", "incorrect", "superseded", "merged"]).describe("Type of negative signal"),
    reason: z.string().optional().describe("Brief explanation of why this signal applies"),
  },
  async ({ entryId, signal, reason }) => {
    const health = await checkHealth(ctx);
    if (!health.ok) {
      return {
        content: [{ type: "text", text: health.diagnosis }],
        isError: true,
      };
    }

    try {
      const result = await feedback(ctx, entryId, signal, reason);

      if (result.status === "not-found") {
        return {
          content: [{ type: "text", text: `Node ${entryId} not found.` }],
        };
      }

      if (result.status === "error") {
        return {
          content: [{ type: "text", text: `Feedback failed for ${entryId}.` }],
          isError: true,
        };
      }

      const summaryInfo = result.summary ? ` "${result.summary}"` : "";
      return {
        content: [{
          type: "text",
          text: `Feedback applied:${summaryInfo} ${entryId} signal=${signal} newWeight=${result.newWeight}` + (await memo("flag")),
        }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Feedback failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  },
);

// ============================================================
// Tool: engram_ls
// ============================================================

server.tool(
  "engram_ls",
  "List stored knowledge by tag/status. No embedding cost. For semantic search use engram_pull.",
  {
    projectId: z.string().optional().describe("Project identifier (defaults to ENGRAM_PROJECT_ID)"),
    tag: z.string().optional().describe("Filter by tag (exact match, e.g. 'docker')"),
    status: z.enum(["recent", "fixed"]).optional().describe("Filter by node status"),
    limit: z.number().min(1).max(30).default(10).describe("Max entries to return"),
    sort: z.enum(["recent", "weight"]).optional().describe("Sort order: 'recent' (newest first) or 'weight' (heaviest first)"),
    format: z.enum(["human", "dcp"]).optional().describe("Output format: 'dcp' returns compact positional arrays. Default: human."),
  },
  async ({ projectId, tag, status, limit, sort, format }) => {
    const health = await checkHealth(ctx);
    if (!health.ok) {
      return {
        content: [{ type: "text", text: health.diagnosis }],
        isError: true,
      };
    }

    const resolvedProjectId = projectId || ctx.defaultProjectId;
    if (!resolvedProjectId) {
      return {
        content: [{ type: "text", text: "projectId is required. Set ENGRAM_PROJECT_ID or pass projectId explicitly." }],
        isError: true,
      };
    }

    try {
      const result = await scan(ctx, resolvedProjectId, limit, tag, status, sort);

      if (result.entries.length === 0) {
        const filters = [tag && `tag=${tag}`, status && `status=${status}`].filter(Boolean).join(", ");
        return {
          content: [{ type: "text", text: `No entries for project:${resolvedProjectId}${filters ? ` (${filters})` : ""}.\n\nHint: ${filters ? "Nothing matches these filters. Drop tag/status to list everything." : "No knowledge stored for this project yet. Use engram_push to add knowledge."}` }],
        };
      }

      // DCP compact output
      if (format === "dcp") {
        return {
          content: [{ type: "text", text: formatScanDcp(result.entries) + (await memo("ls")) }],
        };
      }

      const lines = result.entries.map((e) => {
        const tags = e.tags.join(", ");
        return `[${e.id}] ${e.summary}\n    hits=${e.hitCount} w=${e.weight} status=${e.status} tags:${tags || "-"}`;
      });

      const filters = [tag && `tag=${tag}`, status && `status=${status}`].filter(Boolean).join(", ");
      const header = `project:${resolvedProjectId}${filters ? ` (${filters})` : ""} — ${result.entries.length}/${result.total} entries:\n`;

      return {
        content: [{ type: "text", text: header + lines.join("\n\n") + (await memo("ls")) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Scan failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  },
);

// ============================================================
// Tool: engram_watch (receptor module)
// ============================================================

server.tool(
  "engram_watch",
  "Start, stop or inspect the receptor, which reads the Claude Code hook events (tool calls, failures, turns) of every session on this machine, keeps them apart by project, and turns the priority project's events into behavior signals that appear in later engram tool responses of that project's sessions. start begins monitoring (learn, persona and priorBlock apply only to start); stop ends it and returns a session summary; status, or no action, shows the current state. priority chooses which project's signals are shown; once that project has been idle for 30 minutes, the next prompt from another project moves the priority there. One engram instance owns the receptor; on the others this tool is forwarded to it.",
  {
    action: z.enum(["start", "stop", "status"]).optional()
      .describe("start=begin monitoring, stop=end+summary, omit or status=show current state"),
    learn: z.boolean().optional()
      .describe("Enable learn mode — auto-calibrate receptor sensitivity from session fire patterns. Only applies on start."),
    persona: z.boolean().optional()
      .describe("Enable persona loading — apply prior session's Persona (body calibration) on start, export on stop. Only applies on start."),
    priorBlock: z.boolean().optional()
      .describe("Enable Prior Block — inject prior session's experience arc into start response, include in Experience Package on stop. Only applies on start."),
    priority: z.string().optional()
      .describe("Make this project the one whose signals are shown: a projectId, or \"here\" for this session's project. Applies with any action."),
  },
  async ({ action, learn, persona, priorBlock, priority }) => {
    // "here" is this instance's project, resolved before any forwarding
    const resolved = priority?.trim().toLowerCase() === "here" ? ctx.defaultProjectId : priority?.trim() || undefined;
    if (priority && !resolved) {
      return { content: [{ type: "text", text: "priority=here: this session has no project (set ENGRAM_PROJECT_ID)." }] };
    }
    const cmd: WatchCommand = { action, learn, persona, priorBlock, priority: resolved };

    if (isReceptorPrimary()) {
      return { content: [{ type: "text", text: runWatchCommand(cmd) }] };
    }

    // Secondary: the primary owns the receptor — forward to it
    const text = await forwardWatch(cmd);
    if (text === null) {
      return {
        content: [{
          type: "text",
          text: "Receptor unreachable: this is a secondary engram instance and the primary " +
            "(port " + (process.env.RECEPTOR_PORT ?? "3101") + ") did not answer.",
        }],
      };
    }
    return { content: [{ type: "text", text: `(via the primary engram instance)\n${text}` }] };
  },
);

// ============================================================
// Resource: engram://scan/{projectId}
// ============================================================

server.resource(
  "project-scan",
  "engram://scan/{projectId}",
  { description: "Lightweight listing of stored knowledge for a project." },
  async (uri) => {
    const projectId = uri.pathname.split("/").pop() ?? "";
    if (!projectId) {
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: "Missing projectId in URI." }],
      };
    }

    try {
      const result = await scan(ctx, projectId);

      if (result.entries.length === 0) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: "text/plain",
            text: `No entries for project:${projectId}.`,
          }],
        };
      }

      const lines = result.entries.map((e) => {
        const tags = e.tags.join(", ");
        return `[${e.id}] ${e.summary}  hits:${e.hitCount} w:${e.weight} status:${e.status} tags:${tags || "-"}`;
      });

      const header = `project:${projectId} — ${result.entries.length}/${result.total} entries`;

      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: header + "\n" + lines.join("\n"),
        }],
      };
    } catch {
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: `Scan unavailable (Gateway unreachable).`,
        }],
      };
    }
  },
);

// ============================================================
// Start
// ============================================================

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[engram] MCP v2 running (user=${ctx.userId}, gateway=${ctx.gatewayUrl}, project=${ctx.defaultProjectId ?? "(auto-detect)"})`);

  // The receptor presents only this instance's own project (stage a)
  setPriorityProject(ctx.defaultProjectId);

  // Start receptor HTTP listener (receives PostToolUse hook events)
  // If port is already taken, another instance owns the receptor — this one becomes secondary.
  // Watch starts by default on the primary instance, at launch and on takeover. learn,
  // persona and priorBlock stay opt-in through engram_watch start, and the default start
  // resumes the last explicit start's options and priority (C33). ENGRAM_WATCH=off keeps it stopped.
  const startWatchByDefault = () => {
    if (isWatchDisabled(process.env.ENGRAM_WATCH)) return;
    const msg = startDefaultWatch();
    console.error(`[engram] ${msg} (default; set ENGRAM_WATCH=off to disable)`);
  };
  const { primary } = await startReceptorHttp(startWatchByDefault);

  if (!primary) {
    console.error(
      `[engram] Secondary instance: MCP tools (pull/push/flag/ls/status) are fully functional. ` +
      `The receptor runs in the primary instance on port ${process.env.RECEPTOR_PORT ?? "3101"}: ` +
      `engram_watch is forwarded there, and its signals for this project are fetched from there. ` +
      `This instance takes over if the primary exits.`
    );
  }

  // Register executors — receptor auto queue dispatches via service registry
  registerExecutor("engram_pull", {
    type: "internal",
    handler: async (method, context) => {
      // Build query from heatmap hot paths (what the agent is working on)
      const pathSegments = context.topPaths
        .flatMap(p => p.split("/").filter(Boolean).slice(-2))  // last 2 segments per path
        .filter((s, i, arr) => arr.indexOf(s) === i);          // unique
      const query = pathSegments.join(" ");
      if (!query) return;

      // The project of the scope that fired, not this instance's own
      const response = await recallNodes(ctx, query, context.projectId, 3);

      if (response.results.length > 0) {
        // Record weights from auto pull for persona loading weight snapshot
        // (experience layer: the presenting scope only)
        if (context.present) recordEngramWeights(response.results, "auto_pull");

        const lines = response.results.map((r, i) =>
          `  ${i + 1}. ${r.summary} (w=${r.weight}, hits=${r.hitCount})`
        );
        routeOutput({
          methodId: method.id,
          toolName: "engram_pull",
          agentState: context.agentState,
          raw: `query: "${query}"\n${lines.join("\n")}`,
          output: method.action.output as import("./receptor/dispatch/output-router.js").OutputConfig | undefined,
          projectId: context.projectId,
          present: context.present,
        });
        console.error(`[receptor] auto engram_pull: ${response.results.length} results for "${query}"`);
      }
    },
  });

  // Context snapshot — record session context to file sink only.
  // Does NOT push to engram (receptor meta-info pollutes user knowledge).
  // User can engram_push explicitly if the snapshot is valuable.
  registerExecutor("engram_context_push", {
    type: "internal",
    handler: async (method, context) => {
      if (context.topPaths.length === 0) return;

      const summary = `session context: ${context.agentState} | hot paths: ${context.topPaths.slice(0, 5).map(p => p.split("/").filter(Boolean).slice(-2).join("/")).join(", ")}`;
      const emotionSnapshot = Object.entries(context.emotion)
        .filter(([, v]) => v > 0.05)
        .map(([k, v]) => `${k}:${(v as number).toFixed(2)}`)
        .join(" ");

      const raw = emotionSnapshot ? `${summary}\nemotion: ${emotionSnapshot}` : summary;

      routeOutput({
        methodId: method.id,
        toolName: "engram_context_push",
        agentState: context.agentState,
        raw,
        output: method.action.output as import("./receptor/dispatch/output-router.js").OutputConfig | undefined,
        projectId: context.projectId,
        present: context.present,
      });
      console.error(`[receptor] engram_context_push: ${summary}`);
    },
  });

  // Engram sink disabled — receptor results go to file sink only
  // (receptor-output/receptor-results.jsonl). Auto-pushing meta-info
  // pollutes the user's knowledge base. File is readable on demand.
  registerSink("engram", (_payload, _formatted) => {
    // no-op: file sink handles persistence
  });

  // Load external executor definitions (executor-services.json)
  loadExternalServices();

  // Started after the executors are registered so the first fire has somewhere to go.
  if (primary) startWatchByDefault();

  // Activate project for Digestor scope
  if (ctx.defaultProjectId) {
    activateProject(ctx, ctx.defaultProjectId).catch((err) => {
      console.error(`[engram] activate failed (non-fatal): ${(err as Error).message}`);
    });
  }

  // Cleanup on process exit
  let stopped = false;
  const stopReceptor = (): boolean => {
    if (stopped) return false;
    stopped = true;
    // Stop receptor watch — triggers persona finalize, session-point flush, weight snapshot
    // Only primary instance owns the receptor; secondary skips to avoid clobbering data.
    if (isReceptorPrimary()) setWatch(false);
    stopReceptorHttp(); // primary: release port + remove discovery file; secondary: stop takeover
    closeAllMcpClients().catch(() => {});
    return true;
  };
  const cleanup = () => {
    if (stopReceptor() && ctx.defaultProjectId) {
      deactivateProject(ctx, ctx.defaultProjectId).catch(() => {});
    }
  };
  // A handler replaces Node's default of ending on the signal, so it has to
  // end the process itself (C38); the delay is the same as below.
  const exitSoon = () => { setTimeout(() => process.exit(0), 500).unref(); };
  const onSignal = () => {
    cleanup();
    exitSoon();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("beforeExit", cleanup);

  // An MCP client ends the server by closing stdin and kills it within a
  // second, with no signal (C35), so the files are written here. The delay
  // only lets a Facade push leave; the /deactivate call stays with the signals.
  const onClientGone = () => {
    if (!stopReceptor()) return;
    exitSoon();
  };
  process.stdin.once("end", onClientGone);
  process.stdin.once("close", onClientGone);
}

main().catch((err) => {
  console.error("[engram] Fatal:", err);
  process.exit(1);
});
