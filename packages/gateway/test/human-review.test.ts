import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const rules = await import(
  new URL(".github/scripts/human-review.mjs", root).href
);
const workflow = read(".github/workflows/human-review.yml");
const template = read(".github/PULL_REQUEST_TEMPLATE.md");

const answered = rules.REQUIRED_SECTIONS.map(
  (section: string) => `### ${section}\n\nNothing changes here, because of X.`,
).join("\n\n");

describe("the description", () => {
  it("passes once every section in the template is answered", () => {
    expect(rules.missingSections(template)).toEqual(rules.REQUIRED_SECTIONS);
    const filledIn = template.replace(
      /^### .+$/gm,
      (heading) => `${heading}\n\nNothing changes here, because of X.`,
    );
    expect(rules.missingSections(filledIn)).toEqual([]);
    expect(rules.missingSections(filledIn.replaceAll("\n", "\r\n"))).toEqual(
      [],
    );
  });

  it.each([
    ["no description", null],
    ["an empty description", ""],
    ["headings in a comment", `<!--\n${answered}\n-->`],
    ["headings in a code block", `\`\`\`\n${answered}\n\`\`\``],
  ])("misses everything in %s", (_name, body) => {
    expect(rules.missingSections(body)).toEqual(rules.REQUIRED_SECTIONS);
  });

  it.each([
    ["nothing", ""],
    ["n/a", "n/a"],
    ["only a comment", "<!-- explain who holds the key and why -->"],
  ])("does not take %s for an answer", (_name, answer) => {
    const section = "Who holds which key";
    const body = answered.replace(
      `### ${section}\n\nNothing changes here, because of X.`,
      `### ${section}\n\n${answer}`,
    );
    expect(rules.missingSections(body)).toEqual([section]);
  });
});

describe("the protected files", () => {
  const tracked = execFileSync("git", ["ls-files"], {
    cwd: fileURLToPath(root),
    encoding: "utf8",
  }).split("\n");
  const list = read(".github/human-review-paths");

  it("all exist", () => {
    // Listed ahead of time: #2202 adds them.
    const expected = /contracts\/|session-record/;
    for (const pathspec of rules.parsePaths(list)) {
      if (expected.test(pathspec)) continue;
      const files = execFileSync(
        "git",
        ["ls-files", "--cached", "--others", "--exclude-standard", pathspec],
        { cwd: fileURLToPath(root), encoding: "utf8" },
      );
      expect(files, pathspec).not.toBe("");
    }
  });

  it("include every source file that uses the encryption code or syncs", () => {
    const uses =
      /\b(?:seal|open)String\(|\bkeystore\.|\bteamKeys\.|\.(?:insert|upsert|rpc)\(\s*["'{]/;
    const isListed = (file: string) =>
      list.split("\n").some((line) => {
        const glob = line.trim();
        return glob.endsWith("/**")
          ? file.startsWith(glob.slice(0, -2))
          : glob === file;
      });
    // These only ask whether encryption is on, or start what the listed files do.
    const callers = [
      "packages/gateway/src/folk-status.ts",
      "packages/gateway/src/cli/sync-cmd.ts",
      "packages/gateway/src/cli/team-cmd.ts",
    ];
    const unlisted = tracked.filter(
      (file) =>
        /^packages\/(?:core|gateway)\/src\/.*\.ts$/.test(file) &&
        uses.test(read(file)) &&
        !isListed(file),
    );
    expect(unlisted.sort()).toEqual(callers.sort());
  });
});

describe("changes between two commits", () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const commit = (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      if (content === null) rmSync(join(dir, path));
      else writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  const changed = (from: string, to: string) =>
    rules.protectedChanges(
      from,
      to,
      rules.parsePaths("# a comment\n\ncrypto/**\nsync.ts\n"),
      git,
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "human-review-"));
    git("init", "-q");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("counts edits, additions, removals and moves of protected files only", () => {
    const long = "a line that makes git see a move\n".repeat(20);
    const start = commit({ "crypto/a.ts": long, "sync.ts": "1", "x.ts": "1" });
    const other = commit({ "x.ts": "2", "docs/sync.ts": "1" });
    expect(changed(start, other)).toEqual([]);
    const nested = commit({ "crypto/new/b.ts": "1", "sync.ts": "2" });
    expect(changed(start, nested)).toEqual(["crypto/new/b.ts", "sync.ts"]);
    const moved = commit({ "crypto/a.ts": null, "elsewhere.ts": long });
    expect(changed(nested, moved)).toEqual(["crypto/a.ts"]);
  });
});

describe("an earlier approval", () => {
  it("counts only from an approved commit that has the same protected files", async () => {
    const unchanged = (sha: string) => sha !== "different";
    const approved = (sha: string) =>
      Promise.resolve(sha === "different" || sha === "old");
    const find = (commits: string[]) =>
      rules.alreadyApproved(commits, unchanged, approved);
    expect(await find(["newest", "different", "old"])).toBe("old");
    expect(await find(["newest", "different"])).toBeNull();
    expect(await find([])).toBeNull();
  });
});

describe("the environment", () => {
  it("has to have reviewers", () => {
    const reviewers = [{ type: "User", reviewer: { login: "someone" } }];
    const withRule = (rule: unknown) => ({ protection_rules: [rule] });
    expect(
      rules.hasReviewers(withRule({ type: "required_reviewers", reviewers })),
    ).toBe(true);
    for (const environment of [
      null,
      {},
      withRule({ type: "wait_timer", wait_timer: 5 }),
      withRule({ type: "required_reviewers", reviewers: [] }),
    ])
      expect(rules.hasReviewers(environment)).toBe(false);
  });
});

describe("the workflow", () => {
  const step = workflow.split("        run: |\n").at(-1) as string;
  const outcome = (DECIDE: string, NEEDED: string, APPROVE: string) => {
    try {
      execFileSync("bash", ["-c", step], {
        env: { ...process.env, DECIDE, NEEDED, APPROVE },
        stdio: "ignore",
      });
      return "passes";
    } catch {
      return "fails";
    }
  };

  it("passes only when nobody is needed or somebody approved", () => {
    expect(outcome("success", "false", "skipped")).toBe("passes");
    expect(outcome("success", "true", "success")).toBe("passes");
    for (const approve of ["failure", "cancelled", "skipped"])
      expect(outcome("success", "true", approve)).toBe("fails");
    for (const decide of ["failure", "cancelled", "skipped"])
      expect(outcome(decide, "", "skipped")).toBe("fails");
    expect(outcome("success", "", "skipped")).toBe("fails");
  });

  it("says nothing under the required name when it was cancelled", () => {
    const [, named] =
      /name: \$\{\{ \((.+?)\) && 'Human review \(replaced\)' \|\|/.exec(
        workflow,
      ) ?? [];
    const [, excused] = /REPLACED: \$\{\{ (.+?) \}\}/.exec(workflow) ?? [];
    expect(named).toContain("'cancelled'");
    expect(excused).toBe(named);
  });

  it("uses the names that the script and the branch rules look for", () => {
    expect(workflow).toContain(`|| '${rules.CHECK_NAME}' }}`);
    expect(workflow).toContain(`name: ${rules.APPROVAL_NAME}\n`);
    expect(workflow).toContain(`      name: ${rules.ENVIRONMENT}\n`);
  });
});

vi.setConfig({ testTimeout: 30_000 });
