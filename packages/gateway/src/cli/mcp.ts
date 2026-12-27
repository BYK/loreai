/**
 * `lore mcp`: recall for agents that do not run through the gateway.
 *
 * An agent starts this program and talks newline-delimited JSON-RPC to it over
 * stdio. It opens no port, needs no gateway and calls no model. Only protocol
 * messages may go to stdout.
 *
 * Codex does not wait for a slow server: its first request then goes out
 * without the tool. So this file has to load in an instant, and introduces the
 * tool while the engine, which takes more than a second, is still to be loaded.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { RECALL_TOOL_INPUT_SCHEMA, RECALL_TOOL_NAME } from "@loreai/core";
import { readPortFile } from "../portfile";
import { VERSION } from "./version";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** Loading blocks everything else, so the agent's opening questions go first. */
const ENGINE_DELAY_MS = 100;

// Roam shows its agents only the first 110 or so characters.
const INSTRUCTIONS =
  `Search the user's earlier Claude Code, Codex and Meh sessions before you ask or investigate. ` +
  `Call \`${RECALL_TOOL_NAME}\` before asking the user something they may have told an agent before, ` +
  `when they refer to earlier work, and before you repeat an investigation.`;

const DESCRIPTION =
  "Search the user's memory for this project: what was said and done in earlier Claude Code, " +
  "Codex and Meh sessions, and the knowledge kept from them. Finds decisions and their reasons, " +
  "preferences, errors and their fixes, commands and file paths. Use a few specific words, as in " +
  '"postgres pool timeout". To read a result in full, pass its ID as `id`. Use scope "session" ' +
  "for what was lost when this session was compacted. Memory can be out of date, so check the " +
  "files before you rely on it for current code.";

// OpenAI rejects a request with `anyOf` at the top of a tool's schema, and Roam
// then shows no arguments at all. The engine checks the arguments anyway.
const { anyOf: _anyOf, ...INPUT_SCHEMA } = RECALL_TOOL_INPUT_SCHEMA;

const TOOL = {
  name: RECALL_TOOL_NAME,
  title: "Search earlier sessions",
  description: DESCRIPTION,
  inputSchema: INPUT_SCHEMA,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  // Claude Code then lists it up front and not behind its tool search.
  _meta: { "anthropic/alwaysLoad": true },
};

export type Json = Record<string, unknown>;

export interface RecallEngine {
  /** Takes the `params` of a `tools/call` request. */
  call(params: Json): Promise<string>;
  stop(): Promise<void>;
}

export function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
}

/** Lore's gateway gives the agents behind it a recall tool of its own. */
function runsThroughGateway(): boolean {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return false;
  /**
   * Address of a remote Lore gateway. Agents started with `lore run`, the
   * OpenCode and Pi plugins and most CLI commands then use it instead of a
   * gateway and database on this computer.
   */
  const remote = process.env.LORE_REMOTE_URL;
  if (base === remote) return true;
  try {
    const url = new URL(base);
    return (
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      Number(url.port) === readPortFile()
    );
  } catch {
    return false;
  }
}

/** Returns nothing for a notification, which gets no answer. */
export async function answer(
  message: unknown,
  call: RecallEngine["call"],
  hidden = false,
): Promise<Json | undefined> {
  const { id, method, params } = record(message);
  if (id === undefined || typeof method !== "string") return undefined;
  const reply = (body: Json): Json => ({ jsonrpc: "2.0", id, ...body });
  switch (method) {
    case "initialize": {
      const asked = record(params).protocolVersion;
      const known = PROTOCOLS.find((version) => version === asked);
      return reply({
        result: {
          protocolVersion: known ?? PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "lore", version: VERSION },
          ...(hidden ? {} : { instructions: INSTRUCTIONS }),
        },
      });
    }
    case "ping":
      return reply({ result: {} });
    case "tools/list":
      return reply({ result: { tools: hidden ? [] : [TOOL] } });
    case "tools/call": {
      const request = record(params);
      if (request.name !== RECALL_TOOL_NAME)
        return reply({ error: { code: -32602, message: "Unknown tool" } });
      const text = await call(request);
      return reply({ result: { content: [{ type: "text", text }] } });
    }
    default:
      return reply({ error: { code: -32601, message: "Method not found" } });
  }
}

/** Serves until the agent closes our input. */
export async function serveMcp(
  loadEngine: () => Promise<RecallEngine>,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const hidden = runsThroughGateway();
  let engine: Promise<RecallEngine> | undefined;
  const start = (): Promise<RecallEngine> =>
    (engine ??= loadEngine().catch((error: unknown) => {
      engine = undefined;
      throw error;
    }));
  // Old sessions are then read before the first search needs them.
  const timer = setTimeout(() => {
    if (!hidden) start().catch(() => {});
  }, ENGINE_DELAY_MS);
  const call = async (params: Json): Promise<string> =>
    (await start()).call(params);

  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const work = respond(line, output, (request) =>
      answer(request, call, hidden),
    ).finally(() => pending.delete(work));
    pending.add(work);
  }
  clearTimeout(timer);
  await Promise.all(pending);
  await (await engine)?.stop();
}

async function respond(
  line: string,
  output: Writable,
  reply: (request: unknown) => Promise<Json | undefined>,
): Promise<void> {
  let message: Json | undefined;
  try {
    message = await reply(JSON.parse(line));
  } catch (error) {
    const parsing = error instanceof SyntaxError;
    message = {
      jsonrpc: "2.0",
      id: parsing ? null : record(JSON.parse(line)).id,
      error: parsing
        ? { code: -32700, message: "Parse error" }
        : { code: -32603, message: "Lore could not search its memory" },
    };
  }
  if (message) output.write(`${JSON.stringify(message)}\n`);
}
