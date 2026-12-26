import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRootUrl = new URL("../../../", import.meta.url);
const repoRoot = fileURLToPath(repoRootUrl);
const workflow = readFileSync(
  new URL(".github/workflows/cch-seed-check.yml", repoRootUrl),
  "utf8",
);

describe("CCH seed check workflow", () => {
  it("runs this regression test in the extraction job", () => {
    const verifyCommand = workflow
      .split("      - name: Verify tests pass\n")[1]
      ?.split("\n      - name: ")[0]
      ?.split("        run: |\n")[1];

    expect(verifyCommand).toContain(
      "packages/gateway/test/cch-seed-workflow.test.ts",
    );
  });

  it("runs every extractor invocation through tsx", () => {
    const invocations = workflow.match(
      /^\s*(?:node|pnpm exec tsx) scripts\/extract-cch-seed\.ts\b.*$/gm,
    );

    expect(invocations).not.toBeNull();
    expect(invocations).toHaveLength(3);
    expect(
      invocations?.every((line) => line.trim().startsWith("pnpm exec tsx ")),
    ).toBe(true);
  });

  it("loads the extractor through the workflow's TypeScript runtime", () => {
    const output = execFileSync(
      "pnpm",
      ["exec", "tsx", "scripts/extract-cch-seed.ts", "--help"],
      { cwd: repoRoot, encoding: "utf8" },
    );

    expect(output).toContain("Usage:");
    expect(output).toContain("scripts/extract-cch-seed.ts --version <VERSION>");
  });
});

describe("CCH seed auto-merge", () => {
  const filter = fileURLToPath(
    new URL(".github/scripts/routine-cch-seed-diff.jq", repoRootUrl),
  );
  const seedFile = "packages/gateway/src/cch.ts";
  const routinePatch = [
    "@@ -267,12 +267,13 @@ const VERSION_SEEDS: Record<string, bigint> = {",
    '   "2.1.356": SEED_2_1_138,',
    '+  "2.1.358": SEED_2_1_138,',
    "   // Future versions: extract and add entries here.",
    '-const WORKER_VERSION = "2.1.357";',
    '+const WORKER_VERSION = "2.1.358";',
    " const WORKER_SEED = VERSION_SEEDS[WORKER_VERSION];",
  ];
  const file = (patch: string[], overrides = {}) => ({
    filename: seedFile,
    status: "modified",
    additions: patch.filter((line) => line.startsWith("+")).length,
    deletions: patch.filter((line) => line.startsWith("-")).length,
    patch: patch.join("\n"),
    ...overrides,
  });
  const isRoutine = (files: unknown[]) =>
    execFileSync("jq", ["-f", filter], {
      input: JSON.stringify(files),
      encoding: "utf8",
    }).trim() === "true";

  it("accepts versions mapped to an existing seed", () => {
    expect(isRoutine([file(routinePatch)])).toBe(true);
  });

  it.each([
    ["no files", []],
    [
      "a new seed value",
      [file([...routinePatch, "+const SEED_2_1_358 = 0x1234n;"])],
    ],
    ["other code", [file([...routinePatch, "+doSomethingElse();"])]],
    [
      "code after a version entry",
      [file([...routinePatch, '+  "2.1.359": SEED_2_1_138, x: evil(),'])],
    ],
    [
      "a removed version",
      [file([...routinePatch, '-  "2.1.355": SEED_2_1_138,'])],
    ],
    ["a second file", [file(routinePatch), file([], { filename: "x.ts" })]],
    ["a different file", [file(routinePatch, { filename: "x.ts" })]],
    ["a truncated patch", [file(routinePatch, { additions: 50 })]],
    ["a missing patch", [file(routinePatch, { patch: undefined })]],
  ])("rejects %s", (_name, files) => {
    expect(isRoutine(files)).toBe(false);
  });
});
