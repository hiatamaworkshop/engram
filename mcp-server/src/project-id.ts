// ============================================================
// projectId — derive and normalize
// ============================================================
// A leaf module: engram's own context (types.ts) and the receptor both use
// it, so the receptor names an event's project by the same rule as a push.

import { execSync } from "node:child_process";
import { basename, resolve } from "node:path";

/**
 * Same rule as the gateway's normalizeProjectId (gateway/src/project-id.ts):
 * the repository name alone, without owner or .git. project-id.test.ts checks
 * that both give the same answers.
 */
export function normalizeProjectId(raw: string): string {
  const trimmed = raw.trim().replace(/[/\\]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"), trimmed.lastIndexOf(":"));
  const last = trimmed.slice(cut + 1);
  const id = last.replace(/\.git$/i, "");
  return id || raw.trim();
}

/**
 * Derive projectId for a directory.
 * Priority: git remote origin → directory basename.
 * The home directory itself is "general" (avoids silent mis-scoping).
 * Runs git as a child process: callers on a hot path must cache the result.
 */
export function detectProjectId(cwd: string = process.cwd()): string {
  // 1. git remote origin → repository name
  try {
    const remote = execSync("git remote get-url origin", {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    if (remote) return normalizeProjectId(remote);
  } catch {
    // not a git repo, no origin, git not available, or cwd gone
  }

  // 2. directory basename — but NOT if it is the user's home directory
  try {
    const dir = resolve(cwd);
    const home = process.env.HOME || process.env.USERPROFILE || "";
    if (home && resolve(home) === dir) return "general";
    const name = basename(dir);
    if (name && name !== "/" && name !== ".") return normalizeProjectId(name);
  } catch {
    // ignore
  }

  return "general";
}
