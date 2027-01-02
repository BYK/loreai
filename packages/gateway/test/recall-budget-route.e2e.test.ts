import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDatabasePath } from "../../core/test/helpers/test-db-path";
import { loadConfig } from "../src/config";
import { resetPipelineState, setUpstreamInterceptor } from "../src/pipeline";
import { RECALL_REFUSED_TEXT, RECALL_TOOL_NAME } from "../src/recall";
import { startServer } from "../src/server";
import { loopbackRequest } from "./helpers/loopback-request";

// The OpenCode and Pi plugins name the intercepted upstream on every request.
// A session past the 128K floor may recall twice only when that upstream is
// recognized as the provider's own.
const SESSION_TOKENS = 216_000;
const ANSWER = "final answer";
const FINAL_NOTE = "The recall budget for this turn has been used";

let server: Awaited<ReturnType<typeof startServer>>;
let project: string;
let bodies: string[] = [];
let session = 0;
const savedEnv = {
  LORE_DB_PATH: process.env.LORE_DB_PATH,
  LORE_LISTEN_PORT: process.env.LORE_LISTEN_PORT,
};

beforeAll(async () => {
  process.env.LORE_DB_PATH = createTestDatabasePath("recall-budget-route");
  process.env.LORE_LISTEN_PORT = "0";
  project = mkdtempSync(join(tmpdir(), "lore-recall-budget-route-"));
  writeFileSync(
    join(project, ".lore.json"),
    JSON.stringify({ search: { queryExpansion: false } }),
  );
  const core = await import("@loreai/core");
  core.close();
  await resetPipelineState();
  await core.load(project);
  core.ltm.create({
    projectPath: project,
    scope: "project",
    category: "gotcha",
    title: "Kafka consumer bootstrap",
    content: "The kafka consumer must register handlers before connect.",
  });
  const config = loadConfig();
  config.remoteGateway = false;
  config.hostedMode = false;
  server = await startServer(config);
});

afterAll(async () => {
  setUpstreamInterceptor(undefined);
  await server?.stop();
  await resetPipelineState();
  (await import("@loreai/core")).close();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(project, { recursive: true, force: true });
});

beforeEach(() => {
  bodies = [];
  setUpstreamInterceptor(async (upstream) => {
    const body = upstream as {
      model: string;
      stream?: boolean;
      tools?: unknown[];
    };
    if (!body.tools) return Response.json({ error: "unused" }, { status: 400 });
    bodies.push(JSON.stringify(body));
    const call = bodies.length;
    const recall = { query: `kafka consumer ${call}` };
    const tool = {
      type: "tool_use",
      id: `toolu_${call}`,
      name: RECALL_TOOL_NAME,
    };
    const stop_reason = call <= 2 ? "tool_use" : "end_turn";
    const message = {
      id: `msg_${call}`,
      type: "message",
      role: "assistant",
      model: body.model,
      stop_sequence: null,
    };
    if (!body.stream)
      return Response.json({
        ...message,
        content: [
          call <= 2
            ? { ...tool, input: recall }
            : { type: "text", text: ANSWER },
        ],
        stop_reason,
        usage: { input_tokens: SESSION_TOKENS, output_tokens: 10 },
      });
    const block =
      call <= 2
        ? {
            start: { ...tool, input: {} },
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(recall),
            },
          }
        : {
            start: { type: "text", text: "" },
            delta: { type: "text_delta", text: ANSWER },
          };
    const events = [
      {
        type: "message_start",
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { input_tokens: SESSION_TOKENS, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: block.start },
      { type: "content_block_delta", index: 0, delta: block.delta },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason, stop_sequence: null },
        usage: { output_tokens: 10 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
});

test.each([
  ["https://api.anthropic.com", "/v1/messages", true, true],
  ["https://api.anthropic.com", "/v1/messages", false, true],
  ["https://api.anthropic.com/", "/v1/messages?beta=true", true, true],
  ["https://api.anthropic.com", "/v1/other", true, false],
  ["https://proxy.example.com", "/v1/messages", true, false],
  ["https://proxy.example.com", "/v1/messages", false, false],
  ["https://api.anthropic.com.example.com", "/v1/messages", true, false],
])(
  "two recalls in a large session via %s%s (stream=%s): recognized=%s",
  async (upstream, path, stream, recognized) => {
    const response = await loopbackRequest(
      `http://127.0.0.1:${server.port}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test",
          "anthropic-version": "2023-06-01",
          "x-lore-project": project,
          "x-lore-session-id": `recall-budget-route-${++session}`,
          "x-lore-provider": "anthropic",
          "x-lore-upstream-url": upstream,
          "x-lore-upstream-path": path,
        },
        body: JSON.stringify({
          model: "claude-opus-4-6",
          max_tokens: 1024,
          stream,
          // Long enough not to be taken for a client's title or summary call.
          system: `You are a coding agent. ${"Keep changes small. ".repeat(200)}`,
          messages: [
            { role: "user", content: "Explain the kafka consumer bootstrap" },
          ],
          tools: [
            {
              name: "bash",
              description: "Run a command",
              input_schema: { type: "object", properties: {} },
            },
          ],
        }),
      },
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(ANSWER);
    expect(bodies).toHaveLength(3);
    // Otherwise the first follow-up already has to answer. Its extra recall is
    // refused, and the last call answers without it.
    expect(bodies[1].includes(FINAL_NOTE)).toBe(!recognized);
    expect(bodies[2].includes(RECALL_REFUSED_TEXT)).toBe(!recognized && stream);
  },
);
