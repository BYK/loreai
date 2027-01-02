/**
 * The session record, as fixed in contracts/session-record.md: one message or event of a
 * conversation. Change that file and its examples first. Nothing writes these yet.
 */
import { createHash } from "node:crypto";
import { buildAad } from "./crypto/envelope";
import type { Place, SignedBody } from "./crypto/sealed-record";

interface Extra {
  /** Newer versions add fields. Keep them when passing a record on. */
  [field: string]: unknown;
}

export interface Sender extends Extra {
  type: "person" | "agent" | "service";
  /** For an agent or service, the person it acts for. Missing while nobody is signed in. */
  account?: string;
  name?: string;
  model?: string;
}

export interface Source extends Extra {
  harness: string;
  session?: string;
  entry?: string;
}

interface PartBase extends Extra {
  /** The text was shortened before it was stored. */
  clipped?: boolean;
}

/** A new file has no `before`, a deleted one no `after`. */
export interface FileChange extends Extra {
  path: string;
  before?: string;
  after?: string;
}

export type RecordPart = PartBase &
  (
    | { type: "text" | "thinking" | "summary"; text: string }
    | {
        type: "call";
        tool: string;
        input: string;
        call?: string;
        title?: string;
        changes?: FileChange[];
      }
    | { type: "output"; text: string; call?: string; error?: boolean }
    | { type: "answer"; text: string; call?: string }
    | {
        type: "end";
        /** "stopped", "failed", "limit" or "refused". Later versions may add others. */
        reason: string;
        text?: string;
      }
    | {
        type: "file";
        media: string;
        name?: string;
        bytes: number;
        sha256: string;
        records?: string[];
      }
  );

/** A part that this version doesn't know. It is kept, and not shown. */
export type UnknownPart = Extra & { type: string };

export interface SessionRecord extends Extra {
  v: 1;
  id: string;
  thread: string;
  project: string;
  /** Milliseconds since 1970. Missing when unknown. */
  at?: number;
  after?: string;
  sender: Sender;
  source: Source;
  parts: Array<RecordPart | UnknownPart>;
}

const hashId = (...parts: string[]): string =>
  createHash("sha256")
    .update(buildAad(...parts))
    .digest("base64url");

/** The record ID for an entry of a harness's own session file. */
export function recordId(
  harness: string,
  session: string,
  entry: string,
): string {
  return hashId("lore-message-v1", harness, session, entry);
}

/** The thread of a harness session that Lore did not start. */
export function threadOfSession(harness: string, session: string): string {
  return hashId("lore-thread-v1", harness, session);
}

/** The entry ID for a line to which the harness gives none of its own. */
export function entryOfLine(line: string): string {
  return createHash("sha256").update(line, "utf8").digest("base64url");
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function fail(what: string): never {
  throw new Error(`session record: ${what}`);
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

type Check = (value: unknown) => boolean;

const text: Check = (v) => typeof v === "string" && v.isWellFormed();
const id: Check = (v) => typeof v === "string" && ID.test(v);
const count: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const flag: Check = (v) => typeof v === "boolean";
const digest: Check = (v) =>
  typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);

function check(
  value: Record<string, unknown>,
  what: string,
  required: Record<string, Check>,
  optional: Record<string, Check>,
): void {
  for (const [key, ok] of Object.entries(required))
    if (!ok(value[key])) fail(`${what}.${key} is missing or wrong`);
  for (const [key, ok] of Object.entries(optional))
    if (value[key] !== undefined && !ok(value[key]))
      fail(`${what}.${key} is wrong`);
}

const changes: Check = (v) =>
  Array.isArray(v) &&
  v.every((change) => {
    check(
      object(change, "a change"),
      "change",
      { path: text },
      { before: text, after: text },
    );
    return true;
  });

const PARTS: Record<
  string,
  { required: Record<string, Check>; optional: Record<string, Check> }
> = {
  text: { required: { text }, optional: {} },
  thinking: { required: { text }, optional: {} },
  summary: { required: { text }, optional: {} },
  call: {
    required: { tool: text, input: text },
    optional: { call: text, title: text, changes },
  },
  output: { required: { text }, optional: { call: text, error: flag } },
  answer: { required: { text }, optional: { call: text } },
  end: { required: { reason: text }, optional: { text } },
  file: {
    required: { media: text, bytes: count, sha256: digest },
    optional: {
      name: text,
      records: (v) => Array.isArray(v) && v.every((r) => id(r)),
    },
  },
};

/** Check a record, and return it unchanged. Throws if it breaks the format. */
export function parseSessionRecord(value: unknown): SessionRecord {
  const record = object(value, "it");
  if (record.v !== 1) fail(`unknown version ${String(record.v)}`);
  check(
    record,
    "record",
    { id, thread: id, project: id, parts: Array.isArray },
    { at: count, after: id },
  );
  const sender = object(record.sender, "sender");
  check(
    sender,
    "sender",
    { type: (v) => v === "person" || v === "agent" || v === "service" },
    { account: id, name: text, model: text },
  );
  check(
    object(record.source, "source"),
    "source",
    { harness: text },
    { session: text, entry: text },
  );
  for (const entry of record.parts as unknown[]) {
    const part = object(entry, "a part");
    check(part, "part", { type: text }, { clipped: flag });
    const known = Object.hasOwn(PARTS, part.type as string)
      ? PARTS[part.type as string]
      : undefined;
    if (known) check(part, "part", known.required, known.optional);
    // Only people give answers, and what a tool returned is never a person's words.
    if (part.type === "answer" && sender.type !== "person")
      fail("only a person can answer");
    if (part.type === "output" && sender.type === "person")
      fail("a person can't be the sender of a tool's output");
  }
  return value as SessionRecord;
}

/**
 * Read the body of a sealed record of kind "messages". `account` is the member whose key
 * signed it: nobody can bring in messages under another name, or for another thread.
 */
export function parseMessages(
  place: Place,
  { body }: SignedBody,
  account: string,
): SessionRecord[] {
  if (place.kind !== "messages") fail(`"${place.kind}" holds no messages`);
  if (body.length === 0) return [];
  const json = new TextDecoder("utf-8", { fatal: true }).decode(body);
  const { records } = object(JSON.parse(json), "the body");
  if (!Array.isArray(records)) fail("the body has no records");
  return records.map((value) => {
    const record = parseSessionRecord(value);
    if (record.thread !== place.thread) fail("belongs to another thread");
    if (record.sender.account !== account) fail("names another sender");
    return record;
  });
}
