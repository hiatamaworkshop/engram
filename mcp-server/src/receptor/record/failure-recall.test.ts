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

  it("drops a folder glued to other text, but keeps URL parts and npm scopes", () => {
    const glued: KnowledgeNode = { id: "k-glued", summary: "watcher_cfg lives in my_dir", projectId: "a" };
    assert.equal(recall(buildIndex([glued, ...filler]), { text: "Error watcher_cfg: open(my_dir/sub/a.ts)" }), null);

    const url: KnowledgeNode = { id: "k-url", summary: "known issue in org_name repo_name", projectId: "a" };
    const hit = recall(buildIndex([url, ...filler]), { text: "see https://github.com/org_name/repo_name/issues/1" });
    assert.equal(hit?.node.id, "k-url");

    const scoped: KnowledgeNode = { id: "k-scope", summary: "modelcontextprotocol sdk needs ESM_ONLY import", projectId: "a" };
    const scopeHit = recall(buildIndex([scoped, ...filler]), {
      text: "ERR_REQUIRE_ESM ESM_ONLY @modelcontextprotocol/sdk", command: "node node_modules/@modelcontextprotocol/sdk/x.js",
    });
    assert.equal(scopeHit?.node.id, "k-scope");
    assert.ok(scopeHit!.shared.includes("modelcontextprotocol"));
  });

  it("matches a member access by its camelCase part", () => {
    const fsNode: KnowledgeNode = { id: "k-fs", summary: "readFileSync on a locked file throws EBUSY_LOCK on Windows", projectId: "a" };
    const hit = recall(buildIndex([fsNode, ...filler]), { text: "at fs.readFileSync (node:fs:441) EBUSY_LOCK" });
    assert.equal(hit?.node.id, "k-fs");
    assert.ok(hit!.shared.includes("readfilesync"));
  });

  it("does not take a common word in caps as an identifier", () => {
    const prose: KnowledgeNode = { id: "k-caps", summary: "the test path was wrong", projectId: "a" };
    assert.equal(recall(buildIndex([prose, ...filler]), { text: "FAIL: TEST PATH" }), null);
  });

  it("keeps a recurring identifier rare enough as the knowledge grows", () => {
    // ENOENT_X and lockfile_v2 each appear in 4 nodes: too common among 10, rare among 200.
    const recurring = (i: number): KnowledgeNode => ({ id: `r${i}`, summary: `ENOENT_X with lockfile_v2 case ${i}`, projectId: "a" });
    const pad = (k: number) => Array.from({ length: k }, (_, i) => ({ id: `p${i}`, summary: `unrelated layout note ${i}`, projectId: "b" }));
    const nodes = [0, 1, 2, 3].map(recurring);
    const text = "ENOENT_X: lockfile_v2 missing";
    assert.equal(recall(buildIndex([...nodes, ...pad(6)]), { text }), null);
    assert.ok(recall(buildIndex([...nodes, ...pad(196)]), { text }));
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

  it("drops a candidate below the similarity floor, even when it is the only one (C32)", () => {
    // cos([1, 0], [0.1, 1]) ≈ 0.10, the outlier seen on 2026-12-19
    const far: KnowledgeNode = { ...cp932, id: "far", vector: [0.1, 1] };
    assert.equal(recall(buildIndex([far, ...filler]), { text: failure, vector: [1, 0] }), null);
    const near: KnowledgeNode = { ...cp932, id: "near", vector: [1, 0.2] };
    assert.equal(recall(buildIndex([far, near, ...filler]), { text: failure, vector: [1, 0] })?.node.id, "near");
  });

  it("keeps a candidate with no vector, ordered by the shared tokens alone (C32)", () => {
    const noVec: KnowledgeNode = { ...cp932, id: "no-vec" };
    assert.equal(recall(buildIndex([noVec, ...filler]), { text: failure, vector: [1, 0] })?.node.id, "no-vec");
    assert.equal(recall(buildIndex([noVec, ...filler]), { text: failure })?.node.id, "no-vec");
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

  let calls = 0;
  const serve = (summary: string) => {
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ result: { points: [{ id: summary, payload: { summary } }], next_page_offset: null } }));
    }) as typeof fetch;
  };
  const down = () => { globalThis.fetch = (async () => { calls++; throw new Error("down"); }) as typeof fetch; };

  it("reuses the cache, and reads again when asked for fresh", async () => {
    calls = 0;
    serve("first");
    await loadKnowledge();
    serve("second");
    assert.deepEqual((await loadKnowledge()).map(n => n.id), ["first"]);
    assert.equal(calls, 1);
    assert.deepEqual((await loadKnowledge({ fresh: true })).map(n => n.id), ["second"]);
    assert.equal(calls, 2);
  });

  it("keeps the last nodes when Qdrant fails after a read", async () => {
    serve("kept");
    await loadKnowledge();
    down();
    assert.deepEqual((await loadKnowledge({ fresh: true })).map(n => n.id), ["kept"]);
  });

  it("does not ask a failed Qdrant again for a while", async () => {
    calls = 0;
    down();
    await loadKnowledge();
    await loadKnowledge();
    await loadKnowledge();
    assert.equal(calls, 1);
  });
});

describe("isRecallable", () => {
  it("never returns _engram_system nodes", () => {
    const system: KnowledgeNode = { ...cp932, id: "k-system", projectId: "_engram_system" };
    assert.equal(recall(buildIndex([system, ...filler]), { text: failure }), null);
    assert.equal(recall(buildIndex([system, cp932, ...filler]), { text: failure })?.node.id, "k-cp932");
  });
});
