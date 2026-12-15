/**
 * Wiring test: when the finalize path is about to return a completion with no
 * usable content, the gateway emits the empty-completion diagnostic
 * (log.warn + captureEmptyCompletion). Drives a real in-process gateway over the
 * openai conversation path with a canned EMPTY upstream reply (no network).
 */
import { describe, test, expect, afterEach, vi } from "vitest";
import * as core from "@loreai/core";
import { getSessionCosts } from "../src/cost-tracker";
import { RECALL_TOOL_NAME } from "../src/recall";
import { createHarness, type Harness } from "./helpers/harness";

let harness: Harness | undefined;

afterEach(async () => {
  if (harness) await harness.teardown();
  harness = undefined;
  vi.restoreAllMocks();
});

const CLIENT_READ_TOOL = {
  type: "function",
  function: {
    name: "Read",
    description: "Read a file",
    parameters: { type: "object", properties: {} },
  },
};

/** Send an openai chat request; `upstreamBody` is returned as-is. */
async function runWithUpstream(
  upstreamBody: string | (() => string),
  contentType = "application/json",
  stream = false,
  withTools = false,
): Promise<Response> {
  harness = await createHarness({ fixtures: [] });
  const { setUpstreamInterceptor } = await import("../src/pipeline");
  setUpstreamInterceptor(
    async () =>
      new Response(
        typeof upstreamBody === "function" ? upstreamBody() : upstreamBody,
        {
          status: 200,
          headers: { "content-type": contentType },
        },
      ),
  );
  return harness.request("/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sk-test",
      "x-lore-agent": "code", // force the conversation path (not meta)
      "x-lore-session-id": "sess-empty",
      "x-lore-project": process.cwd(),
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      stream,
      max_tokens: 50,
      ...(withTools ? { tools: [CLIENT_READ_TOOL] } : {}),
    }),
  });
}

async function settled(): Promise<void> {
  const { streamingPostResponsePendingForTest } =
    await import("../src/pipeline");
  await new Promise<void>((resolve) => setImmediate(resolve));
  await vi.waitFor(() => expect(streamingPostResponsePendingForTest()).toBe(0));
}

const EMPTY_OPENAI = JSON.stringify({
  id: "c1",
  model: "gpt-4o-mini",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 0 },
});

const NONEMPTY_OPENAI = JSON.stringify({
  id: "c2",
  model: "gpt-4o-mini",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hello" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 1 },
});

// Copilot-routed Gemini can end a turn with finish_reason "error": output
// tokens billed, but no text and no tool call.
const ERROR_OPENAI = JSON.stringify({
  id: "c3",
  model: "gpt-4o-mini",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "" },
      finish_reason: "error",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 1637 },
});

const ERROR_OPENAI_SSE =
  `data: ${JSON.stringify({
    id: "c4",
    model: "gpt-4o-mini",
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  })}\n\n` +
  `data: ${JSON.stringify({
    id: "c4",
    model: "gpt-4o-mini",
    choices: [{ index: 0, delta: {}, finish_reason: "error" }],
    usage: { prompt_tokens: 5, completion_tokens: 1637 },
  })}\n\n` +
  "data: [DONE]\n\n";

const ERROR_MIXED_TOOL_OPENAI = JSON.stringify({
  id: "c5",
  model: "gpt-4o-mini",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_recall",
            type: "function",
            function: {
              name: RECALL_TOOL_NAME,
              arguments: JSON.stringify({ query: "glacier orchard" }),
            },
          },
          {
            id: "call_read",
            type: "function",
            function: {
              name: "Read",
              arguments: JSON.stringify({}),
            },
          },
        ],
      },
      finish_reason: "error",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 1637 },
});

const RECALL_ONLY_OPENAI = JSON.stringify({
  id: "c6",
  model: "gpt-4o-mini",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_recall_1",
            type: "function",
            function: {
              name: RECALL_TOOL_NAME,
              arguments: JSON.stringify({ query: "glacier orchard" }),
            },
          },
        ],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 2 },
});

async function assertFailedTurnNotPersisted(
  expectedInputTokens: number,
  expectedOutputTokens: number,
  transferSourceId?: string,
): Promise<void> {
  const { getActiveSessions } = await import("../src/pipeline");
  const state = [...getActiveSessions().values()].find(
    (s) => s.headerSessionId === "sess-empty",
  );
  if (!state || !harness) throw new Error("expected active test session");
  const sessionID = state.sessionID;
  expect(state.recallStore.size).toBe(0);
  expect(core.loadSessionTracking(sessionID)?.recallStore ?? null).toBeNull();
  if (transferSourceId) {
    expect(core.ltm.transferCount(transferSourceId)).toBe(0);
  }
  expect(state.lastAcceptedProvenanceLayer).toBe(-1);
  expect(
    core.loadSessionTracking(sessionID)?.lastAcceptedProvenanceLayer ?? -1,
  ).toBe(-1);
  expect(
    harness.queryDB<{ count: number }>(
      "SELECT COUNT(*) AS count FROM temporal_messages WHERE session_id = ? AND role = 'assistant'",
      [sessionID],
    ),
  ).toEqual([{ count: 0 }]);
  expect(getSessionCosts(sessionID)?.conversation).toMatchObject({
    inputTokens: expectedInputTokens,
    outputTokens: expectedOutputTokens,
    turns: 1,
  });
}

describe("upstream finish_reason error", () => {
  test.each([
    ["non-streaming", ERROR_OPENAI, "application/json", false, false],
    ["streaming", ERROR_OPENAI_SSE, "text/event-stream", true, false],
    [
      "mixed recall + client tool",
      ERROR_MIXED_TOOL_OPENAI,
      "application/json",
      false,
      true,
    ],
  ] as const)(
    "%s: fails the turn with 502 without persisting assistant state while accounting usage",
    async (_label, body, contentType, stream, withTools) => {
      const res = await runWithUpstream(body, contentType, stream, withTools);
      expect(res.status).toBe(502);
      await res.text();
      await settled();
      await assertFailedTurnNotPersisted(5, 1637);
    },
  );

  test("recall continuation ending in error rolls back recall state and preserves cumulative usage", async () => {
    let calls = 0;
    let sourceId: string | undefined;
    const res = await runWithUpstream(
      () => {
        calls++;
        if (calls === 1) {
          sourceId ??= core.ltm.create({
            projectPath: `/test/error-recall-origin/${crypto.randomUUID()}`,
            category: "gotcha",
            title: "glacier orchard error rollback",
            content: "glacier orchard cross-project transfer must roll back",
            scope: "project",
            crossProject: true,
            id: crypto.randomUUID(),
          });
          return RECALL_ONLY_OPENAI;
        }
        return ERROR_MIXED_TOOL_OPENAI;
      },
      "application/json",
      false,
      true,
    );
    expect(res.status).toBe(502);
    await res.text();
    await settled();
    expect(calls).toBe(2);
    await assertFailedTurnNotPersisted(8, 1639, sourceId);
  });

  test("recall continuation ending in empty error is not recovered into a successful turn", async () => {
    let calls = 0;
    const res = await runWithUpstream(
      () => {
        calls++;
        if (calls === 1) return RECALL_ONLY_OPENAI;
        if (calls === 2) return ERROR_OPENAI;
        // A valid response a recovery attempt would happily accept.
        return NONEMPTY_OPENAI;
      },
      "application/json",
      false,
      true,
    );
    expect(res.status).toBe(502);
    await res.text();
    await settled();
    expect(calls).toBe(2);
    await assertFailedTurnNotPersisted(8, 1639);
  });
});

describe("empty-completion telemetry wiring", () => {
  test("logs the empty-completion diagnostic when the model returns no content", async () => {
    const warn = vi.spyOn(core.log, "warn");
    await runWithUpstream(EMPTY_OPENAI);
    const emptyWarn = warn.mock.calls.find((c) =>
      String(c[0]).includes("empty completion → client"),
    );
    expect(emptyWarn, "expected an 'empty completion' warning").toBeTruthy();
    expect(String(emptyWarn?.[0])).toContain("protocol=openai");
  });

  test("does NOT log the diagnostic for a normal (non-empty) completion", async () => {
    const warn = vi.spyOn(core.log, "warn");
    await runWithUpstream(NONEMPTY_OPENAI);
    const emptyWarn = warn.mock.calls.find((c) =>
      String(c[0]).includes("empty completion → client"),
    );
    expect(emptyWarn).toBeUndefined();
  });
});
