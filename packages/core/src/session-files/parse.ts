/**
 * Reads the lines of the session files that Claude Code and Codex keep on disk.
 *
 * Both formats are private to their makers and change without notice, so every
 * field is optional and unknown lines are skipped.
 */
import { createHash } from "node:crypto";
import { SESSION_FILE_SOURCE } from "../temporal";

export type SessionHarness = "claude-code" | "codex";

/** Something that was said or done, ready to be stored as one message. */
export interface SessionEvent {
  /** Stays the same when the file is read again, changes when the text does. */
  id: string;
  kind: "user" | "assistant" | "call" | "output";
  text: string;
  /** Tool name for `call`. */
  tool?: string;
  callID?: string;
  /** Epoch milliseconds, or 0 when the line does not say. */
  at: number;
}

export interface SessionFacts {
  sessionID?: string;
  cwd?: string;
  /** Remote URL as the harness recorded it, not normalized. */
  gitRemote?: string;
  /** The file is a subagent's transcript. Its result is in the parent. */
  ignore?: boolean;
}

export interface ParsedLine {
  facts?: SessionFacts;
  events: SessionEvent[];
}

const WORDS_CHARS = 100_000;
const CALL_CHARS = 400;
const OUTPUT_CHARS = 1500;

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optional(value: unknown): string | undefined {
  return text(value) || undefined;
}

function time(value: unknown): number {
  const at = Date.parse(text(value));
  return Number.isFinite(at) ? at : 0;
}

/** Keeps the start and the end, where the command and the error usually are. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const tail = Math.floor(max / 3);
  return `${value.slice(0, max - tail).toWellFormed()}\n[...]\n${value.slice(-tail).toWellFormed()}`;
}

/**
 * A pasted image or minified file is one endless word: nothing to search for,
 * and counting the tokens of 100,000 characters of it takes ten seconds.
 */
function plainWords(value: string): string {
  return clip(
    value.replace(/[\x21-\x7e]{2000,}/g, (run) => clip(run, 200)).trim(),
    WORDS_CHARS,
  );
}

function stripBlocks(value: string, tag: string): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let out = value;
  for (let from = out.indexOf(open); from >= 0; from = out.indexOf(open)) {
    const to = out.indexOf(close, from);
    out =
      to < 0
        ? out.slice(0, from)
        : out.slice(0, from) + out.slice(to + close.length);
  }
  return out;
}

function eventId(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return `${SESSION_FILE_SOURCE}${hash.digest("hex").slice(0, 32)}`;
}

/** Lore's own searches would otherwise match every later search for the words. */
export function isLoreRecallTool(name: string): boolean {
  return /lore/i.test(name) && /recall/i.test(name);
}

const CALL_FIELDS = [
  "description",
  "command",
  "cmd",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "prompt",
  "old_string",
  "new_string",
  "content",
];

function callText(input: unknown): string {
  if (typeof input === "string") return clip(input, CALL_CHARS);
  const fields = record(input);
  const parts = CALL_FIELDS.flatMap((key) => {
    const value = fields[key];
    if (typeof value === "string") return [value];
    if (Array.isArray(value))
      return [value.filter((v) => typeof v === "string").join(" ")];
    return [];
  });
  if (parts.length === 0 && Object.keys(fields).length > 0)
    parts.push(JSON.stringify(fields));
  return clip(parts.filter(Boolean).join("\n"), CALL_CHARS);
}

function outputText(content: unknown): string {
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? list(content)
            .map((block) => text(block.text))
            .filter(Boolean)
            .join("\n")
        : text(record(content).content);
  return clip(stripBlocks(raw, "system-reminder").trim(), OUTPUT_CHARS);
}

// --- Claude Code -----------------------------------------------------------

const CLAUDE_WRAPPERS = [
  "system-reminder",
  "local-command-caveat",
  "local-command-stdout",
  "command-name",
  "command-message",
  "task-notification",
  "ide_opened_file",
  "ide_selection",
];

/** Removes what Claude Code adds around the user's words. */
function claudeText(value: string): string {
  let out = value;
  for (const tag of CLAUDE_WRAPPERS) out = stripBlocks(out, tag);
  out = plainWords(out);
  return out.startsWith("[Request interrupted by user") ? "" : out;
}

function claudeLine(line: Json): ParsedLine {
  const speaker = line.type;
  if (speaker !== "user" && speaker !== "assistant") return { events: [] };
  if (line.isSidechain === true || line.isMeta === true) return { events: [] };
  const parsed: ParsedLine = {
    facts: { sessionID: optional(line.sessionId), cwd: optional(line.cwd) },
    events: [],
  };
  // The lines that a summary replaces stay in the file, so it adds nothing.
  if (line.isCompactSummary === true || line.isApiErrorMessage === true)
    return parsed;

  const at = time(line.timestamp);
  const origin = text(line.uuid) || text(line.timestamp);
  const content = record(line.message).content;
  const blocks =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : list(content);
  blocks.forEach((block, index) => {
    const id = (raw: unknown) =>
      eventId([origin, String(index), JSON.stringify(raw) ?? ""]);
    switch (block.type) {
      case "text": {
        const words = claudeText(text(block.text));
        if (words)
          parsed.events.push({
            id: id(block.text),
            kind: speaker,
            text: words,
            at,
          });
        break;
      }
      case "tool_use":
        parsed.events.push({
          id: id(block.input),
          kind: "call",
          tool: text(block.name) || "tool",
          callID: optional(block.id),
          text: callText(block.input),
          at,
        });
        break;
      case "tool_result":
        parsed.events.push({
          id: id(block.content),
          kind: "output",
          callID: optional(block.tool_use_id),
          text: outputText(block.content),
          at,
        });
        break;
    }
  });
  return parsed;
}

// --- Codex -----------------------------------------------------------------

const CODEX_CONTEXT =
  /^\s*(?:# AGENTS\.md instructions|<(?:environment_context|user_instructions|turn_aborted|skill|subagent_notification|INSTRUCTIONS)>)/;

function codexLine(line: Json): ParsedLine {
  const payload = record(line.payload);
  if (line.type === "session_meta") {
    // The import fixtures have these fields one level deeper, real files do not.
    const meta = { ...payload, ...record(payload.meta) };
    const subagent =
      record(meta.source).subagent !== undefined ||
      meta.thread_source === "subagent";
    return {
      facts: {
        sessionID: optional(meta.id),
        cwd: optional(meta.cwd),
        gitRemote: optional(record(meta.git).repository_url),
        ...(subagent ? { ignore: true } : {}),
      },
      events: [],
    };
  }
  if (line.type !== "response_item") return { events: [] };

  const at = time(line.timestamp);
  const id = (raw: unknown) =>
    eventId([
      text(line.timestamp),
      text(payload.type),
      JSON.stringify(raw) ?? "",
    ]);
  const callID = optional(payload.call_id);
  const call = (name: string, input: unknown, raw: unknown): ParsedLine => ({
    events: [
      {
        id: id(raw),
        kind: "call",
        tool: name,
        callID,
        text: callText(input),
        at,
      },
    ],
  });
  switch (payload.type) {
    case "message": {
      const role = payload.role;
      if (role !== "user" && role !== "assistant") return { events: [] };
      const parts =
        typeof payload.content === "string"
          ? [payload.content]
          : list(payload.content).map((part) => text(part.text));
      const words = plainWords(
        parts
          // Codex sends instructions and environment details as user messages.
          .filter(
            (part) => part && !(role === "user" && CODEX_CONTEXT.test(part)),
          )
          .join("\n"),
      );
      if (!words) return { events: [] };
      return {
        events: [{ id: id(payload.content), kind: role, text: words, at }],
      };
    }
    case "function_call": {
      const raw = text(payload.arguments);
      let input: unknown = raw;
      try {
        input = JSON.parse(raw);
      } catch {
        // Not JSON, so search the arguments as they are.
      }
      const space = text(payload.namespace);
      return call(`${space}${text(payload.name)}` || "tool", input, raw);
    }
    case "custom_tool_call":
      return call(text(payload.name) || "tool", payload.input, payload.input);
    case "local_shell_call":
      return call("shell", payload.action, payload.action);
    case "function_call_output":
    case "custom_tool_call_output":
      return {
        events: [
          {
            id: id([callID, payload.output]),
            kind: "output",
            callID,
            text: outputText(payload.output),
            at,
          },
        ],
      };
    default:
      return { events: [] };
  }
}

export function parseSessionLine(
  harness: SessionHarness,
  line: string,
): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { events: [] };
  }
  return harness === "codex"
    ? codexLine(record(value))
    : claudeLine(record(value));
}
