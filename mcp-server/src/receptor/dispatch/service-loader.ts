// ============================================================
// Receptor — Service Loader
// ============================================================
// Reads executor-services.json and registers external executors
// into the service registry at startup.

import { registerExecutor } from "./registry.js";
import { callMcpTool, type McpServerDef } from "./mcp-executor.js";
import { routeOutput, type OutputConfig } from "./output-router.js";
import { processMyceliumResult } from "./mycelium-sink.js";
import { checkMyceliumCacheGate, pushMyceliumCache, scopeToProject } from "./mycelium-cache.js";
import services from "./executor-services.json" with { type: "json" };

// ---- Types (JSON schema) ----

interface ServiceDef {
  tool: string;
  type: "mcp" | "shell" | "http";
  server?: McpServerDef;
}

// ---- Post-processors ----
// Optional per-tool hook: receives the raw result, may perform side
// effects (e.g. gateway write-back) and return a replacement string
// for output routing. Returning null keeps the original result.
// Tools may register multiple — each runs off the same raw result,
// and non-null returns are joined (not clobbered) into the final output.

type PostProcessor = (raw: string, args: Record<string, unknown>) => Promise<string | null>;

const postProcessors: Record<string, PostProcessor[]> = {
  mycelium_filter: [processMyceliumResult, pushMyceliumCache],
};

// ---- Pre-gates ----
// Optional per-tool hook: runs BEFORE the external tool call. Returning
// skip:true means the call is skipped entirely (e.g. a valid cache hit) —
// result (if given) is routed directly in place of the tool's own output.

type PreGate = (args: Record<string, unknown>) => Promise<{ skip: boolean; result?: string }>;

const preGates: Record<string, PreGate> = {
  mycelium_filter: checkMyceliumCacheGate,
};

// ---- Argument preparers ----
// Optional per-tool hook: fills in arguments decided at call time rather
// than in receptor-rules.json (e.g. the project a run is limited to).

type ArgPreparer = (args: Record<string, unknown>) => Record<string, unknown>;

const argPreparers: Record<string, ArgPreparer> = {
  mycelium_filter: scopeToProject,
};

/** Arguments for one call of an external tool: the rule's args, plus what is decided at call time. */
export function buildCallArgs(
  toolName: string,
  ruleArgs: Record<string, unknown> | undefined,
  topPaths: string[],
): Record<string, unknown> {
  let args: Record<string, unknown> = { ...ruleArgs };
  // Inject heatmap query for search-type tools
  if (topPaths.length > 0 && !args.query) {
    const pathSegments = topPaths
      .flatMap(p => p.split("/").filter(Boolean).slice(-2))
      .filter((s, i, arr) => arr.indexOf(s) === i);
    args.query = pathSegments.join(" ");
  }
  const prepare = argPreparers[toolName];
  if (prepare) args = prepare(args);
  return args;
}

// ---- Single flight ----
// A run of an external tool can take minutes (mycelium: consensus ticks,
// then batched ingests). passive.ts's refractory only lowers the score, so
// a strong signal can fire the same method again meanwhile. Overlapping
// runs multiplied the gateway load (C11), so a second run is skipped.

const _inFlight = new Set<string>();

/** Run fn unless a run under the same key is still going. Returns whether it ran. */
export async function runExclusive(key: string, fn: () => Promise<void>): Promise<boolean> {
  if (_inFlight.has(key)) return false;
  _inFlight.add(key);
  try {
    await fn();
    return true;
  } finally {
    _inFlight.delete(key);
  }
}

// ---- Loader ----

/**
 * Load executor-services.json and register all external executors.
 * Called once at startup after internal executors are registered.
 */
export function loadExternalServices(): void {
  const defs = (services as { services: ServiceDef[] }).services;

  for (const def of defs) {
    if (def.type === "mcp" && def.server) {
      const serverDef = def.server;
      const toolName = def.tool;

      registerExecutor(toolName, {
        type: "mcp",
        handler: async (method, context) => {
          const ran = await runExclusive(toolName, async () => {
            try {
              const args = buildCallArgs(toolName, method.action.args, context.topPaths);

              const gate = preGates[toolName];
              if (gate) {
                const g = await gate(args);
                if (g.skip) {
                  if (g.result) {
                    routeOutput({
                      methodId: method.id,
                      toolName,
                      agentState: context.agentState,
                      raw: g.result,
                      output: method.action.output as OutputConfig | undefined,
                    });
                  }
                  console.error(`[service-loader] ${toolName}: cache hit, call skipped`);
                  return;
                }
              }

              let result = await callMcpTool(serverDef, toolName, args);

              const posts = postProcessors[toolName] ?? [];
              if (result && posts.length > 0) {
                const summaries: string[] = [];
                for (const pp of posts) {
                  try {
                    const replaced = await pp(result, args);
                    if (replaced !== null) summaries.push(replaced);
                  } catch (err) {
                    console.error(`[service-loader] ${toolName} post-process failed:`, err);
                  }
                }
                if (summaries.length > 0) result = summaries.join(" | ");
              }

              if (result) {
                routeOutput({
                  methodId: method.id,
                  toolName,
                  agentState: context.agentState,
                  raw: result,
                  output: method.action.output as OutputConfig | undefined,
                });
                console.error(`[service-loader] ${toolName}: ok`);
              }
            } catch (err) {
              console.error(`[service-loader] ${toolName} failed:`, err);
            }
          });
          if (!ran) console.error(`[service-loader] ${toolName}: still running, call skipped`);
        },
      });

      console.error(`[service-loader] registered: ${toolName} (mcp → ${serverDef.command})`);
    }
    // shell / http: future
  }
}
