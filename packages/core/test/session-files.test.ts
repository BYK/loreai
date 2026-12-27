import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db, ensureProject, setKV } from "../src/db";
import { runRecall } from "../src/recall";
import {
  acquireSessionImportLease,
  findSessionFiles,
  importSessionFiles,
  releaseSessionImportLease,
  sessionProjectPath,
  sessionsInDirectory,
  storedSessionID,
} from "../src/session-files";
import { parseSessionLine } from "../src/session-files/parse";
import * as temporal from "../src/temporal";

let home: string;
let project: string;
let clock: number;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "lore-session-files-")));
  project = join(home, "code", "widgets");
  mkdirSync(join(project, ".git"), { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
  vi.stubEnv("MEH_HOME", join(home, "meh"));
  clock = Date.now() - 86_400_000;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const HOUR_AGO = Date.now() / 1000 - 3600;

function write(path: string, lines: object[], mtime = HOUR_AGO): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  utimesSync(path, mtime, mtime);
  return path;
}

function append(path: string, lines: object[], mtime = HOUR_AGO + 60): void {
  appendFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  utimesSync(path, mtime, mtime);
}

const now = () => new Date((clock += 1000)).toISOString();

function claude(
  session: string,
  type: "user" | "assistant",
  content: unknown,
  extra: object = {},
) {
  const timestamp = now();
  return {
    type,
    sessionId: session,
    cwd: project,
    uuid: `${session}-${clock}`,
    timestamp,
    message: { role: type, content },
    ...extra,
  };
}

function claudeFile(session: string, config = join(home, "claude")): string {
  return join(config, "projects", "-code-widgets", `${session}.jsonl`);
}

function codexFile(session: string): string {
  return join(home, "codex/sessions/2026/12/24", `rollout-x-${session}.jsonl`);
}

function codex(type: string, payload: object) {
  return { timestamp: now(), type, payload };
}

function codexMessage(role: string, text: string) {
  const type = role === "user" ? "input_text" : "output_text";
  return codex("response_item", {
    type: "message",
    role,
    content: [{ type, text }],
  });
}

function stored(session: string): string[] {
  const rows = db()
    .query(
      "SELECT content FROM temporal_messages WHERE session_id = ? ORDER BY created_at",
    )
    .all(session) as Array<{ content: string }>;
  return rows.map((row) => row.content);
}

const importAll = (options = {}) =>
  importSessionFiles(findSessionFiles(), options);

describe("parsing", () => {
  const words = (harness: "claude-code" | "codex", line: object) =>
    parseSessionLine(harness, JSON.stringify(line)).events.map((e) => e.text);

  test("keeps the words and drops what the harness adds", () => {
    expect(
      words(
        "claude-code",
        claude("s", "user", "<system-reminder>x</system-reminder>Use Postgres"),
      ),
    ).toEqual(["Use Postgres"]);
    expect(
      words(
        "claude-code",
        claude("s", "assistant", [
          { type: "thinking", thinking: "hm" },
          { type: "text", text: "Done" },
        ]),
      ),
    ).toEqual(["Done"]);
    for (const extra of [
      { isMeta: true },
      { isSidechain: true },
      { isCompactSummary: true },
      { isApiErrorMessage: true },
    ])
      expect(words("claude-code", claude("s", "user", "no", extra))).toEqual(
        [],
      );
    for (const text of [
      "<environment_context>\n<cwd>/p</cwd>",
      "# AGENTS.md instructions for /p",
    ])
      expect(words("codex", codexMessage("user", text))).toEqual([]);
    expect(words("codex", codexMessage("user", "Fix <b>this</b>"))).toEqual([
      "Fix <b>this</b>",
    ]);
    expect(words("codex", codexMessage("developer", "rules"))).toEqual([]);
  });

  test("survives lines that are not what it expects", () => {
    for (const line of ["", "{", "null", "[]", '"x"', "3", '{"type":"user"}'])
      for (const harness of ["claude-code", "codex"] as const)
        expect(parseSessionLine(harness, line).events).toEqual([]);
  });

  test("shortens pasted data, which would take minutes to count", () => {
    const [text] = words(
      "claude-code",
      claude("s", "user", `see ${"A".repeat(1_000_000)} for the logo`),
    );
    expect(text.length).toBeLessThan(300);
    expect(text).toMatch(/^see A.*for the logo$/s);
  });

  test("shortens long tool output but keeps the end of it", () => {
    const [text] = words(
      "claude-code",
      claude("s", "user", [
        { type: "tool_result", content: `${"a".repeat(9000)}exit code 7` },
      ]),
    );
    expect(text.length).toBeLessThan(1600);
    expect(text.endsWith("exit code 7")).toBe(true);
  });
});

describe("importing", () => {
  test("recall finds what was said to each agent, and in Meh", async () => {
    write(claudeFile("c1"), [
      claude("c1", "user", "The staging password rotates on Mondays"),
      claude("c1", "assistant", [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "rake vault:rotate" },
        },
      ]),
      claude("c1", "user", [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "rotated 14 secrets",
        },
      ]),
    ]);
    write(codexFile("x1"), [
      codex("session_meta", { id: "x1", cwd: project }),
      codexMessage("user", "The deploy window is Thursday afternoon"),
    ]);
    write(claudeFile("m1", join(home, "meh/accounts/work")), [
      claude("m1", "user", "Billing uses the ledger service"),
    ]);
    const result = await importAll();
    expect(result).toMatchObject({ files: 3, messages: 5, left: 0, failed: 0 });
    expect(stored("c1")).toEqual([
      "The staging password rotates on Mondays",
      "[tool:Bash] rake vault:rotate",
      "[tool:result] rotated 14 secrets",
    ]);
    for (const [query, answer] of [
      ["staging password", "rotates on Mondays"],
      ["deploy window", "Thursday afternoon"],
      ["ledger billing", "ledger service"],
    ])
      expect(await runRecall({ query, projectPath: project })).toContain(
        answer,
      );
  });

  test("reads only what is new, and nothing twice", async () => {
    const path = write(claudeFile("c2"), [claude("c2", "user", "first words")]);
    await importAll();
    expect(await importAll()).toMatchObject({ files: 0, messages: 0 });
    append(path, [claude("c2", "assistant", "second words")]);
    expect(await importAll()).toMatchObject({ files: 1, messages: 1 });
    expect(stored("c2")).toEqual(["first words", "second words"]);
  });

  test("waits for the end of a line that is still being written", async () => {
    const path = write(claudeFile("c3"), [claude("c3", "user", "whole line")]);
    const next = `${JSON.stringify(claude("c3", "assistant", "late line"))}\n`;
    appendFileSync(path, next.slice(0, 40));
    await importAll();
    expect(stored("c3")).toEqual(["whole line"]);
    appendFileSync(path, next.slice(40));
    await importAll();
    expect(stored("c3")).toEqual(["whole line", "late line"]);
  });

  test("a rewritten file adds to memory and removes nothing", async () => {
    const kept = claude("c4", "user", "kept words");
    const path = write(claudeFile("c4"), [
      kept,
      claude("c4", "assistant", "words that are cut later"),
    ]);
    await importAll();
    write(path, [kept, claude("c4", "assistant", "replacement")], HOUR_AGO + 9);
    await importAll();
    expect(stored("c4")).toEqual([
      "kept words",
      "words that are cut later",
      "replacement",
    ]);
  });

  test("continues after running out of time", async () => {
    const big = "word ".repeat(200_000);
    write(
      claudeFile("c5"),
      Array.from({ length: 10 }, (_, i) =>
        claude("c5", "assistant", `part ${i} ${big}`),
      ),
    );
    let calls = 0;
    const signal = {
      get aborted() {
        return ++calls > 1;
      },
    } as AbortSignal;
    expect(await importAll({ signal })).toMatchObject({ left: 1 });
    const partly = stored("c5").length;
    expect(partly).toBeGreaterThan(0);
    expect(partly).toBeLessThan(10);
    expect(await importAll()).toMatchObject({ left: 0 });
    expect(stored("c5").map((text) => text.slice(0, 6))).toEqual(
      Array.from({ length: 10 }, (_, i) => `part ${i}`),
    );
  });

  test("can be stopped while it reads many small files", async () => {
    for (let i = 0; i < 1000; i++)
      write(claudeFile(`many${i}`), [claude(`many${i}`, "user", "word")]);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1);
    const { left } = await importAll({ signal: stop.signal });
    expect(left).toBeGreaterThan(0);
  });

  test("leaves out subagents and Lore's own recalls", async () => {
    write(codexFile("x2"), [
      codex("session_meta", {
        id: "x2",
        cwd: project,
        source: { subagent: { thread_spawn: {} } },
      }),
      codexMessage("user", "subagent chatter"),
    ]);
    const path = write(codexFile("x3"), [
      codex("session_meta", { id: "x3", cwd: project }),
      codex("response_item", {
        type: "function_call",
        call_id: "a",
        namespace: "mcp__lore",
        name: "lore_recall",
        arguments: '{"query":"secret"}',
      }),
    ]);
    await importAll();
    // The output arrives in a later read than the call.
    append(path, [
      codex("response_item", {
        type: "function_call_output",
        call_id: "a",
        output: "recalled words",
      }),
      codexMessage("assistant", "own words"),
    ]);
    await importAll();
    expect(stored("x2")).toEqual([]);
    expect(stored("x3")).toEqual(["own words"]);
  });

  test("reads sessions that Codex compressed", async () => {
    const lines = [
      codex("session_meta", { id: "x4", cwd: project }),
      codexMessage("user", "archived words"),
    ];
    const path = join(home, "codex/archived_sessions/rollout-x-x4.jsonl.zst");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      zstdCompressSync(lines.map((l) => `${JSON.stringify(l)}\n`).join("")),
    );
    await importAll();
    expect(stored("x4")).toEqual(["archived words"]);
  });

  test("one bad file does not stop the others", async () => {
    write(claudeFile("c6"), [claude("c6", "user", "good words")]);
    const bad = join(home, "codex/sessions/bad.jsonl.zst");
    mkdirSync(dirname(bad), { recursive: true });
    writeFileSync(bad, "not zstd");
    expect(await importAll()).toMatchObject({ failed: 1, messages: 1 });
    expect(stored("c6")).toEqual(["good words"]);
    expect(await importAll()).toMatchObject({ failed: 0, files: 0 });
  });

  test("worktrees share the main checkout's memory, also once deleted", async () => {
    rmSync(join(project, ".git"), { recursive: true });
    const git = (...args: string[]) =>
      expect(
        spawnSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          { cwd: project },
        ).status,
      ).toBe(0);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    const tree = join(home, "meh/worktrees/widgets/1");
    git("worktree", "add", "-q", tree);
    expect(sessionProjectPath(join(tree))).toBe(project);

    const inTree = (session: string, text: string) =>
      claude(session, "user", text, { cwd: tree });
    write(claudeFile("w1"), [inTree("w1", "worktree words")]);
    await importAll();
    expect(sessionsInDirectory(tree)).toEqual(["w1"]);
    rmSync(tree, { recursive: true });
    write(claudeFile("w2"), [inTree("w2", "words after deletion")]);
    await importAll();
    const id = ensureProject(project);
    for (const session of ["w1", "w2"])
      expect(
        db()
          .query(
            "SELECT project_id FROM temporal_messages WHERE session_id = ?",
          )
          .get(session),
      ).toEqual({ project_id: id });
  });

  test("a deleted clone is found by the remote that Codex recorded", async () => {
    db()
      .query(
        "INSERT INTO projects (id, path, name, git_remote, created_at) VALUES ('p-remote', ?, 'w', 'github.com/acme/gone', 1)",
      )
      .run(join(home, "code/other-clone"));
    write(codexFile("x5"), [
      codex("session_meta", {
        id: "x5",
        cwd: join(home, "code/deleted"),
        git: { repository_url: "git@github.com:acme/gone.git" },
      }),
      codexMessage("user", "clone words"),
    ]);
    await importAll();
    expect(
      db()
        .query(
          "SELECT project_id FROM temporal_messages WHERE session_id = 'x5'",
        )
        .get(),
    ).toEqual({ project_id: "p-remote" });
  });

  test("old words are embedded after live ones, and tool output never", async () => {
    write(claudeFile("c7"), [
      claude("c7", "user", "old words"),
      claude("c7", "user", [{ type: "tool_result", content: "old output" }]),
    ]);
    await importAll();
    expect(
      db()
        .query(
          `SELECT q.priority FROM temporal_embedding_queue q
           JOIN temporal_messages m ON m.id = q.message_id WHERE m.session_id = 'c7'`,
        )
        .all(),
    ).toEqual([{ priority: 0 }]);
  });
});

describe("sessions that also ran through the gateway", () => {
  function gatewayMessage(
    session: string,
    id: string,
    text: string,
    at: number,
  ) {
    temporal.store({
      projectPath: project,
      info: { id, sessionID: session, role: "user", time: { created: at } },
      parts: [{ id, sessionID: session, messageID: id, type: "text", text }],
    });
  }

  function mapHeader(session: string, native: string): void {
    db()
      .query(
        `INSERT INTO session_state (session_id, header_session_id, header_name, credential_fingerprint, updated_at)
         VALUES (?, ?, 'x-claude-code-session-id', '', 1)`,
      )
      .run(session, native);
  }

  test("only what the gateway did not see is added, to the same session", async () => {
    mapHeader("lore-1", "g1");
    gatewayMessage("lore-1", "a", "seen words\nin two lines", clock);
    write(claudeFile("g1"), [
      claude("g1", "user", "seen words\nin two lines"),
      claude("g1", "assistant", [
        { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
      ]),
      claude("g1", "user", "typed without the gateway"),
    ]);
    await importAll();
    expect(stored("g1")).toEqual([]);
    expect(stored("lore-1")).toEqual([
      "seen words\nin two lines",
      "typed without the gateway",
    ]);
    expect(storedSessionID("g1")).toBe("lore-1");
    expect(storedSessionID("unknown")).toBe("unknown");
  });

  test("the gateway goes first with a turn that just ended", async () => {
    mapHeader("lore-2", "g2");
    const path = write(
      claudeFile("g2"),
      [claude("g2", "user", "fresh words")],
      Date.now() / 1000,
    );
    expect(await importAll()).toMatchObject({ waiting: 1, messages: 0 });
    utimesSync(path, HOUR_AGO, HOUR_AGO);
    expect(await importAll()).toMatchObject({ waiting: 0, messages: 1 });
  });

  test("an old session without a mapping is recognised by its first prompt", async () => {
    const first = claude("g3", "user", "please port the parser");
    gatewayMessage("lore-3", "b", "please port the parser", clock + 5000);
    write(claudeFile("g3"), [first]);
    // The same words on another day are another session.
    clock += 86_400_000 / 2;
    write(claudeFile("g4"), [claude("g4", "user", "please port the parser")]);
    await importAll();
    expect(stored("g3")).toEqual([]);
    expect(stored("lore-3")).toHaveLength(1);
    expect(stored("g4")).toHaveLength(1);
  });
});

test("recall leaves out the sessions that are already in context", async () => {
  write(claudeFile("e1"), [claude("e1", "user", "which zebra database?")]);
  write(claudeFile("e2"), [claude("e2", "user", "zebra database is SQLite")]);
  await importAll();
  const result = await runRecall({
    query: "zebra database",
    projectPath: project,
    sessionID: "e1",
    excludeSessionIDs: ["e1"],
  });
  expect(result).toContain("SQLite");
  expect(result).not.toContain("which zebra");
});

test("recall shows a message once that a resumed session repeats", async () => {
  for (let i = 0; i < 12; i++)
    write(claudeFile(`r${i}`), [
      claude(`r${i}`, "assistant", "The heron service owns invoices"),
    ]);
  write(claudeFile("r-other"), [
    claude(
      "r-other",
      "user",
      "Which heron service sends the invoices by post?",
    ),
  ]);
  await importAll();
  const result = await runRecall({
    query: "heron service invoices",
    projectPath: project,
  });
  expect(result.match(/owns invoices/g)).toHaveLength(1);
  expect(result).toContain("by post");
});

test("one process at a time holds the lease, until it expires", () => {
  expect(acquireSessionImportLease("a")).toBe(true);
  expect(acquireSessionImportLease("b")).toBe(false);
  expect(acquireSessionImportLease("a")).toBe(true);
  releaseSessionImportLease("b");
  expect(acquireSessionImportLease("b")).toBe(false);
  setKV("session-files-lease", JSON.stringify({ owner: "a", until: 1 }));
  expect(acquireSessionImportLease("b")).toBe(true);
  releaseSessionImportLease("b");
});
