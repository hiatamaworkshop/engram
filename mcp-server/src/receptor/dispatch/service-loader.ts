// ============================================================
// Receptor — Service Loader
// ============================================================
// Reads executor-services.json and registers external executors
// into the service registry at startup.

import { registerExecutor } from "./registry.js";
import { callMcpTool, type McpServerDef } from "./mcp-executor.js";
import { routeOutput, type OutputConfig } from "./output-router.js";
import services from "./executor-services.json" with { type: "json" };

// ---- Types (JSON schema) ----

interface ServiceDef {
  tool: string;
  type: "mcp" | "shell" | "http";
  server?: McpServerDef;
}

/** Arguments for one call of an external tool: the rule's args, plus a heatmap query. */
export function buildCallArgs(
  ruleArgs: Record<string, unknown> | undefined,
  topPaths: string[],
): Record<string, unknown> {
  const args: Record<string, unknown> = { ...ruleArgs };
  // Inject heatmap query for search-type tools
  if (topPaths.length > 0 && !args.query) {
    const pathSegments = topPaths
      .flatMap(p => p.split("/").filter(Boolean).slice(-2))
      .filter((s, i, arr) => arr.indexOf(s) === i);
    args.query = pathSegments.join(" ");
  }
  return args;
}

// ---- Single flight ----
// A run of an external tool can take minutes. passive.ts's refractory only
// lowers the score, so a strong signal can fire the same method again
// meanwhile. Overlapping runs multiplied the gateway load (C11), so a
// second run is skipped.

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
              const args = buildCallArgs(method.action.args, context.topPaths);
              const result = await callMcpTool(serverDef, toolName, args);

              if (result) {
                routeOutput({
                  methodId: method.id,
                  toolName,
                  agentState: context.agentState,
                  raw: result,
                  output: method.action.output as OutputConfig | undefined,
                  projectId: context.projectId,
                  present: context.present,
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
