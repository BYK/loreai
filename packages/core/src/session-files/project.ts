/** Which Lore project a session's directory belongs to. */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { db } from "../db";
import { normalizeRemoteUrl } from "../git";
import { currentTenantId } from "../tenant";
import { discoverWorkspaceRoot } from "../workspace";

/**
 * The main checkout for a directory in a linked worktree, else the workspace
 * root. Worktrees come and go, and memory has to outlive them.
 */
export function sessionProjectPath(cwd: string): string {
  const root = discoverWorkspaceRoot(cwd);
  try {
    // In a linked worktree `.git` is a file that names the worktree's git dir.
    const pointer = readFileSync(join(root, ".git"), "utf8");
    const gitDir = resolve(root, pointer.replace(/^gitdir:/, "").trim());
    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    const shared = resolve(gitDir, common);
    if (basename(shared) === ".git") return dirname(shared);
  } catch {
    // A main checkout, a submodule, or not a repository.
  }
  return root;
}

/** The project of a directory that is gone, as far as anything still tells. */
export function missingProjectPath(cwd: string, gitRemote?: string): string {
  // Claude Code keeps its worktrees inside the repository and deletes them.
  const inside = cwd.search(/[\\/]\.claude[\\/]worktrees[\\/]/);
  if (inside > 0 && existsSync(cwd.slice(0, inside)))
    return sessionProjectPath(cwd.slice(0, inside));
  if (gitRemote) {
    const row = db()
      .query(
        "SELECT path FROM projects WHERE tenant_id = ? AND git_remote = ? LIMIT 1",
      )
      .get(currentTenantId(), normalizeRemoteUrl(gitRemote)) as {
      path: string;
    } | null;
    if (row) return row.path;
  }
  return cwd;
}
