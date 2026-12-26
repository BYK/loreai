import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRootUrl = new URL("../../../", import.meta.url);
const repoRoot = fileURLToPath(repoRootUrl);

const NOT_ACQUIRED =
  "The job was not acquired by Runner of type hosted even after multiple attempts";

interface Job {
  id: number;
  name: string;
  conclusion: string;
  labels: string[];
  runner_id: number | null;
  steps: unknown[];
}

const passed = (id: number, name: string, label = "ubuntu-24.04"): Job => ({
  id,
  name,
  conclusion: "success",
  labels: [label],
  runner_id: 7,
  steps: [{}],
});
const noMachine = (id: number, name: string, overrides = {}): Job => ({
  id,
  name,
  conclusion: "cancelled",
  labels: ["macos-latest"],
  runner_id: 0,
  steps: [],
  ...overrides,
});

const linux = passed(1, "install-script-portability (ubuntu-24.04)");
const macosName = "install-script-portability (macos-latest)";
const macos = noMachine(2, macosName);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ci-macos-"));
  // Stands in for `gh api`: serves the fixtures through the caller's filter.
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  case "$arg" in
    */actions/runs/11/attempts/3/jobs*) file=jobs ;;
    */check-runs/*/annotations*) file=\${arg#*/check-runs/}; file=annotations-\${file%%/*} ;;
  esac
  filter=$arg
done
jq -r "$filter" "${dir}/$file.json"
`,
  );
  chmodSync(gh, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(
  args: string[],
  jobs: Job[],
  annotations: Record<number, string[]>,
) {
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs }));
  for (const [id, messages] of Object.entries(annotations)) {
    writeFileSync(
      join(dir, `annotations-${id}.json`),
      JSON.stringify(messages.map((message) => ({ message }))),
    );
  }
  return spawnSync("bash", args, {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: "BYK/loreai",
      GITHUB_RUN_ID: "11",
      GITHUB_RUN_ATTEMPT: "3",
    },
  });
}

describe("macos-runner-missing.sh", () => {
  const missing = (
    jobs: Job[],
    annotations: Record<number, string[]> = { 2: [NOT_ACQUIRED] },
  ) =>
    run(
      [
        ".github/scripts/macos-runner-missing.sh",
        "install-script-portability (",
      ],
      jobs,
      annotations,
    ).status === 0;

  it("accepts a macOS job that never got a machine", () => {
    expect(missing([linux, macos])).toBe(true);
  });

  it("ignores failures of other jobs", () => {
    const other = noMachine(3, "Coverage report", { conclusion: "failure" });
    expect(missing([linux, macos, other])).toBe(true);
  });

  const cases: [string, Job[], Record<number, string[]>?][] = [
    ["no unsuccessful job", [linux]],
    ["no matching job", [noMachine(2, "Binary smoke (darwin-arm64)")]],
    [
      "a macOS job that failed",
      [linux, noMachine(2, macosName, { conclusion: "failure" })],
    ],
    [
      "a macOS job that was cancelled while running",
      [linux, noMachine(2, macosName, { runner_id: 7, steps: [{}] })],
    ],
    [
      "a queued macOS job that a person cancelled",
      [linux, macos],
      { 2: ["The run was canceled by @someone."] },
    ],
    ["a cancelled macOS job without annotations", [linux, macos], { 2: [] }],
    [
      "a Linux job that never got a machine",
      [noMachine(2, linux.name, { labels: ["ubuntu-24.04"] })],
    ],
    [
      "a Linux failure next to a missing macOS machine",
      [{ ...linux, conclusion: "failure" }, macos],
    ],
    [
      "a Linux failure listed after a missing macOS machine",
      [macos, { ...linux, conclusion: "failure" }],
    ],
    ["an API error", [linux, macos], {}],
  ];
  it.each(cases)("rejects %s", (_name, jobs, annotations) => {
    expect(missing(jobs, annotations)).toBe(false);
  });
});

// The jobs API calls a job that never got a machine "cancelled", but the
// `needs` context calls it "abandoned".
describe("CI Status", () => {
  const workflow = readFileSync(
    new URL(".github/workflows/ci.yml", repoRootUrl),
    "utf8",
  );
  const script = workflow
    .split("      - name: Check CI result\n")[1]
    ?.split("        run: |\n")[1]
    ?.replaceAll(/^ {10}/gm, "");

  const smoke = "Binary smoke (darwin-arm64)";
  const status = (
    results: Record<string, string>,
    jobs: Job[],
    annotations: Record<number, string[]> = {
      2: [NOT_ACQUIRED],
      3: [NOT_ACQUIRED],
    },
  ) => {
    const rendered = script
      ?.replaceAll(
        /\$\{\{ needs\.([\w-]+)\.result \}\}/g,
        (_match, job: string) => results[job] ?? "success",
      )
      .replaceAll(/\$\{\{ needs\.changes\.outputs\.\w+ \}\}/g, "true");
    expect(rendered).toBeDefined();
    expect(rendered).not.toContain("${{");
    return run(["-e", "-c", rendered ?? ""], jobs, annotations);
  };

  it("passes when everything passed", () => {
    expect(status({}, []).status).toBe(0);
  });

  it("passes with a warning when only macOS machines were missing", () => {
    const result = status(
      {
        "install-script-portability": "abandoned",
        "binary-smoke-native": "abandoned",
      },
      [linux, macos, noMachine(3, smoke)],
    );
    expect(result.status).toBe(0);
    expect(result.stdout.match(/::warning::Not tested on macOS/g)).toHaveLength(
      2,
    );
  });

  it.each([
    ["install-script-portability", macosName],
    ["binary-smoke-native", smoke],
  ])("fails when the macOS job of %s ran and failed", (job, name) => {
    const failed = { ...passed(2, name, "macos-15"), conclusion: "failure" };
    expect(status({ [job]: "failure" }, [linux, failed]).status).toBe(1);
  });

  it.each([
    [
      "install-script-portability",
      macosName,
      "install-script-portability (ubuntu-24.04)",
    ],
    ["binary-smoke-native", smoke, "Binary smoke (linux-arm64)"],
  ])(
    "fails when another platform of %s failed while macOS was missing",
    (job, macosJob, otherJob) => {
      const failed = { ...passed(1, otherJob), conclusion: "failure" };
      const result = status({ [job]: "abandoned" }, [
        failed,
        noMachine(2, macosJob),
      ]);
      expect(result.status).toBe(1);
    },
  );

  it.each(["coverage", "test", "unit-test", "install-script-bash-compat"])(
    "fails when %s failed while a macOS machine was missing",
    (job) => {
      const results = {
        [job]: "failure",
        "install-script-portability": "abandoned",
      };
      expect(status(results, [linux, macos]).status).toBe(1);
    },
  );
});
