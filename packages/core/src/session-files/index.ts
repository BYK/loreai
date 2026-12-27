/**
 * Brings the session files of Claude Code, Codex and Meh into Lore's memory.
 *
 * This is how sessions get in when they did not run through the gateway. It
 * needs no proxy and calls no model. Reading is incremental: each file has a
 * cursor in `kv_meta`, written in the same transaction as the messages, and the
 * messages have ids of their own, so reading a file twice changes nothing.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  db,
  ensureProject,
  loadHeaderSessionIndex,
  setKV,
  withSavepoint,
} from "../db";
import { isHostedMode } from "../hosted";
import * as log from "../log";
import * as temporal from "../temporal";
import type { LoreMessage, LorePart } from "../types";
import {
  isLoreRecallTool,
  parseSessionLine,
  type SessionEvent,
  type SessionHarness,
} from "./parse";
import { missingProjectPath, sessionProjectPath } from "./project";

export { sessionProjectPath } from "./project";

export interface SessionFile {
  harness: SessionHarness;
  path: string;
  size: number;
  mtime: number;
}

export interface SessionImportResult {
  /** Messages that were new or had changed. */
  messages: number;
  /** Files that had something to read. */
  files: number;
  /** Files with unread lines when time ran out. */
  left: number;
  /** Files of gateway sessions that wait for the gateway to go first. */
  waiting: number;
  /** Files that failed, for example because the database was busy. */
  failed: number;
}

interface Cursor {
  size: number;
  mtime: number;
  /** Everything before this byte has been read. */
  offset: number;
  /** Hash of the bytes just before `offset`, to notice a rewritten file. */
  tail: string;
  native?: string;
  /** Session the messages are stored under. */
  session?: string;
  /** The gateway stores this session too, so add only what it did not see. */
  proxied?: boolean;
  cwd?: string;
  remote?: string;
  project?: string;
  ignore?: boolean;
  /** Calls of Lore's own recall tool whose output is still to come. */
  recalls?: string[];
}

const CURSOR_PREFIX = "session-file:";
const LEASE_KEY = "session-files-lease";
const LEASE_MS = 60_000;
/** Small, because the database is locked for others while a chunk is stored. */
const CHUNK_BYTES = 512 * 1024;
/** Longer lines hold pasted images or files, not words. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_ZSTD_BYTES = 512 * 1024 * 1024;
const TAIL_BYTES = 256;
/** The gateway gets this long to store a turn before its file is read. */
const GATEWAY_GRACE_MS = 2 * 60_000;
const NEWLINE = 0x0a;

// --- Finding files ---------------------------------------------------------

export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

export function mehHome(): string {
  return process.env.MEH_HOME || join(homedir(), ".meh");
}

/** All session files, newest first: from direct use of each agent and from Meh. */
export function findSessionFiles(): SessionFile[] {
  if (isHostedMode()) return [];
  const found = new Map<string, SessionFile>();
  const add = (harness: SessionHarness, path: string): void => {
    if (!/\.jsonl(\.zst)?$/.test(path) || found.has(path)) return;
    try {
      const stat = statSync(path);
      if (stat.isFile())
        found.set(path, {
          harness,
          path,
          size: stat.size,
          mtime: Math.trunc(stat.mtimeMs),
        });
    } catch {
      // Deleted since the directory was read.
    }
  };
  const homes = [
    claudeConfigDir(),
    codexHome(),
    ...children(join(mehHome(), "accounts")),
  ];
  for (const home of homes) {
    // projects/<mangled path>/<session>.jsonl. Subagent transcripts sit deeper.
    for (const project of children(join(home, "projects")))
      for (const path of children(project)) add("claude-code", path);
    // sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl
    const pending = [join(home, "sessions"), join(home, "archived_sessions")];
    for (let dir = pending.pop(); dir; dir = pending.pop()) {
      for (const entry of entries(dir)) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else add("codex", path);
      }
    }
  }
  return [...found.values()].sort((a, b) => b.mtime - a.mtime);
}

function entries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function children(dir: string): string[] {
  return entries(dir).map((entry) => join(dir, entry.name));
}

// --- Cursors ---------------------------------------------------------------

function loadCursors(): Map<string, Cursor> {
  const rows = db()
    .query("SELECT key, value FROM kv_meta WHERE key >= ? AND key < ?")
    .all(CURSOR_PREFIX, "session-file;") as Array<{
    key: string;
    value: string;
  }>;
  return new Map(
    rows.map((row) => [
      row.key.slice(CURSOR_PREFIX.length),
      JSON.parse(row.value) as Cursor,
    ]),
  );
}

/**
 * Sessions that ran in exactly this directory. Meh does not tell a connector
 * which conversation it serves, but gives each one a worktree of its own.
 */
export function sessionsInDirectory(cwd: string): string[] {
  const sessions = new Set<string>();
  for (const cursor of loadCursors().values())
    if (cursor.cwd === cwd && cursor.session) sessions.add(cursor.session);
  return [...sessions];
}

/** The id under which Lore stores a harness's session. */
export function storedSessionID(native: string): string {
  const mapped = loadHeaderSessionIndex().findLast(
    (row) => row.headerSessionId === native,
  );
  return mapped?.sessionId ?? native;
}

/** Lets one process at a time do the first, long read. */
export function acquireSessionImportLease(owner: string): boolean {
  const now = Date.now();
  const value = JSON.stringify({ owner, until: now + LEASE_MS });
  const result = db()
    .query(
      `INSERT INTO kv_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE json_extract(value, '$.until') < ? OR json_extract(value, '$.owner') = ?`,
    )
    .run(LEASE_KEY, value, now, owner) as { changes: number };
  return Number(result.changes) > 0;
}

export function releaseSessionImportLease(owner: string): void {
  db()
    .query(
      "DELETE FROM kv_meta WHERE key = ? AND json_extract(value, '$.owner') = ?",
    )
    .run(LEASE_KEY, owner);
}

// --- Importing -------------------------------------------------------------

/**
 * Reads what is new in `files`. Stops at `deadline` (epoch ms) between two
 * batches and carries on from there the next time.
 */
export async function importSessionFiles(
  files: readonly SessionFile[],
  options: {
    deadline?: number;
    signal?: AbortSignal;
    onProgress?: (
      done: number,
      total: number,
      result: SessionImportResult,
    ) => void;
  } = {},
): Promise<SessionImportResult> {
  const result: SessionImportResult = {
    messages: 0,
    files: 0,
    left: 0,
    waiting: 0,
    failed: 0,
  };
  if (isHostedMode()) return result;
  const outOfTime = (): boolean =>
    options.signal?.aborted === true ||
    (options.deadline !== undefined && Date.now() >= options.deadline);

  const cursors = loadCursors();
  const changed = files.filter((file) => {
    const cursor = cursors.get(file.path);
    return cursor?.size !== file.size || cursor.mtime !== file.mtime;
  });
  if (changed.length === 0) return result;

  const gateway = gatewaySessions();
  // A deleted worktree still has the project it had when it was there.
  const projects = new Map<string, string>();
  for (const { cwd, project } of cursors.values())
    if (cwd && project) projects.set(cwd, project);
  let pausedAt = Date.now();
  for (const [index, file] of changed.entries()) {
    // Else many small files keep the program from answering, or from noticing
    // that it should stop.
    if (Date.now() - pausedAt > 50) {
      await pause();
      pausedAt = Date.now();
    }
    if (outOfTime()) {
      result.left += changed.length - index;
      break;
    }
    try {
      const outcome = await importFile(
        file,
        cursors.get(file.path),
        gateway,
        projects,
        result,
        outOfTime,
      );
      if (outcome !== "done") result[outcome]++;
    } catch (error) {
      result.failed++;
      // Paths and messages can name private projects, and logs are reported.
      log.warn(
        `session files: could not read a ${file.harness} file (${errorCode(error)})`,
      );
      // A broken file is not worth another try until it changes. Anything else,
      // such as a busy database, can work the next time.
      if (/^(Z_|ZSTD_|ERR_BUFFER_)/.test(errorCode(error)))
        skipUntilChanged(file);
    }
    options.onProgress?.(index + 1, changed.length, result);
  }
  return result;
}

function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

function skipUntilChanged({ path, size, mtime }: SessionFile): void {
  const cursor: Cursor = { size, mtime, offset: 0, tail: "" };
  setKV(CURSOR_PREFIX + path, JSON.stringify(cursor));
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return "code" in error ? String(error.code) : error.name;
}

interface GatewaySessions {
  byNative: Map<string, string>;
  /** The gateway handled a session in the last few minutes. */
  active: boolean;
}

function gatewaySessions(): GatewaySessions {
  const byNative = new Map(
    loadHeaderSessionIndex().map((row) => [row.headerSessionId, row.sessionId]),
  );
  const latest = db()
    .query(
      "SELECT MAX(updated_at) AS at FROM session_state WHERE header_session_id IS NOT NULL",
    )
    .get() as { at: number | null } | null;
  return {
    byNative,
    active: Date.now() - (latest?.at ?? 0) < 5 * GATEWAY_GRACE_MS,
  };
}

async function importFile(
  file: SessionFile,
  before: Cursor | undefined,
  gateway: GatewaySessions,
  projects: Map<string, string>,
  result: SessionImportResult,
  outOfTime: () => boolean,
): Promise<"done" | "left" | "waiting"> {
  const reader = openLines(file, before);
  try {
    const cursor: Cursor =
      before && reader.offset > 0
        ? { ...before }
        : { size: 0, mtime: 0, offset: 0, tail: "" };
    result.files++;
    let known: Set<string> | undefined;

    for (;;) {
      const batch = reader.next();
      const events: SessionEvent[] = [];
      for (const line of batch.lines) {
        const parsed = parseSessionLine(file.harness, line);
        cursor.native ??= parsed.facts?.sessionID;
        cursor.cwd ??= parsed.facts?.cwd;
        cursor.remote ??= parsed.facts?.gitRemote;
        cursor.ignore ||= parsed.facts?.ignore;
        events.push(...parsed.events);
      }

      if (!cursor.ignore && cursor.native && cursor.cwd) {
        cursor.project ??= existsSync(cursor.cwd)
          ? sessionProjectPath(cursor.cwd)
          : (projects.get(cursor.cwd) ??
            missingProjectPath(cursor.cwd, cursor.remote));
        if (!cursor.proxied) {
          const session =
            gateway.byNative.get(cursor.native) ??
            (cursor.session
              ? undefined
              : gatewaySession(cursor.project, events));
          cursor.proxied = session !== undefined;
          cursor.session = session ?? cursor.native;
        }
        if (
          (cursor.proxied || (gateway.active && !before)) &&
          Date.now() - file.mtime < GATEWAY_GRACE_MS
        )
          return "waiting";
        projects.set(cursor.cwd, cursor.project);
      }

      cursor.offset = batch.offset;
      cursor.tail = batch.tail;
      if (batch.last) {
        cursor.size = file.size;
        cursor.mtime = file.mtime;
      } else {
        // Leaves the file marked as changed, so that the rest is read later.
        cursor.size = -1;
      }
      const words = events.filter((event) => !isOwnRecall(event, cursor));
      if (cursor.proxied && cursor.session)
        known ??= storedLines(cursor.session);
      withSavepoint("import_session_file", () => {
        for (const event of words) {
          if (known && !isNew(event, known)) continue;
          if (storeEvent(event, cursor, file)) result.messages++;
        }
        setKV(CURSOR_PREFIX + file.path, JSON.stringify(cursor));
      });
      if (batch.last) return "done";
      if (outOfTime()) return "left";
      await pause();
    }
  } finally {
    reader.close();
  }
}

function isOwnRecall(event: SessionEvent, cursor: Cursor): boolean {
  if (event.kind === "call" && isLoreRecallTool(event.tool ?? "")) {
    if (event.callID) (cursor.recalls ??= []).push(event.callID);
    return true;
  }
  if (event.kind === "output" && event.callID) {
    const at = cursor.recalls?.indexOf(event.callID) ?? -1;
    if (at >= 0) {
      cursor.recalls?.splice(at, 1);
      return true;
    }
  }
  return false;
}

function storeEvent(
  event: SessionEvent,
  cursor: Cursor,
  file: SessionFile,
): boolean {
  const { session, project, cwd } = cursor;
  if (!session || !project || !event.text) return false;
  const base = {
    id: event.id,
    sessionID: session,
    time: { created: event.at || file.mtime },
  };
  const info: LoreMessage =
    event.kind === "user" || event.kind === "output"
      ? { ...base, role: "user", agent: file.harness }
      : {
          ...base,
          role: "assistant",
          parentID: "",
          modelID: "",
          providerID: "",
          mode: file.harness,
          path: { cwd: cwd ?? project, root: project },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        };
  const ids = { id: event.id, sessionID: session, messageID: event.id };
  const at = { start: base.time.created, end: base.time.created };
  const part: LorePart =
    event.kind === "user" || event.kind === "assistant"
      ? { ...ids, type: "text", text: event.text, time: at }
      : {
          ...ids,
          type: "tool",
          // The gateway also calls a tool's answer "result".
          tool: event.kind === "call" ? (event.tool ?? "tool") : "result",
          callID: event.callID ?? event.id,
          state: {
            status: "completed",
            input: {},
            output: event.text,
            title: "",
            metadata: {},
            time: at,
          },
        };
  return (
    temporal.store({
      projectPath: project,
      info,
      parts: [part],
      // Commands and their output are found by their words. Embedding years of
      // them would keep the gateway busy for hours, or cost money.
      embedding: part.type === "text" ? "backfill" : "none",
    }) !== undefined
  );
}

// --- Sessions that also went through the gateway ----------------------------

/**
 * Older gateway sessions do not say which harness session they were. The same
 * first prompt in the same project within two minutes gives them away.
 */
function gatewaySession(
  project: string,
  events: readonly SessionEvent[],
): string | undefined {
  const first = events.find((event) => event.kind === "user");
  if (!first?.at) return undefined;
  const row = db()
    .query(
      `SELECT session_id FROM temporal_messages
       WHERE project_id = ? AND created_at BETWEEN ? AND ? AND role = 'user'
         AND IFNULL(source_id, '') NOT LIKE '${temporal.SESSION_FILE_SOURCE}%' AND instr(content, ?) > 0 LIMIT 1`,
    )
    .get(
      ensureProject(project),
      first.at - GATEWAY_GRACE_MS,
      first.at + GATEWAY_GRACE_MS,
      first.text,
    ) as { session_id: string } | null;
  return row?.session_id;
}

function storedLines(session: string): Set<string> {
  const rows = db()
    .query("SELECT content FROM temporal_messages WHERE session_id = ?")
    .all(session) as Array<{ content: string }>;
  return new Set(rows.flatMap((row) => lines(row.content)));
}

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Tool calls and output are clipped differently here, so only words count. */
function isNew(event: SessionEvent, known: ReadonlySet<string>): boolean {
  return (
    (event.kind === "user" || event.kind === "assistant") &&
    lines(event.text).some((line) => !known.has(line))
  );
}

// --- Reading lines ---------------------------------------------------------

interface Batch {
  lines: string[];
  offset: number;
  tail: string;
  last: boolean;
}

function tailHash(bytes: Buffer): string {
  return createHash("sha256")
    .update(bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES)))
    .digest("hex")
    .slice(0, 16);
}

/** Reads whole lines in batches, from the cursor if the file only grew. */
function openLines(
  file: SessionFile,
  before: Cursor | undefined,
): { offset: number; next: () => Batch; close: () => void } {
  let read: (from: number, length: number) => Buffer;
  let close = (): void => {};
  let size: number;
  if (file.path.endsWith(".zst")) {
    const all = zstdDecompressSync(readFileSync(file.path), {
      maxOutputLength: MAX_ZSTD_BYTES,
    });
    size = all.length;
    read = (from, length) => all.subarray(from, from + length);
  } else {
    const fd = openSync(file.path, "r");
    close = () => closeSync(fd);
    size = file.size;
    read = (from, length) => {
      const bytes = Buffer.allocUnsafe(length);
      return bytes.subarray(0, readSync(fd, bytes, 0, length, from));
    };
  }

  const start = before?.offset ?? 0;
  const tailStart = Math.max(0, start - TAIL_BYTES);
  const grew =
    start > 0 &&
    start <= size &&
    tailHash(read(tailStart, start - tailStart)) === before?.tail;
  let offset = grew ? start : 0;
  let tail = grew ? (before?.tail ?? "") : "";

  const next = (): Batch => {
    let length = Math.min(CHUNK_BYTES, size - offset);
    let bytes = read(offset, length);
    let end = bytes.lastIndexOf(NEWLINE) + 1;
    // One line can be larger than a chunk.
    while (end === 0 && offset + length < size) {
      length = Math.min(length * 4, size - offset);
      bytes = read(offset, length);
      end = bytes.lastIndexOf(NEWLINE) + 1;
    }
    const lines: string[] = [];
    for (let from = 0; from < end;) {
      const to = bytes.indexOf(NEWLINE, from);
      if (to > from && to - from <= MAX_LINE_BYTES)
        lines.push(bytes.toString("utf8", from, to));
      from = to + 1;
    }
    if (end > 0) {
      offset += end;
      const back = Math.max(0, offset - TAIL_BYTES);
      tail = tailHash(read(back, offset - back));
    }
    // What follows the last newline is a line that is still being written.
    const last = end === 0 || offset + (bytes.length - end) >= size;
    return { lines, offset, tail, last };
  };
  return { offset, next, close };
}
