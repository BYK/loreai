/**
 * Claude binds every thinking block to the exact system prompt, tools and
 * messages that came before it. If a later request changes any of those, the
 * API drops the block or rejects the request with a 400 (see
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks).
 *
 * These tests drive the full HTTP path against a fake upstream that applies the
 * same rule: it remembers the prefix each signature was produced from and
 * compares it on every later request. It also notices thinking that the client
 * sent and the gateway silently left out.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDatabasePath } from "../../core/test/helpers/test-db-path";
import { RECALL_TOOL_NAME } from "../src/recall";
import { loopbackRequest } from "./helpers/loopback-request";

type Block = Record<string, unknown> & { type: string };
type Message = { role: string; content: Block[] };
type Body = {
  model: string;
  stream?: boolean;
  system?: string | Block[];
  tools?: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: string | Block[] }>;
};

const thinking = (text: string): Block => ({
  type: "thinking",
  thinking: text,
});
const text = (value: string): Block => ({ type: "text", text: value });
let nextId = 0;
const call = (name: string, input: unknown): Block => ({
  type: "tool_use",
  id: `toolu_${++nextId}`,
  name,
  input,
});
const bash = (command: string): Block => call("bash", { command });
const recall = (query: string): Block => call(RECALL_TOOL_NAME, { query });

const isThinking = (block: Block): boolean =>
  block.type === "thinking" || block.type === "redacted_thinking";
const signatureOf = (block: Block): string =>
  String(block.signature ?? block.data);
const blocksOf = (content: string | Block[]): Block[] =>
  typeof content === "string" ? [text(content)] : content;

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, withoutCacheControl(item)]),
  );
}

/** Everything a thinking block at this position is bound to. */
function prefixOf(body: Body, messageIndex: number, blockIndex: number) {
  const messages: Message[] = [];
  body.messages.slice(0, messageIndex + 1).forEach((message, index) => {
    const blocks = blocksOf(message.content)
      .slice(0, index === messageIndex ? blockIndex : undefined)
      .filter((block) => !isThinking(block));
    const last = messages.at(-1);
    if (last?.role === message.role) last.content.push(...blocks);
    else if (blocks.length > 0)
      messages.push({ role: message.role, content: [...blocks] });
  });
  return JSON.stringify(
    withoutCacheControl({
      system: body.system,
      tools: body.tools,
      messages,
    }),
  );
}

/** Answers requests from a script and checks every thinking block it is sent. */
class FakeClaude {
  readonly requests: Body[] = [];
  readonly problems: string[] = [];
  /** Thinking signatures in the client's own copy of the conversation. */
  clientSignatures: string[] = [];
  script: Block[][] = [];
  /** Input size to report for the next requests, then 1,000 again. */
  inputTokens: number[] = [];
  private readonly minted = new Map<string, string>();

  handle(body: Body): Response {
    this.requests.push(body);
    const label = `request ${this.requests.length}`;
    const received = new Set<string>();
    body.messages.forEach((message, messageIndex) =>
      blocksOf(message.content).forEach((block, blockIndex) => {
        if (!isThinking(block)) return;
        const signature = signatureOf(block);
        received.add(signature);
        if (
          this.minted.get(signature) !==
          prefixOf(body, messageIndex, blockIndex)
        )
          this.problems.push(`${label}: ${signature} no longer matches`);
      }),
    );
    for (const signature of this.clientSignatures) {
      if (!received.has(signature))
        this.problems.push(`${label}: ${signature} was left out`);
    }
    const blocks = this.script.shift();
    if (!blocks) throw new Error("the gateway sent an unexpected request");
    return this.respond(body, blocks);
  }

  private respond(body: Body, script: Block[]): Response {
    const content = script.map((block, index): Block => {
      if (!isThinking(block)) return block;
      const signature = `${block.type}-${++nextId}`;
      this.minted.set(
        signature,
        prefixOf(
          {
            ...body,
            messages: [
              ...body.messages,
              { role: "assistant", content: script },
            ],
          },
          body.messages.length,
          index,
        ),
      );
      return block.type === "thinking"
        ? { ...block, signature }
        : { type: "redacted_thinking", data: signature };
    });
    const stopReason =
      script.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn";
    const message = {
      id: `msg_${++nextId}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [] as Block[],
      stop_reason: null as string | null,
      stop_sequence: null,
      usage: {
        input_tokens: this.inputTokens.shift() ?? 1_000,
        output_tokens: 0,
      },
    };
    if (!body.stream) {
      return Response.json({
        ...message,
        content,
        stop_reason: stopReason,
        usage: { ...message.usage, output_tokens: 20 },
      });
    }
    const events: Array<Record<string, unknown> & { type: string }> = [
      { type: "message_start", message },
    ];
    content.forEach((block, index) => {
      const deltas: Block[] = [];
      let start = block;
      if (block.type === "text") {
        start = { type: "text", text: "" };
        deltas.push({ type: "text_delta", text: block.text });
      } else if (block.type === "thinking") {
        start = { type: "thinking", thinking: "", signature: "" };
        deltas.push(
          { type: "thinking_delta", thinking: block.thinking },
          { type: "signature_delta", signature: block.signature },
        );
      } else if (block.type === "tool_use") {
        start = { ...block, input: {} };
        deltas.push({
          type: "input_json_delta",
          partial_json: JSON.stringify(block.input),
        });
      }
      events.push({ type: "content_block_start", index, content_block: start });
      for (const delta of deltas)
        events.push({ type: "content_block_delta", index, delta });
      events.push({ type: "content_block_stop", index });
    });
    events.push(
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 20 },
      },
      { type: "message_stop" },
    );
    return new Response(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
}

/** Parse the SSE reply into one list of blocks per message envelope. */
function parseEnvelopes(sse: string): Block[][] {
  const envelopes: Block[][] = [];
  let block: Block = text("");
  let json = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
    const delta = event.delta as Record<string, string> | undefined;
    if (event.type === "message_start") envelopes.push([]);
    else if (event.type === "content_block_start") {
      block = { ...(event.content_block as Block) };
      json = "";
    } else if (event.type === "content_block_delta" && delta) {
      if (delta.type === "text_delta") block.text += delta.text;
      if (delta.type === "thinking_delta") block.thinking += delta.thinking;
      if (delta.type === "signature_delta") block.signature = delta.signature;
      if (delta.type === "input_json_delta") json += delta.partial_json;
    } else if (event.type === "content_block_stop") {
      if (block.type === "tool_use") block.input = JSON.parse(json || "{}");
      envelopes.at(-1)?.push(block);
    }
  }
  return envelopes;
}

/** Cache breakpoints sit on the newest message and move on every turn. */
function withBreakpoint(messages: Message[]): Message[] {
  return messages.map((message, index) =>
    index < messages.length - 1
      ? message
      : {
          ...message,
          content: message.content.map((block, blockIndex) =>
            blockIndex < message.content.length - 1
              ? block
              : { ...block, cache_control: { type: "ephemeral" } },
          ),
        },
  );
}

type Client = {
  /** Keep each message envelope as its own assistant message. */
  split?: boolean;
  stream?: boolean;
  /** Extra headers, such as the upstream address the plugins add. */
  headers?: Record<string, string>;
};

type Session = {
  claude: FakeClaude;
  /** Run one client turn: the script holds one entry per upstream call. */
  turn(script: Block[][]): Promise<void>;
  learn(content: string): Promise<void>;
};

describe("preserved thinking", () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  async function startSession(client: Client = {}): Promise<Session> {
    const previous = {
      db: process.env.LORE_DB_PATH,
      port: process.env.LORE_LISTEN_PORT,
    };
    process.env.LORE_DB_PATH = createTestDatabasePath("preserved-thinking");
    process.env.LORE_LISTEN_PORT = "0";
    const projectPath = mkdtempSync(join(tmpdir(), "preserved-thinking-"));
    writeFileSync(
      join(projectPath, ".lore.json"),
      JSON.stringify({ search: { queryExpansion: false } }),
    );
    const { setUpstreamInterceptor, resetPipelineState } =
      await import("../src/pipeline");
    const { startServer } = await import("../src/server");
    const { loadConfig } = await import("../src/config");
    const core = await import("@loreai/core");
    core.close();
    await resetPipelineState();
    await core.load(projectPath);
    const entryId = core.ltm.create({
      projectPath,
      scope: "project",
      category: "gotcha",
      title: "Kafka consumer bootstrap",
      content: "The kafka consumer must register handlers before connect.",
    });
    const config = loadConfig();
    config.remoteGateway = false;
    config.hostedMode = false;
    const server = await startServer(config);
    const claude = new FakeClaude();
    setUpstreamInterceptor(async (body: unknown) => {
      const request = body as Body;
      // Background work has no tools and is not part of the conversation.
      if (!request.tools?.length) {
        return Response.json({
          id: "msg_worker",
          type: "message",
          role: "assistant",
          model: request.model,
          content: [text("none")],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return claude.handle(request);
    });
    stop = async () => {
      setUpstreamInterceptor(undefined);
      await server.stop();
      core.close();
      await resetPipelineState();
      rmSync(projectPath, { recursive: true, force: true });
      if (previous.db === undefined) delete process.env.LORE_DB_PATH;
      else process.env.LORE_DB_PATH = previous.db;
      if (previous.port === undefined) delete process.env.LORE_LISTEN_PORT;
      else process.env.LORE_LISTEN_PORT = previous.port;
    };

    const messages: Message[] = [
      {
        role: "user",
        content: [text("Explain the kafka consumer bootstrap in this service")],
      },
    ];
    const sessionId = `preserved-thinking-${++nextId}`;
    return {
      claude,
      async learn(content) {
        core.ltm.update(entryId, { content });
      },
      async turn(script) {
        claude.script = [...script];
        const response = await loopbackRequest(
          `http://127.0.0.1:${server.port}/v1/messages`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer test",
              "anthropic-version": "2023-06-01",
              "x-lore-project": projectPath,
              "x-lore-provider": "anthropic",
              "x-lore-session-id": sessionId,
              ...client.headers,
            },
            body: JSON.stringify({
              model: "claude-opus-4-6",
              max_tokens: 1024,
              stream: client.stream ?? true,
              system: `You are a coding agent. ${"Follow the project conventions and keep changes small. ".repeat(80)}`,
              messages: withBreakpoint(messages),
              tools: [
                {
                  name: "bash",
                  description: "Run a command",
                  input_schema: {
                    type: "object",
                    properties: { command: { type: "string" } },
                  },
                },
              ],
            }),
          },
        );
        const raw = await response.text();
        expect(response.status, raw).toBe(200);
        expect(claude.script, "unused upstream replies").toEqual([]);
        const envelopes =
          client.stream === false
            ? [(JSON.parse(raw) as { content: Block[] }).content]
            : parseEnvelopes(raw);
        const replies = client.split ? envelopes : [envelopes.flat()];
        for (const content of replies)
          messages.push({ role: "assistant", content });
        const reply = envelopes.flat();
        claude.clientSignatures.push(
          ...reply.filter(isThinking).map(signatureOf),
        );
        const calls = reply.filter((block) => block.type === "tool_use");
        messages.push({
          role: "user",
          content: calls.length
            ? calls.map((block) => ({
                type: "tool_result",
                tool_use_id: block.id,
                content: `ok ${String(block.id)}`,
              }))
            : [text("Go on")],
        });
      },
    };
  }

  const step = (n: number): Block[][] => [
    [thinking(`step${n}`), text(`Step ${n}.`), bash(`ls ${n}`)],
  ];
  const wire = (body: Body): string => JSON.stringify(body.messages);

  test("a memory update during a tool loop leaves earlier messages alone", async () => {
    const session = await startSession();
    await session.turn(step(1));
    await session.turn(step(2));
    await session.learn(
      "The kafka consumer must exit on unhandled rejections.",
    );
    await session.turn(step(3));
    await session.turn(step(4));

    expect(session.claude.problems).toEqual([]);
    // Both versions of the entry reached the model, each in its own update.
    const last = wire(session.claude.requests.at(-1)!);
    expect(last.match(/Lore knowledge update/g)).toHaveLength(2);
    expect(last).toContain("register handlers before connect");
    expect(last).toContain("exit on unhandled rejections");
    // A request must end with a user message, or the model ends its turn early.
    for (const request of session.claude.requests)
      expect(request.messages.at(-1)?.role).toBe("user");
  });

  const followUps: Array<[string, Block[][]]> = [
    [
      "after thinking",
      [
        [thinking("before"), recall("kafka")],
        [thinking("after"), text("Found it."), bash("cat a")],
      ],
    ],
    [
      "after thinking and text",
      [
        [thinking("before"), text("Checking memory."), recall("kafka")],
        [thinking("after"), text("Found it."), bash("cat b")],
      ],
    ],
    [
      "when the follow-up is only thinking and a tool call",
      [
        [thinking("before"), recall("kafka")],
        [thinking("after"), bash("cat c")],
      ],
    ],
    [
      "twice in one turn",
      [
        [text("Checking memory."), recall("kafka")],
        [thinking("between"), text("Once more."), recall("kafka consumer")],
        [thinking("after"), text("Found it."), bash("cat d")],
      ],
    ],
    [
      "with redacted thinking",
      [
        [{ type: "redacted_thinking" }, recall("kafka")],
        [{ type: "redacted_thinking" }, text("Found it."), bash("cat e")],
      ],
    ],
  ];
  const clients: Array<[string, Client]> = [
    ["a client that merges envelopes", {}],
    ["a client that keeps envelopes apart", { split: true }],
  ];

  describe.each(clients)("recall with %s", (_name, client) => {
    test.each(followUps)("%s is replayed as it was sent", async (_, script) => {
      const session = await startSession(client);
      await session.turn(script);
      await session.turn(step(2));
      await session.turn(script.map((blocks) => blocks.map(renewId)));
      await session.turn(step(4));

      expect(session.claude.problems).toEqual([]);
      // Every recall is still in the conversation, with its result.
      const recalls = script
        .flat()
        .filter((block) => block.name === RECALL_TOOL_NAME).length;
      const last = wire(session.claude.requests.at(-1)!);
      expect(last.match(/## Recall Results/g)).toHaveLength(recalls * 2);
    });
  });

  test("a memory update before a new user message leaves earlier messages alone", async () => {
    const session = await startSession();
    await session.turn(step(1));
    await session.turn([[thinking("answer"), text("All done.")]]);
    await session.learn(
      "The kafka consumer must exit on unhandled rejections.",
    );
    await session.turn(step(3));
    await session.turn(step(4));

    expect(session.claude.problems).toEqual([]);
    expect(wire(session.claude.requests.at(-1)!)).toContain(
      "exit on unhandled rejections",
    );
  });

  test("a recall beside a client tool call is replayed unchanged", async () => {
    const session = await startSession();
    await session.turn([
      [thinking("before"), text("Two things."), bash("ls"), recall("kafka")],
    ]);
    await session.turn(step(2));
    await session.turn(step(3));

    expect(session.claude.problems).toEqual([]);
    expect(wire(session.claude.requests.at(-1)!)).toContain(
      "## Recall Results",
    );
  });

  test("a recall in a non-streamed reply leaves earlier messages alone", async () => {
    const session = await startSession({ stream: false });
    await session.turn(step(1));
    await session.turn([
      [thinking("before"), text("Checking memory."), recall("kafka")],
      [thinking("after"), text("Found it."), bash("cat g")],
    ]);
    await session.turn(step(3));

    expect(session.claude.problems).toEqual([]);
  });

  test("the last recall the budget allows is replayed as it was sent", async () => {
    // A route Lore can't verify has a fixed budget of 128,000 tokens.
    const session = await startSession({
      headers: {
        "x-lore-provider": "github-copilot",
        "x-lore-upstream-url": "https://api.githubcopilot.com",
        "x-lore-upstream-path": "/v1/messages",
      },
    });
    await session.turn(step(1));
    session.claude.inputTokens = [121_000];
    await session.turn([
      [thinking("before"), recall("kafka")],
      [thinking("after"), text("Found it."), bash("cat f")],
    ]);
    await session.turn(step(3));

    expect(wire(session.claude.requests[2])).toContain(
      "The recall budget for this turn has been used",
    );
    expect(session.claude.problems).toEqual([]);
  });
});

function renewId(block: Block): Block {
  return block.type === "tool_use"
    ? { ...block, id: `toolu_${++nextId}` }
    : block;
}
