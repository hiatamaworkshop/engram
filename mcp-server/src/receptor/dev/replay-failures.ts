// ============================================================
// Replay past tool failures through failure recall (C28)
// ============================================================
// Reads Claude Code transcripts (~/.claude/projects/*/*.jsonl), takes every
// failed Bash / PowerShell / Read / Grep / Glob call, and asks
// record/failure-recall.ts what it would have shown. Only knowledge stored
// before the failure is searched, so a node written about that very failure
// afterwards does not count.
//
// Needs the engram Qdrant (reads the engram collection) and the gateway
// (/embed, for ordering candidates). Writes nothing to either.
//
//   npx tsx src/receptor/dev/replay-failures.ts [--root <dir>] [--jsonl <file>]
//
// Prints the counts, then each failure with the node it got, numbered so a
// person can mark them useful or not. Error texts can hold secrets: the
// output goes to stdout or the given file only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIndex, failureText, loadKnowledge, recall, type KnowledgeNode, type Recall } from "../record/failure-recall.js";

const GATEWAY_URL = process.env.GATEWAY_URL || "http://localhost:3100";
const TOOLS = new Set(["Bash", "PowerShell", "Read", "Grep", "Glob"]);

/** Results the harness wrote, not the tool: denials, interrupts, input errors. */
const HARNESS = /tool_use_error|doesn't want to proceed|Permission|denied by|Request interrupted|classifier/i;

interface Failure {
  session: string;
  project: string;
  cwd: string;
  ts: number;
  text: string;
  command: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readFailures(root: string): Failure[] {
  const out: Failure[] = [];
  for (const dir of fs.readdirSync(root)) {
    const d = path.join(root, dir);
    if (!fs.statSync(d).isDirectory()) continue;
    for (const f of fs.readdirSync(d).filter(f => f.endsWith(".jsonl"))) {
      const uses = new Map<string, { name: string; input: Record<string, any> }>();
      for (const line of fs.readFileSync(path.join(d, f), "utf8").split("\n")) {
        let j: any;
        try { j = JSON.parse(line); } catch { continue; }
        const content = j.message?.content;
        if (!Array.isArray(content)) continue;
        for (const b of content) {
          if (b.type === "tool_use") uses.set(b.id, b);
          if (b.type !== "tool_result" || !b.is_error) continue;
          const use = uses.get(b.tool_use_id);
          if (!use || !TOOLS.has(use.name)) continue;
          const raw = typeof b.content === "string" ? b.content : (b.content ?? []).map((x: any) => x.text ?? "").join("\n");
          if (HARNESS.test(raw)) continue;
          const text = failureText(raw);
          if (text.length < 20) continue;
          const cwd = String(j.cwd ?? "");
          out.push({
            session: f,
            project: path.basename(cwd.replace(/\\/g, "/")).toLowerCase(),
            cwd,
            ts: Date.parse(j.timestamp) || 0,
            text,
            command: String(use.input.command ?? use.input.pattern ?? path.basename(String(use.input.file_path ?? ""))).slice(0, 200),
          });
        }
      }
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

async function embed(text: string): Promise<number[] | undefined> {
  try {
    const res = await fetch(`${GATEWAY_URL}/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? ((await res.json()) as { vector: number[] }).vector : undefined;
  } catch {
    return undefined;
  }
}

/** Path segments of the cwd and home dir: they are in every error and say nothing. */
function ignoreTokens(cwd: string): string[] {
  return [cwd, os.homedir()].flatMap(p => p.split(/[\\/]/)).filter(s => s.length >= 4);
}

async function main(): Promise<void> {
  const root = arg("--root") ?? path.join(os.homedir(), ".claude", "projects");
  const jsonl = arg("--jsonl");
  const knowledge = await loadKnowledge({ fresh: true });
  if (knowledge.length === 0) {
    console.error("No knowledge read from Qdrant (is it running?)");
    process.exit(1);
  }
  const failures = readFailures(root);

  const shown: Array<{ f: Failure; hit: Recall }> = [];
  const perSession = new Set<string>();
  let searched = 0;
  for (const f of failures) {
    const before: KnowledgeNode[] = knowledge.filter(k => k.ingestedAt && k.ingestedAt < f.ts);
    if (before.length === 0) continue;
    searched++;
    const index = buildIndex(before);
    const query = { text: f.text, command: f.command, ignore: ignoreTokens(f.cwd) };
    if (!recall(index, query)) continue;               // embed only when something can be shown
    const hit = recall(index, { ...query, vector: await embed(f.text) })!;
    const key = `${f.session}\t${hit.node.id}`;         // once per node per session, as C29 will
    if (perSession.has(key)) continue;
    perSession.add(key);
    shown.push({ f, hit });
  }

  console.log(`knowledge nodes: ${knowledge.length}  failures: ${failures.length}  searched: ${searched}  shown: ${shown.length}`);
  console.log(`distinct nodes shown: ${new Set(shown.map(s => s.hit.node.id)).size}\n`);
  shown.forEach(({ f, hit }, i) => {
    console.log(`#${i + 1} [${f.project}] ${new Date(f.ts).toISOString().slice(0, 10)}  shared: ${hit.shared.join(", ")}` +
      (hit.similarity !== undefined ? `  sim ${hit.similarity.toFixed(2)}` : ""));
    console.log(`   failed: ${f.command.replace(/\s+/g, " ").slice(0, 120)}`);
    console.log(`   error:  ${f.text.slice(0, 200)}`);
    console.log(`   shown:  [${hit.node.projectId}] ${hit.node.summary.slice(0, 160)}\n`);
  });

  if (jsonl) {
    fs.writeFileSync(jsonl, shown.map(({ f, hit }, i) => JSON.stringify({
      n: i + 1, project: f.project, ts: f.ts, command: f.command, error: f.text,
      nodeId: hit.node.id, nodeProject: hit.node.projectId, summary: hit.node.summary,
      shared: hit.shared, similarity: hit.similarity, useful: null,
    })).join("\n") + "\n");
    console.error(`wrote ${shown.length} pairs to ${jsonl}`);
  }
}

main();
