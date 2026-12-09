// ============================================================
// projectId normalization
// ============================================================
//
// One repository is one project, named by its repository name alone:
// "hiatamaworkshop/engram", "hiatamaworkshop/engram.git", a remote URL and
// "engram" all mean "engram". Callers derived the id three different ways
// (owner/repo from the remote, .git left on by a sed without lazy matching,
// bare names chosen by agents), and every variant became its own project,
// splitting one repository's knowledge across scopes that never meet.
// Normalizing here, at the gateway's entry, holds for every caller.

export function normalizeProjectId(raw: string): string;
export function normalizeProjectId(raw: string | undefined): string | undefined;
export function normalizeProjectId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/[/\\]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"), trimmed.lastIndexOf(":"));
  const last = trimmed.slice(cut + 1);
  const id = last.replace(/\.git$/i, "");
  return id || raw.trim();
}
