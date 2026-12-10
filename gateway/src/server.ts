import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { loadConfig } from "./config.js";
import { handleRecall } from "./handlers/recall.js";
import { handleIngest } from "./handlers/ingest.js";
import { normalizeProjectId } from "./project-id.js";
import { handleStatus } from "./handlers/status.js";
import { handleScan } from "./handlers/scan.js";
import { handleFeedback } from "./handlers/feedback.js";
import { initUpperLayer, checkUpperLayerHealth, getUpperLayerStats, embedForExternal } from "./upper-layer/index.js";
import { startDigestor, stopDigestor, addActiveProject, removeActiveProject, getActiveProjects, updateTtl, getTtlSeconds, touchProject, setExpireHandler } from "./digestor.js";
import type { ExpiredNodeInfo } from "./digestor.js";
import { handleMcpRequest } from "./mcp-endpoint.js";
import { applyMyceliumReport, type MyceliumReportEntry } from "./mycelium-metrics.js";
import type { RecallRequest, IngestRequest, FeedbackRequest, ActivateRequest, DeactivateRequest, HealthResponse, NodeStatus } from "./types.js";
import { loadSchemas, getSchema, listSchemas } from "./schema-registry.js";
import { getRecallStats } from "./recall-log.js";
import { getDedupStats } from "./dedup-log.js";
import { getDigestStats } from "./digest-log.js";
import { describeErrorWithStack } from "./error-detail.js";

const cfg = loadConfig();
const PORT = parseInt(process.env.PORT ?? String(cfg.server.port), 10);
const startTime = Date.now();

// ---- DCP Schema Registry ----
loadSchemas();

// ---- UpperLayer init (Qdrant + embedding) ----
initUpperLayer(cfg.upperLayer).catch((err) => {
  console.warn(`[gateway] UpperLayer init failed (non-fatal): ${(err as Error).message}`);
});

// ---- HTTP helpers ----

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- Router ----

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";

  // POST /recall
  if (method === "POST" && url === "/recall") {
    try {
      const body = (await readBody(req)) as RecallRequest;
      body.projectId = normalizeProjectId(body.projectId);
      if (body.projectId) touchProject(body.projectId);
      const result = await handleRecall(body);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  // POST /ingest
  if (method === "POST" && url === "/ingest") {
    try {
      const body = (await readBody(req)) as IngestRequest;
      if (body.projectId) {
        body.projectId = normalizeProjectId(body.projectId);
        touchProject(body.projectId);
      }
      const result = await handleIngest(body);
      sendJson(res, result.status === "accepted" ? 202 : 422, result);
    } catch (err) {
      console.error(`[gateway] ingest failed: ${describeErrorWithStack(err)}`);
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  // POST /embed — raw embedding for external callers (receptor action_logger)
  if (method === "POST" && url === "/embed") {
    try {
      const body = (await readBody(req)) as { text: string };
      if (!body.text) {
        sendJson(res, 400, { error: "text is required" });
        return;
      }
      const vector = await embedForExternal(body.text);
      sendJson(res, 200, { vector });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // POST /activate
  if (method === "POST" && url === "/activate") {
    try {
      const body = (await readBody(req)) as ActivateRequest;
      if (!body.projectId) {
        sendJson(res, 400, { error: "projectId is required" });
        return;
      }
      const projectId = normalizeProjectId(body.projectId);
      addActiveProject(projectId);
      if (body.ttlSeconds && body.ttlSeconds > 0) {
        updateTtl(body.ttlSeconds);
      }
      sendJson(res, 200, { status: "activated", projectId, ttlSeconds: getTtlSeconds() });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  // POST /deactivate
  if (method === "POST" && url === "/deactivate") {
    try {
      const body = (await readBody(req)) as DeactivateRequest;
      if (!body.projectId) {
        sendJson(res, 400, { error: "projectId is required" });
        return;
      }
      const projectId = normalizeProjectId(body.projectId);
      await removeActiveProject(projectId);
      sendJson(res, 200, { status: "deactivated", projectId });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  // POST /feedback
  if (method === "POST" && url === "/feedback") {
    try {
      const body = (await readBody(req)) as FeedbackRequest;
      const result = await handleFeedback(body);
      const code = result.status === "applied" ? 200 : result.status === "not-found" ? 404 : 400;
      sendJson(res, code, result);
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  // POST /mycelium/report — fuel loop F2 write-back (receptor sink)
  if (method === "POST" && url === "/mycelium/report") {
    try {
      const body = (await readBody(req)) as { entries?: MyceliumReportEntry[] };
      if (!Array.isArray(body.entries)) {
        sendJson(res, 400, { error: "entries array is required" });
        return;
      }
      const qdrantUrl = cfg.upperLayer?.qdrantUrl ?? "http://localhost:6333";
      const collection = cfg.upperLayer?.collection ?? "engram";
      const updated = await applyMyceliumReport(qdrantUrl, collection, body.entries);
      sendJson(res, 200, { status: "applied", updated, received: body.entries.length });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /status
  if (method === "GET" && url.startsWith("/status")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const projectId = normalizeProjectId(parsed.searchParams.get("projectId") ?? undefined);
      const result = await handleStatus(projectId);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /scan/:projectId?limit=10&sort=recent
  const scanMatch = method === "GET" && url.match(/^\/scan\/([^/?]+)/);
  if (scanMatch) {
    try {
      const projectId = normalizeProjectId(decodeURIComponent(scanMatch[1]));
      touchProject(projectId);
      const parsed = new URL(url, "http://localhost");
      const limit = parseInt(parsed.searchParams.get("limit") ?? "10", 10);
      const tag = parsed.searchParams.get("tag") ?? undefined;
      const status = parsed.searchParams.get("status") as NodeStatus | undefined;
      const sortRaw = parsed.searchParams.get("sort") ?? undefined;
      const sort = (sortRaw === "recent" || sortRaw === "weight") ? sortRaw : undefined;
      const result = await handleScan(projectId, Math.min(Math.max(limit, 1), 30), tag, status, sort);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /recall-log?worst=10 — miss observation (score distribution + weakest queries)
  if (method === "GET" && url.startsWith("/recall-log")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const worst = parseInt(parsed.searchParams.get("worst") ?? "10", 10);
      sendJson(res, 200, getRecallStats(Math.min(Math.max(worst, 1), 30)));
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /dedup-log?limit=10 — write-path observation (score distribution + closest calls)
  if (method === "GET" && url.startsWith("/dedup-log")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const limit = parseInt(parsed.searchParams.get("limit") ?? "10", 10);
      sendJson(res, 200, getDedupStats(Math.min(Math.max(limit, 1), 30)));
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /digest-log?recent=10 — metabolism observation (deaths, demotions, promotions)
  if (method === "GET" && url.startsWith("/digest-log")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const recent = parseInt(parsed.searchParams.get("recent") ?? "10", 10);
      sendJson(res, 200, getDigestStats(Math.min(Math.max(recent, 1), 30)));
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
    return;
  }

  // GET /schemas — list all schema IDs
  if (method === "GET" && url === "/schemas") {
    sendJson(res, 200, { schemas: listSchemas() });
    return;
  }

  // GET /schemas/:id — full schema definition
  const schemaMatch = method === "GET" && url.match(/^\/schemas\/([^/?]+)/);
  if (schemaMatch) {
    const id = decodeURIComponent(schemaMatch[1]);
    const schema = getSchema(id);
    if (schema) {
      sendJson(res, 200, schema);
    } else {
      sendJson(res, 404, { error: `schema not found: ${id}`, available: listSchemas() });
    }
    return;
  }

  // GET /health
  if (method === "GET" && url === "/health") {
    const ulOk = await checkUpperLayerHealth();
    const health: HealthResponse = {
      status: ulOk ? "ok" : "degraded",
      service: "engram-gateway",
      uptime: Math.floor((Date.now() - startTime) / 1000),
      downstream: {
        qdrant: ulOk ? "ok" : "unreachable",
        embedding: getUpperLayerStats().embeddingReady ? "ok" : "not-ready",
      },
    };
    sendJson(res, 200, health);
    return;
  }

  // /mcp — Streamable HTTP MCP endpoint
  if (url === "/mcp" || url.startsWith("/mcp?")) {
    await handleMcpRequest(req, res);
    return;
  }

  // GET /
  if (method === "GET" && url === "/") {
    sendJson(res, 200, {
      service: "engram-gateway",
      version: "2.0.0",
      endpoints: {
        "POST /recall": "Search for relevant knowledge (query or entryId)",
        "POST /ingest": "Submit capsuleSeeds",
        "POST /embed": "Raw text embedding (384d vector)",
        "POST /feedback": "Submit weight signal (outdated, incorrect, superseded, merged)",
        "POST /activate": "Add project to Digestor scope",
        "POST /mycelium/report": "Fuel loop write-back (myceliumMetrics from filter run)",
        "POST /deactivate": "Remove project from Digestor scope",
        "POST|GET /mcp": "Streamable HTTP MCP endpoint (5 tools, for remote clients)",
        "GET  /recall-log": "Miss observation — recall score distribution + weakest queries",
        "GET  /dedup-log": "Write-path observation — dedup score distribution + closest calls",
        "GET  /digest-log": "Metabolism observation — deaths, demotions, promotions + died-unseen rate",
        "GET  /scan/:projectId": "Lightweight listing (?limit=10&tag=xxx&status=recent|fixed)",
        "GET  /schemas": "List all registered DCP schema IDs",
        "GET  /schemas/:id": "Full schema definition by ID",
        "GET  /status": "Store stats (total, recent, fixed)",
        "GET  /health": "Health check",
      },
      store: getUpperLayerStats(),
      activeProjects: getActiveProjects(),
    });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

// ---- Start ----

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error("[gateway] Unhandled error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal server error" });
    }
  });
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

server.listen(PORT, () => {
  console.log(`[engram-gateway] Listening on port ${PORT}`);
  console.log(`[engram-gateway] qdrant: ${cfg.upperLayer?.qdrantUrl ?? "http://localhost:6333"}`);

  // Start Digestor
  const qdrantUrl = cfg.upperLayer?.qdrantUrl ?? "http://localhost:6333";
  const collection = cfg.upperLayer?.collection ?? "engram";
  startDigestor({ ...cfg.digestor, qdrantUrl, collection });

  // Sink: log expired/demoted nodes for visibility
  setExpireHandler((nodes: ExpiredNodeInfo[]) => {
    for (const n of nodes) {
      console.log(
        `[digestor:sink] ${n.reason}: "${n.summary}" [${n.tags.join(",")}] project=${n.projectId} weight=${n.weight}`,
      );
    }
  });
});

// ---- Graceful shutdown ----

function shutdown(signal: string): void {
  console.log(`[engram-gateway] ${signal} received — shutting down`);
  stopDigestor();
  server.close(() => {
    console.log("[engram-gateway] HTTP server closed");
    process.exit(0);
  });
  setTimeout(() => {
    console.warn("[engram-gateway] Forcing exit after timeout");
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));