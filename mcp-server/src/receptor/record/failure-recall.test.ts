// ============================================================
// Failure recall — 0 or 1 node, never a git-commit node or action_log (C28)
// ============================================================
// Run: npx tsx --test src/receptor/record/failure-recall.test.ts

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildIndex, recall, failureText, isIdentifier, loadKnowledge, clearFailureRecall,
  type KnowledgeNode,
} from "./failure-recall.js";

const cp932: KnowledgeNode = {
  id: "k-cp932",
  summary: "Python MCP stdio server on Japanese Windows must reconfigure stdin and stdout to UTF-8",
  content: "UnicodeEncodeError: 'cp932' codec can't encode character. Fix: sys.stdout.reconfigure(encoding='utf-8').",
  tags: ["gotcha"],
  trigger: "error-resolved",
  projectId: "vcp",
};

/** Filler so the shared tokens stay rare (docFreq <= 3). */
const filler: KnowledgeNode[] = Array.from({ length: 6 }, (_, i) => ({
  id: `f${i}`, summary: `unrelated milestone number ${i} about layouts and colours`, projectId: "other",
}));

const failure = failureText(
  "Traceback (most recent call last):\n  File \"x.py\", line 3\nUnicodeEncodeError: 'cp932' codec can't encode character '\\u2014'\nExit code 1",
);

describe("recall", () => {
  it("returns the one node that shares rare identifiers with the failure", () => {
    const hit = recall(buildIndex([cp932, ...filler]), { text: failure, command: "python x.py" });
    assert.equal(hit?.node.id, "k-cp932");
    assert.ok(hit!.shared.includes("cp932"));
    assert.ok(hit!.shared.includes("unicodeencodeerror"));
  });

  it("returns nothing when no node shares enough", () => {
    assert.equal(recall(buildIndex(filler), { text: failure }), null);
  });

  it("never returns a git-commit node, even when it matches best", () => {
    const commit: KnowledgeNode = {
      ...cp932, id: "k-commit", summary: "git commit: fix cp932 UnicodeEncodeError in stdout", trigger: "git-commit",
      tags: ["git-commit"],
    };
    const tagged: KnowledgeNode = { ...commit, id: "k-tagged", trigger: "milestone" };
    assert.equal(recall(buildIndex([commit, tagged, ...filler]), { text: failure }), null);
    assert.equal(recall(buildIndex([commit, cp932, ...filler]), { text: failure })?.node.id, "k-cp932");
  });

  it("needs an identifier among the shared tokens, not only prose words", () => {
    const prose: KnowledgeNode = { id: "k-prose", summary: "planning heading proposed decided", projectId: "a" };
    const hit = recall(buildIndex([prose, ...filler]), { text: "the heading was proposed and decided during planning" });
    assert.equal(hit, null);
  });

  it("does not match on the folders of a path", () => {
    const pathy: KnowledgeNode = { id: "k-path", summary: "notes kept under kazuh_home and Desktop_Various", projectId: "a" };
    const index = buildIndex([pathy, ...filler]);
    assert.equal(recall(index, { text: "ENOENT: kazuh_home Desktop_Various" })?.node.id, "k-path");
    assert.equal(recall(index, { text: "ENOENT: no such file C:\\kazuh_home\\Desktop_Various\\x.txt" }), null);
    assert.equal(recall(index, { text: "ENOENT: kazuh_home Desktop_Various", ignore: ["kazuh_home"] }), null);
  });

  it("needs the identifier in the error text, not only in the command", () => {
    const env: KnowledgeNode = { id: "k-env", summary: "set PYTHONIOENCODING to utf8 before pytest", projectId: "a" };
    const index = buildIndex([env, ...filler]);
    const command = "$env:PYTHONIOENCODING='utf8'; python -m pytest";
    assert.equal(recall(index, { text: "AssertionError: values differ", command }), null);
    assert.equal(recall(index, { text: "PYTHONIOENCODING ignored by pytest", command: "pytest" })?.node.id, "k-env");
  });

  it("orders several candidates by embedding similarity when vectors exist", () => {
    const a: KnowledgeNode = { ...cp932, id: "a", vector: [1, 0] };
    const b: KnowledgeNode = { ...cp932, id: "b", vector: [0, 1] };
    const index = buildIndex([a, b, ...filler]);
    assert.equal(recall(index, { text: failure, vector: [0.1, 0.9] })?.node.id, "b");
    assert.equal(recall(index, { text: failure, vector: [0.9, 0.1] })?.node.id, "a");
  });
});

describe("failureText", () => {
  it("drops the exit code line and prefers error lines", () => {
    assert.equal(failure.includes("Exit code"), false);
    assert.ok(failure.startsWith("UnicodeEncodeError"));
  });
});

describe("isIdentifier", () => {
  it("tells code names from prose and ledger ids", () => {
    for (const s of ["cp932", "tool_input", "UnicodeEncodeError", "ENOENT", "utf-8"]) assert.ok(isIdentifier(s), s);
    for (const s of ["planning", "heading", "C21", "c199", "items.md", "opt-in"]) assert.equal(isIdentifier(s), false, s);
  });
});

describe("loadKnowledge", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; clearFailureRecall(); });

  it("reads only the engram collection, across pages", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      urls.push(String(url));
      const offset = JSON.parse(String(init?.body)).offset;
      const page = offset === undefined
        ? { points: [{ id: "1", vector: [1], payload: { summary: "one", ingestedAt: "2026-12-01T00:00:00Z" } }], next_page_offset: "2" }
        : { points: [{ id: "2", payload: { summary: "two", trigger: "git-commit" } }], next_page_offset: null };
      return new Response(JSON.stringify({ result: page }));
    }) as typeof fetch;

    const nodes = await loadKnowledge();
    assert.deepEqual(nodes.map(n => n.id), ["1", "2"]);
    assert.equal(nodes[0].ingestedAt, Date.parse("2026-12-01T00:00:00Z"));
    assert.ok(urls.every(u => u.includes("/collections/engram/")), urls.join(","));
    assert.equal(buildIndex(nodes).docs.length, 1);
  });

  it("returns [] when Qdrant is unreachable", async () => {
    globalThis.fetch = (async () => { throw new Error("down"); }) as typeof fetch;
    assert.deepEqual(await loadKnowledge(), []);
  });
});
