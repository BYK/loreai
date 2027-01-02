// Decides whether a pull request needs a person's approval before it merges.
// Run by .github/workflows/human-review.yml, from a checkout of the pull
// request's merge commit with full history.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const ENVIRONMENT = "encryption-review";
/** The check that the branch rules require: the last job in the workflow. */
export const CHECK_NAME = "Human review";
/** The job that only runs once a person has approved. */
export const APPROVAL_NAME = "A person approves";
/** GitHub Actions' app id, so that nobody else's check of that name counts. */
const ACTIONS_APP_ID = 15368;

/** What a reviewer has to be told. The same headings as in the template. */
export const REQUIRED_SECTIONS = [
  "What changes, in plain words",
  "What is protected, and from whom",
  "Who holds which key",
  "What our server can still see",
  "What happens when a device or key is lost",
  "What is not protected",
  "What happens to existing data and older versions",
  "Which test fails when the protection is taken out",
];
const MIN_ANSWER_LENGTH = 15;

/** The required sections that the description leaves out or leaves empty. */
export function missingSections(description) {
  // GitHub stores descriptions edited in the browser with CRLF line ends.
  const text = (description ?? "")
    .replaceAll("\r\n", "\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const answers = new Map();
  let heading = null;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      heading = match[1].toLowerCase();
      answers.set(heading, "");
    } else if (heading !== null) {
      answers.set(heading, `${answers.get(heading)}${line.trim()}`);
    }
  }
  return REQUIRED_SECTIONS.filter(
    (section) =>
      (answers.get(section.toLowerCase()) ?? "").length < MIN_ANSWER_LENGTH,
  );
}

/** Git pathspecs from the text of .github/human-review-paths. */
export function parsePaths(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((glob) => `:(top,glob)${glob}`);
}

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

/**
 * The protected files that differ between two commits. Renames count as a removal and an
 * addition, so that moving a file away from a protected path doesn't hide it.
 */
export function protectedChanges(from, to, pathspecs, run = git) {
  return run(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    from,
    to,
    "--",
    ...pathspecs,
  )
    .split("\0")
    .filter(Boolean);
}

async function api(path) {
  const response = await fetch(
    `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/${path}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${process.env.GH_TOKEN}`,
      },
    },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
  return response.json();
}

/**
 * GitHub creates an environment that a job names but nobody has set up, without any
 * reviewers, and the job then runs at once. So look before asking.
 */
export function hasReviewers(environment) {
  return (environment?.protection_rules ?? []).some(
    (rule) =>
      rule.type === "required_reviewers" && (rule.reviewers ?? []).length > 0,
  );
}

/**
 * The newest commit of this pull request that a person approved, if the protected files
 * are still the same as in it. It saves a second approval after an unrelated push.
 */
export async function alreadyApproved(commits, unchangedSince, approved) {
  for (const sha of commits) {
    if (unchangedSince(sha) && (await approved(sha))) return sha;
  }
  return null;
}

// Not CHECK_NAME: that one also passes where nothing needed approval, for example before
// a file was added to the list.
async function approvedByPerson(sha) {
  const query = new URLSearchParams({
    check_name: APPROVAL_NAME,
    app_id: String(ACTIONS_APP_ID),
    filter: "all",
    per_page: "100",
  });
  const result = await api(`commits/${sha}/check-runs?${query}`);
  return (result?.check_runs ?? []).some((run) => run.conclusion === "success");
}

async function main() {
  const { pull_request: pr } = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
  );
  const summary = (text) =>
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  const needsApproval = (value) =>
    appendFileSync(process.env.GITHUB_OUTPUT, `needed=${value}\n`);

  const base = git("rev-parse", "HEAD^1").trim();
  const pathspecs = parsePaths(readFileSync(process.env.PATHS_FILE, "utf8"));
  const files = protectedChanges(base, "HEAD", pathspecs);
  if (files.length === 0) {
    summary("No encryption, sync or stored format changes here.");
    needsApproval(false);
    return;
  }

  summary("This pull request changes files that a person has to approve:\n");
  for (const file of files) summary(`- \`${file}\``);
  summary("");

  const missing = missingSections(pr.body);
  if (missing.length > 0) {
    const list = missing.map((section) => `"${section}"`).join(", ");
    const message = `The description must explain the approach to the reviewer. Missing or empty: ${list}. The headings are in .github/PULL_REQUEST_TEMPLATE.md.`;
    summary(message);
    if (!pr.draft) {
      console.log(`::error::${message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`::warning::${message}`);
  }
  if (pr.draft) {
    summary("Approval is asked for once this is ready for review.");
    needsApproval(false);
    return;
  }

  const commits = git("rev-list", `${base}..${pr.head.sha}`).trim().split("\n");
  const approved = await alreadyApproved(
    commits.filter(Boolean),
    (sha) => protectedChanges(sha, pr.head.sha, pathspecs).length === 0,
    approvedByPerson,
  );
  if (approved) {
    summary(
      `These files have not changed since a person approved ${approved}.`,
    );
    needsApproval(false);
    return;
  }

  if (!hasReviewers(await api(`environments/${ENVIRONMENT}`))) {
    const message = `The "${ENVIRONMENT}" environment has no required reviewers, so nobody can approve this. Add them in the repository settings, under Environments.`;
    summary(message);
    console.log(`::error::${message}`);
    process.exitCode = 1;
    return;
  }
  summary(
    `Read the [description](${pr.html_url}) and look over the [changes](${pr.html_url}/files). Then choose "Review deployments" on this page.`,
  );
  needsApproval(true);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
