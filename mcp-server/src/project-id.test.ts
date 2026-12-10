// ============================================================
// projectId — same rule as the gateway, derived per directory
// ============================================================
// Run: npx tsx --test src/project-id.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { detectProjectId, normalizeProjectId } from "./project-id.js";
import { pathToFileURL } from "node:url";

// The gateway is another package: load its source by path (tsx runs it), so
// tsc does not pull it into this package's build.
const gatewayModule = pathToFileURL(resolve(import.meta.dirname, "..", "..", "gateway", "src", "project-id.ts")).href;
const { normalizeProjectId: gatewayNormalize } = await import(gatewayModule) as { normalizeProjectId: (raw: string) => string };

const gitOk = spawnSync("git", ["--version"]).status === 0;

describe("normalizeProjectId", () => {
  const inputs = [
    "engram",
    "hiatamaworkshop/engram",
    "hiatamaworkshop/engram.git",
    "https://github.com/hiatamaworkshop/engram.git",
    "git@github.com:hiatamaworkshop/engram.git",
    "C:\\work\\engram\\",
    "  engram/ ",
    "Engram.GIT",
    ".git",
    "",
  ];

  it("gives the gateway's answer for every input", () => {
    for (const raw of inputs) {
      assert.equal(normalizeProjectId(raw), gatewayNormalize(raw), JSON.stringify(raw));
    }
  });
});

describe("detectProjectId", () => {
  it("names a git repository by its origin's repository name", { skip: !gitOk && "git not available" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-pid-"));
    try {
      const repo = join(dir, "local-folder-name");
      mkdirSync(repo);
      spawnSync("git", ["init", "-q"], { cwd: repo });
      spawnSync("git", ["remote", "add", "origin", "https://github.com/someone/real-repo.git"], { cwd: repo });
      assert.equal(detectProjectId(repo), "real-repo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the folder name outside a repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-pid-"));
    try {
      const plain = join(dir, "plain-folder");
      mkdirSync(plain);
      // A tmp dir under a git checkout would name that repo; skip then.
      const inGit = spawnSync("git", ["rev-parse"], { cwd: plain }).status === 0;
      if (!inGit) assert.equal(detectProjectId(plain), "plain-folder");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the home directory general", () => {
    const home = process.env.HOME || process.env.USERPROFILE;
    if (!home) return;
    const inGit = spawnSync("git", ["remote", "get-url", "origin"], { cwd: home }).status === 0;
    if (!inGit) assert.equal(detectProjectId(resolve(home)), "general");
  });

  it("uses the folder name for a directory that does not exist", () => {
    assert.equal(detectProjectId(join(tmpdir(), "engram-no-such-dir-xyz")), "engram-no-such-dir-xyz");
  });
});
