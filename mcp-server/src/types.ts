// ============================================================
// Engram MCP Server — shared types
// ============================================================

import { detectProjectId } from "./project-id.js";

// ============================================================
// Context — per-user identity
// ============================================================

export interface EngramContext {
  userId: string;
  gatewayUrl: string;
  defaultProjectId?: string;
}

export function loadContext(): EngramContext {
  const gatewayUrl = process.env.GATEWAY_URL || "http://localhost:3100";
  const userId = process.env.ENGRAM_USER_ID || "default";

  return {
    userId,
    gatewayUrl,
    defaultProjectId: process.env.ENGRAM_PROJECT_ID || detectProjectId(),
  };
}

/** ENGRAM_WATCH: "off", "0" or "false" (any case) disables the default watch start. */
export function isWatchDisabled(value: string | undefined): boolean {
  return ["off", "0", "false"].includes((value ?? "").trim().toLowerCase());
}

// ============================================================
// Node status (v2: recent/fixed)
// ============================================================

export type NodeStatus = "recent" | "fixed";

// ============================================================
// NodeSeed — knowledge unit extracted by Claude
// ============================================================

export interface NodeSeed {
  summary: string;
  tags: string[];
  content?: string;
  // DCP native fields
  native?: unknown[];
  schema?: string;
  index?: string;
}

// ============================================================
// Ingest trigger types
// ============================================================

export type IngestTrigger =
  | "session-end"
  | "milestone"
  | "git-commit"
  | "error-resolved"
  | "manual"
  | "design-decision"
  | "environment";

// ============================================================
// Feedback signal types (weight adjustment)
// ============================================================

export type FeedbackSignal = "outdated" | "incorrect" | "superseded" | "merged";
