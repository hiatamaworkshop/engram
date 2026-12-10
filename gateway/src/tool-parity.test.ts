// ============================================================
// Tool parity — gateway /mcp vs the stdio MCP server
// ============================================================
// The tools are defined twice: gateway/src/mcp-endpoint.ts (remote clients)
// and mcp-server/src/index.ts (Claude Code over stdio). This test reads both
// sources and fails when a tool name, an argument name or whether an argument
// is required differs, unless the difference is listed in INTENDED below.
// Run: npx tsx --test src/tool-parity.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const repo = resolve(import.meta.dirname, "..", "..");

/** Differences on purpose. Key: "tool" or "tool.arg"; value: why. */
const INTENDED: Record<string, string> = {
  "engram_watch": "stdio only: it controls the receptor, which runs in the local MCP process.",
  "engram_push.projectId": "required on /mcp: a remote client sends no cwd and no ENGRAM_PROJECT_ID to derive it from.",
  "engram_ls.projectId": "required on /mcp: a remote client sends no cwd and no ENGRAM_PROJECT_ID to derive it from.",
};

/** tool → arg → required. Also the shared nodeSeedSchema as "(nodeSeed)". */
type Tools = Map<string, Map<string, boolean>>;

function shapeOf(obj: ts.ObjectLiteralExpression): Map<string, boolean> {
  const args = new Map<string, boolean>();
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const text = p.initializer.getText();
    args.set(p.name.getText(), !/\.optional\(\)|\.default\(/.test(text));
  }
  return args;
}

function toolsIn(relPath: string): Tools {
  const file = resolve(repo, relPath);
  const src = ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.ES2022, true);
  const tools: Tools = new Map();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.getText() === "server.tool" &&
      node.arguments.length >= 3 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const shape = node.arguments.find(ts.isObjectLiteralExpression);
      tools.set(node.arguments[0].text, shape ? shapeOf(shape) : new Map());
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText() === "nodeSeedSchema" &&
      node.initializer && ts.isCallExpression(node.initializer) &&
      node.initializer.arguments[0] && ts.isObjectLiteralExpression(node.initializer.arguments[0])
    ) {
      tools.set("(nodeSeed)", shapeOf(node.initializer.arguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return tools;
}

/** Every difference, as "key: description". */
function differences(a: Tools, b: Tools): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const ta = a.get(name);
    const tb = b.get(name);
    if (!ta || !tb) {
      out.set(name, `tool only in ${ta ? "gateway" : "mcp-server"}`);
      continue;
    }
    for (const arg of new Set([...ta.keys(), ...tb.keys()])) {
      const key = `${name}.${arg}`;
      if (!ta.has(arg) || !tb.has(arg)) out.set(key, `argument only in ${ta.has(arg) ? "gateway" : "mcp-server"}`);
      else if (ta.get(arg) !== tb.get(arg)) out.set(key, `required on ${ta.get(arg) ? "gateway" : "mcp-server"} only`);
    }
  }
  return out;
}

const gateway = toolsIn("gateway/src/mcp-endpoint.ts");
const stdio = toolsIn("mcp-server/src/index.ts");
const diffs = differences(gateway, stdio);

describe("tool definitions: gateway /mcp vs mcp-server", () => {
  it("finds the tools in both sources", () => {
    for (const t of ["engram_pull", "engram_push", "engram_status", "engram_flag", "engram_ls", "(nodeSeed)"]) {
      assert.ok(gateway.has(t), `gateway: ${t}`);
      assert.ok(stdio.has(t), `mcp-server: ${t}`);
    }
    assert.ok((stdio.get("engram_pull")?.size ?? 0) > 3, "argument shapes are read");
  });

  it("differ only where INTENDED says why", () => {
    const unexpected = [...diffs].filter(([k]) => !(k in INTENDED)).map(([k, v]) => `${k}: ${v}`);
    assert.deepEqual(unexpected, []);
  });

  it("has no stale INTENDED entry", () => {
    const stale = Object.keys(INTENDED).filter((k) => !diffs.has(k));
    assert.deepEqual(stale, []);
  });
});

describe("the parity check itself", () => {
  it("reports a missing tool, a missing argument and a required mismatch", () => {
    const a: Tools = new Map([["t", new Map([["x", true], ["y", false]])], ["only_a", new Map()]]);
    const b: Tools = new Map([["t", new Map([["x", false]])]]);
    assert.deepEqual([...differences(a, b)], [
      ["t.x", "required on gateway only"],
      ["t.y", "argument only in gateway"],
      ["only_a", "tool only in gateway"],
    ]);
  });
});
