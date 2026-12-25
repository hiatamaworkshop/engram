// ============================================================
// Receptor — watch options kept across primary instances (C33)
// ============================================================
// The primary instance starts the watch by default at launch and when it
// takes over from a primary that exited. Without this file that default
// start had no options and the new instance's own project as the priority,
// so a persona / priorBlock watch lasted only until the primary changed.
//
// An explicit engram_watch start writes its options here, and an explicit
// priority switch writes the priority. The default start reads them back.
// An explicit stop leaves the file: a later default start resumes with the
// last options. A start without options writes them off again.
// The saved priority carries when its project was last active, so a new
// primary can tell a priority in use from one left behind (C40).

import * as fs from "node:fs";
import * as path from "node:path";
import { RECEPTOR_OUTPUT_DIR } from "./data-dir.js";

export interface SavedWatch {
  learn: boolean;
  persona: boolean;
  priorBlock: boolean;
  /** The priority project chosen explicitly; absent until one is. */
  priority?: string;
  /** When that project last had an event or turn (C40). */
  prioritySeenAt?: number;
  savedAt: number;
}

function filePath(): string {
  return path.join(RECEPTOR_OUTPUT_DIR, "watch-options.json");
}

/** The saved options, or null when there are none or the file is not usable. */
export function loadSavedWatch(): SavedWatch | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), "utf-8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const flag = (k: string) => raw[k] === true;
    const priority = typeof raw.priority === "string" && raw.priority.trim() ? raw.priority : undefined;
    return {
      learn: flag("learn"), persona: flag("persona"), priorBlock: flag("priorBlock"),
      priority, savedAt: typeof raw.savedAt === "number" ? raw.savedAt : 0,
      prioritySeenAt: typeof raw.prioritySeenAt === "number" ? raw.prioritySeenAt : undefined,
    };
  } catch {
    return null;
  }
}

/** Merge into the saved options. A write failure only loses the resume. */
export function saveWatch(update: Partial<Omit<SavedWatch, "savedAt">>): void {
  const prev = loadSavedWatch();
  const next: SavedWatch = {
    learn: update.learn ?? prev?.learn ?? false,
    persona: update.persona ?? prev?.persona ?? false,
    priorBlock: update.priorBlock ?? prev?.priorBlock ?? false,
    priority: update.priority ?? prev?.priority,
    prioritySeenAt: update.prioritySeenAt ?? prev?.prioritySeenAt,
    savedAt: Date.now(),
  };
  try {
    fs.mkdirSync(RECEPTOR_OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify(next) + "\n");
  } catch (err) {
    console.error(`[receptor] watch options not saved: ${(err as Error).message}`);
  }
}
