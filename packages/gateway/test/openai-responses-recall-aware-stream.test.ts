/**
 * Unit tests for `streamResponsesRecallAware` — the true-streaming,
 * recall-aware OpenAI Responses (codex/ChatGPT) streamer.
 *
 * Regression for the "Provider response headers timed out after 10000ms" issue:
 * the buffered `accumulateResponsesSSEStream` path withholds ALL client bytes
 * until the entire (slow, reasoning-heavy) upstream completes, so opencode's
 * 10s `ProviderHeaderTimeoutError` fired on ChatGPT sessions. This streamer
 * forwards events live while transparently intercepting a `recall`
 * function_call (emit marker, run follow-up, rebuild the terminal
 * `response.completed`).
 */
import { log, MAX_RECALL_QUERY_CHARS } from "@loreai/core";
import { afterEach, describe, test, expect, vi } from "vitest";
import { streamResponsesRecallAware } from "../src/pipeline";
import { expandRecallMarkers } from "../src/recall";
import { parseOpenAIResponsesRequest } from "../src/translate/openai-responses";
import {
  setRecallContinuationFailureHook,
  type RecallContinuationFailureCategory,
} from "../src/recall-continuation-failure";
import {
  setPrincipalTransportFailureHook,
  type PrincipalTransportFailureSample,
} from "../src/principal-transport-failure";
import {
  reportPrincipalProtocolFailure,
  setPrincipalProtocolFailureHook,
  type PrincipalProtocolFailureSample,
} from "../src/principal-protocol-failure";
import type { GatewayResponse } from "../src/translate/types";

const silentLogSink = {
  info: () => {},
  warn: () => {},
  error: () => {},
  captureException: () => {},
};

afterEach(() => {
  setRecallContinuationFailureHook(undefined);
  setPrincipalTransportFailureHook(undefined);
  setPrincipalProtocolFailureHook(undefined);
  log.registerSink(silentLogSink);
});

function sseEvent(event: string, data: unknown): string {
  const payload =
    data && typeof data === "object" && !Array.isArray(data)
      ? { type: event, ...(data as Record<string, unknown>) }
      : data;
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Build an upstream Responses SSE stream from ordered events. */
function streamFrom(events: string[]): Response {
  return new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Drain a client-facing Response into the full SSE text. */
async function drain(resp: Response): Promise<string> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) out += decoder.decode(value, { stream: true });
    if (done) break;
  }
  return out;
}

async function countMapValueVisits<T>(
  run: () => Promise<T>,
): Promise<{ result: T; visits: number }> {
  const originalValues = Map.prototype.values;
  const counter = { visits: 0 };
  const valuesSpy = vi
    .spyOn(Map.prototype, "values")
    .mockImplementation(function (this: Map<unknown, unknown>) {
      const iterator = originalValues.call(this);
      const next = iterator.next.bind(iterator);
      iterator.next = () => {
        const result = next();
        if (!result.done) counter.visits++;
        return result;
      };
      return iterator;
    });
  try {
    return { result: await run(), visits: counter.visits };
  } finally {
    valuesSpy.mockRestore();
  }
}

const created = (id: string, model: string) =>
  sseEvent("response.created", { response: { id, model } });

const recallCall = (
  outputIndex: number,
  args: Record<string, unknown>,
  itemId = `fc_${outputIndex}`,
  callId = `call_${outputIndex}`,
) =>
  sseEvent("response.output_item.added", {
    output_index: outputIndex,
    item: {
      type: "function_call",
      id: itemId,
      call_id: callId,
      name: "lore_recall",
    },
  }) +
  sseEvent("response.function_call_arguments.done", {
    output_index: outputIndex,
    item_id: itemId,
    arguments: JSON.stringify(args),
  }) +
  sseEvent("response.output_item.done", {
    output_index: outputIndex,
    item: {
      type: "function_call",
      id: itemId,
      call_id: callId,
      name: "lore_recall",
      arguments: JSON.stringify(args),
      status: "completed",
    },
  });

const sparseVisibleFunctionCall = (
  outputIndex: number,
  argumentsText: string,
  itemId = `fc_sparse_${outputIndex}`,
  callId = `call_sparse_${outputIndex}`,
) =>
  sseEvent("response.output_item.added", {
    output_index: outputIndex,
    item: {
      type: "function_call",
      id: itemId,
      call_id: "",
      name: "",
      arguments: "",
    },
  }) +
  sseEvent("response.function_call_arguments.delta", {
    output_index: outputIndex,
    item_id: itemId,
    delta: argumentsText,
  }) +
  sseEvent("response.output_item.done", {
    output_index: outputIndex,
    item: {
      type: "function_call",
      id: itemId,
      call_id: callId,
      name: "read",
      arguments: argumentsText,
      status: "completed",
    },
  });

const completed = (id: string, usage?: unknown) =>
  sseEvent("response.completed", {
    response: {
      id,
      model: "gpt-5.6-terra",
      status: "completed",
      ...(usage ? { usage } : {}),
    },
  });

const incomplete = (id: string) =>
  sseEvent("response.incomplete", {
    response: {
      id,
      model: "gpt-5.6-terra",
      status: "incomplete",
    },
  });

const doneIncomplete = (id: string) =>
  sseEvent("response.done", {
    response: {
      id,
      model: "gpt-5.6-terra",
      status: "incomplete",
    },
  });

const doneWithStatus = (id: string, status: string) =>
  sseEvent("response.done", {
    response: {
      id,
      model: "gpt-5.6-terra",
      status,
    },
  });

const PUBLIC_RECALL_ERROR = "Lore could not continue the response after recall";
const PUBLIC_GATEWAY_ERROR = "Gateway request failed";

const textItem = (
  outputIndex: number,
  text: string,
  itemId = `msg_${outputIndex}`,
) =>
  sseEvent("response.output_item.added", {
    output_index: outputIndex,
    item: { type: "message", id: itemId, role: "assistant" },
  }) +
  sseEvent("response.output_text.delta", {
    output_index: outputIndex,
    item_id: itemId,
    content_index: 0,
    delta: text,
  }) +
  sseEvent("response.output_text.done", {
    output_index: outputIndex,
    item_id: itemId,
    content_index: 0,
    text,
  }) +
  sseEvent("response.output_item.done", {
    output_index: outputIndex,
    item: {
      type: "message",
      id: itemId,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  });

const reasoningSummaryEvents = (
  outputIndex: number,
  itemId: string,
  summaries: readonly string[],
  firstSummaryIndex = 0,
): string[] =>
  summaries.flatMap((text, offset) => {
    const summaryIndex = firstSummaryIndex + offset;
    return [
      sseEvent("response.reasoning_summary_part.added", {
        output_index: outputIndex,
        item_id: itemId,
        summary_index: summaryIndex,
        part: { type: "summary_text", text: "" },
      }),
      sseEvent("response.reasoning_summary_text.delta", {
        output_index: outputIndex,
        item_id: itemId,
        summary_index: summaryIndex,
        delta: text,
      }),
      sseEvent("response.reasoning_summary_text.done", {
        output_index: outputIndex,
        item_id: itemId,
        summary_index: summaryIndex,
        text,
      }),
      sseEvent("response.reasoning_summary_part.done", {
        output_index: outputIndex,
        item_id: itemId,
        summary_index: summaryIndex,
        part: { type: "summary_text", text },
      }),
    ];
  });

const reasoningSummaryParts = (summaries: readonly string[]) =>
  summaries.map((text) => ({ type: "summary_text", text }));

describe("streamResponsesRecallAware", () => {
  test("forwards events live with NO recall — no header hold-back", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_plain", "gpt-5.6-terra"),
        textItem(0, "hello world"),
        completed("resp_plain", { input_tokens: 10, output_tokens: 3 }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );
    const out = await drain(client);
    // The terminal event is forwarded verbatim with no marker or follow-up.
    expect(out).toContain("response.completed");
    expect(out).toContain("hello world");
    expect(out).not.toContain('"recall"');
    expect(out).not.toContain("lore_marker");
    expect(out).not.toContain("response.failed");
  });

  test.each(["public", "codex"] as const)(
    "pins rotating provider lifecycle IDs before %s recall-aware validation",
    async (validation) => {
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_copilot_created", "gpt-5.6-terra"),
          sseEvent("response.in_progress", {
            response: {
              id: "resp_copilot_in_progress",
              model: "gpt-5.6-terra",
              status: "in_progress",
              output: [],
            },
          }),
          textItem(0, "copilot reply"),
          sseEvent("response.completed", {
            response: {
              id: "resp_copilot_completed",
              model: "gpt-5.6-terra",
              status: "completed",
              output: [
                {
                  type: "message",
                  id: "msg_0",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "copilot reply" }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 3 },
            },
          }),
        ]),
        {
          validation,
          pinResponseId: true,
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not be called");
          },
        },
      );

      const out = await drain(client);
      expect(out).toContain("copilot reply");
      expect(out).not.toContain("response.failed");
      expect(out.match(/resp_copilot_created/g)).toHaveLength(3);
      expect(out).not.toContain("resp_copilot_in_progress");
      expect(out).not.toContain("resp_copilot_completed");
    },
  );

  test("rejects a malformed provider lifecycle ID instead of pinning it", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_copilot_created", "gpt-5.6-terra"),
        sseEvent("response.in_progress", {
          response: {
            id: 7,
            model: "gpt-5.6-terra",
            status: "in_progress",
            output: [],
          },
        }),
      ]),
      {
        pinResponseId: true,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).not.toContain('"id":7');
  });

  test.each([
    {
      name: "in-progress",
      event: "response.in_progress",
      response: {
        id: "resp_copilot_in_progress",
        model: "private_changed_model",
        status: "in_progress",
        output: [],
      },
    },
    {
      name: "terminal",
      event: "response.completed",
      response: {
        id: "resp_copilot_completed",
        model: "private_changed_model",
        status: "completed",
        output: [],
      },
    },
  ])(
    "rejects $name model drift while pinning IDs",
    async ({ event, response }) => {
      const protocol: PrincipalProtocolFailureSample[] = [];
      setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_copilot_created", "gpt-5.6-terra"),
          sseEvent(event, { response }),
        ]),
        {
          validation: "public",
          pinResponseId: true,
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not be called");
          },
        },
      );

      const out = await drain(client);
      expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(out).not.toContain("private_changed_model");
      expect(protocol).toEqual([
        {
          phase: "validate_response",
          event: event === "response.in_progress" ? "in_progress" : "terminal",
          reason: "response_model",
        },
      ]);
    },
  );

  test.each(["public", "codex"] as const)(
    "%s requires complete identity on every pinned lifecycle snapshot",
    async (validation) => {
      const cases = [
        {
          name: "in-progress ID",
          event: "response.in_progress",
          response: {
            model: "gpt-5.6-terra",
            status: "in_progress",
            output: [],
          },
          reason: "response_identity",
        },
        {
          name: "in-progress model",
          event: "response.in_progress",
          response: {
            id: "resp_rotated",
            status: "in_progress",
            output: [],
          },
          reason: "response_model",
        },
        {
          name: "terminal model",
          event: "response.completed",
          response: {
            id: "resp_completed",
            status: "completed",
            output: [],
          },
          reason: "response_model",
        },
      ] as const;

      for (const { name, event, response, reason } of cases) {
        const protocol: PrincipalProtocolFailureSample[] = [];
        setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
        const events = [
          created("resp_created", "gpt-5.6-terra"),
          sseEvent(event, { response }),
          ...(event === "response.in_progress"
            ? [
                sseEvent("response.completed", {
                  response: {
                    id: "resp_completed",
                    model: "gpt-5.6-terra",
                    status: "completed",
                    output: [],
                  },
                }),
              ]
            : []),
        ];
        const out = await drain(
          streamResponsesRecallAware(streamFrom(events), {
            validation,
            pinResponseId: true,
            onComplete: () => {},
            onRecall: async () => ({ anchorText: "", resultText: "" }),
            runFollowUp: async () => {
              throw new Error("should not be called");
            },
          }),
        );

        expect(out.match(/^event: response\.failed$/gm), name).toHaveLength(1);
        expect(protocol, name).toEqual([
          {
            phase: "validate_response",
            event:
              event === "response.in_progress" ? "in_progress" : "terminal",
            reason,
          },
        ]);
        setPrincipalProtocolFailureHook(undefined);
      }
    },
  );

  test.each([
    ["response.done", "completed"],
    ["response.incomplete", "incomplete"],
    ["response.failed", "failed"],
  ])(
    "keeps rotating IDs strict for unsupported %s terminals",
    async (event, status) => {
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_copilot_created", "gpt-5.6-terra"),
          sseEvent(event, {
            response: {
              id: "private_unsupported_rotated_id",
              model: "gpt-5.6-terra",
              status,
              output: [],
            },
          }),
        ]),
        {
          validation: "public",
          pinResponseId: true,
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not be called");
          },
        },
      );

      const out = await drain(client);
      expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(out).not.toContain("private_unsupported_rotated_id");
    },
  );

  test("charges expanded pinned IDs to the principal stream byte limit", async () => {
    const canonicalId = `resp_${"x".repeat(512)}`;
    const createdEvent = created(canonicalId, "gpt-5.6-terra");
    const inProgressEvent = sseEvent("response.in_progress", {
      response: {
        id: "resp_short",
        model: "gpt-5.6-terra",
        status: "in_progress",
        output: [],
      },
    });
    const maxStreamBytes =
      new TextEncoder().encode(createdEvent + inProgressEvent).byteLength + 900;
    const client = streamResponsesRecallAware(
      streamFrom([createdEvent, inProgressEvent]),
      {
        pinResponseId: true,
        maxStreamBytes,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).not.toContain("event: response.in_progress");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(maxStreamBytes);
    const numbers = [...out.matchAll(/"sequence_number":(\d+)/g)].map((match) =>
      Number(match[1]),
    );
    expect(numbers).toEqual([0, 1]);
    const failure = JSON.parse(
      /event: response\.failed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: unknown[] } };
    expect(failure.response?.output).toEqual([]);
  });

  test("finalizes when the client cancels immediately after a no-recall terminal", async () => {
    let upstreamCancelled = false;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_cancel_terminal", "gpt-5.6-terra") +
                completed("resp_cancel_terminal", {
                  input_tokens: 1,
                  output_tokens: 0,
                }),
            ),
          );
        },
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          upstreamCancelled = true;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    let completeCalls = 0;
    const client = streamResponsesRecallAware(upstream, {
      onComplete: () => completeCalls++,
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not be called");
      },
    });
    if (!client.body) throw new Error("test response has no body");
    const reader = client.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("event: response.completed")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("stream closed before terminal event");
      if (value) seen += decoder.decode(value, { stream: true });
    }
    await reader.cancel();

    expect(completeCalls).toBe(1);
    expect(upstreamCancelled).toBe(true);
  });

  test("forwards a principal response.failed exactly once when no recall occurs", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_failed", "gpt-5.6-terra"),
        sseEvent("response.failed", {
          response: {
            id: "resp_failed",
            model: "gpt-5.6-terra",
            status: "failed",
            error: { message: "provider failed" },
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain("provider failed");
    expect(out).not.toContain("ended without a terminal event");
  });

  test("emits a complete bodyless-output response.incomplete after a dropped visible stream", async () => {
    const upstreamState: {
      controller?: ReadableStreamDefaultController<Uint8Array>;
    } = {};
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          upstreamState.controller = controller;
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_transport_output", "gpt-5.6-terra") +
                textItem(0, "visible answer", "msg_transport_output"),
            ),
          );
        },
        pull() {
          return new Promise(() => {});
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const client = streamResponsesRecallAware(upstream, {
      onComplete: () => {},
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });
    if (!client.body) throw new Error("missing client body");
    const reader = client.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    while (!chunks.join("").includes("visible answer")) {
      const result = await reader.read();
      if (result.done)
        throw new Error("client stream closed before visible output");
      chunks.push(decoder.decode(result.value, { stream: true }));
    }
    upstreamState.controller?.error(new Error("private transport detail"));
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(decoder.decode(result.value, { stream: true }));
    }
    const out = chunks.join("");
    const event = JSON.parse(
      /event: response\.incomplete\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: unknown[] } };
    expect(out).toContain("visible answer");
    expect(out.match(/^event: response\.incomplete$/gm)).toHaveLength(1);
    expect(event.response?.output).toEqual([]);
    expect(out).not.toContain("private transport detail");
  });

  test("accepts an empty Codex terminal output after streamed items", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_codex_empty_output", "gpt-5.6-terra"),
        textItem(0, "answer"),
        sseEvent("response.completed", {
          response: {
            id: "resp_codex_empty_output",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("answer");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain("response.failed");
  });

  test("preserves completed Codex items when recall continuation terminal output is empty", async () => {
    const followUp = streamFrom([
      created("resp_empty_continuation", "gpt-5.6-terra"),
      textItem(0, "Done", "msg_empty_continuation"),
      sseEvent("response.completed", {
        response: {
          id: "resp_empty_continuation",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_empty_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_empty_principal"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "anchor",
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("Done");
    expect(out).not.toContain("response.failed");
  });

  test.each(["principal", "continuation"] as const)(
    "accepts a sparse Codex %s terminal without a repeated response ID",
    async (phase) => {
      const sparseTerminal = sseEvent("response.completed", {
        response: { status: "completed", output: [] },
      });
      const followUp = streamFrom([
        created("resp_sparse_followup", "gpt-5.6-terra"),
        textItem(0, "Done", "msg_sparse_followup"),
        sparseTerminal,
      ]);
      const completions: GatewayResponse[] = [];
      const client = streamResponsesRecallAware(
        streamFrom(
          phase === "principal"
            ? [
                created("resp_sparse_principal", "gpt-5.6-terra"),
                textItem(0, "Done", "msg_sparse_principal"),
                sparseTerminal,
              ]
            : [
                created("resp_sparse_principal", "gpt-5.6-terra"),
                recallCall(0, { query: "architecture" }),
                completed("resp_sparse_principal"),
              ],
        ),
        {
          validation: "codex",
          onComplete: (response) => completions.push(response),
          onRecall: async () => ({
            anchorText: "anchor",
            resultText: "results",
          }),
          runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
        },
      );

      const out = await drain(client);
      expect(out).toContain("Done");
      expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
      expect(out).not.toContain("event: response.failed");
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({
        id: "resp_sparse_principal",
        model: "gpt-5.6-terra",
      });
      expect(completions[0]?.rawOutputItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "message",
            content: expect.arrayContaining([
              expect.objectContaining({ text: "Done" }),
            ]),
          }),
        ]),
      );
      if (phase === "continuation") {
        const terminalData = out.match(
          /event: response\.completed\ndata: ([^\n]+)\n/,
        )?.[1];
        expect(terminalData).toBeDefined();
        if (terminalData === undefined)
          throw new Error("missing terminal event");
        const terminal = JSON.parse(terminalData) as {
          response: Record<string, unknown>;
        };
        expect(terminal.response).toMatchObject({
          id: "resp_sparse_principal",
          model: "gpt-5.6-terra",
          output: expect.arrayContaining([
            expect.objectContaining({
              type: "message",
              content: expect.arrayContaining([
                expect.objectContaining({ text: "Done" }),
              ]),
            }),
          ]),
        });
      }
    },
  );

  test.each([
    ["mismatched Codex ID", "resp_wrong", false],
    ["missing pinned ID", undefined, true],
  ] as const)(
    "rejects a %s at the terminal",
    async (_case, id, pinResponseId) => {
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_expected", "gpt-5.6-terra"),
          sseEvent("response.completed", {
            response: {
              ...(id === undefined ? {} : { id }),
              status: "completed",
              output: [],
            },
          }),
        ]),
        {
          validation: "codex",
          pinResponseId,
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not be called");
          },
        },
      );

      const out = await drain(client);
      expect(out).not.toContain("event: response.completed");
      expect(out.match(/^event: response.failed$/gm)).toHaveLength(1);
    },
  );

  test("pins rotating Copilot IDs in a recall continuation without recovery", async () => {
    const privateProviderField = "private_followup_provider_metadata";
    const followUp = streamFrom([
      created("resp_follow_created", "gpt-5.6-terra"),
      sseEvent("response.in_progress", {
        response: {
          id: "resp_follow_in_progress",
          model: "gpt-5.6-terra",
          status: "in_progress",
          output: [],
        },
      }),
      textItem(0, "Done", "msg_follow"),
      sseEvent("response.completed", {
        response: {
          id: "resp_follow_completed",
          model: "gpt-5.6-terra",
          status: "completed",
          provider_metadata: { secret: privateProviderField },
          output: [
            {
              type: "message",
              id: "msg_follow",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Done" }],
            },
          ],
        },
      }),
    ]);
    const runFollowUp = vi.fn(async () => ({
      reader: followUp.body!.getReader(),
    }));
    const runRecovery = vi.fn(async () => {
      throw new Error("recovery should not run");
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        sseEvent("response.completed", {
          response: {
            id: "resp_principal",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_0",
                call_id: "call_0",
                name: "lore_recall",
                arguments: '{"query":"architecture"}',
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "public",
        pinResponseId: true,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "anchor",
          resultText: "results",
        }),
        runFollowUp,
        runRecovery,
      },
    );

    const out = await drain(client);
    expect(runFollowUp).toHaveBeenCalledOnce();
    expect(runRecovery).not.toHaveBeenCalled();
    expect(out).toContain("Done");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain("response.failed");
    expect(out).not.toContain("resp_follow_in_progress");
    expect(out).not.toContain("resp_follow_completed");
    expect(out).not.toContain(privateProviderField);
    expect(out).not.toContain('"name":"lore_recall"');
  });

  test("drops unreviewed terminal metadata from a stable-ID recall continuation", async () => {
    const privateValue = "private_continuation_terminal_metadata";
    const followUp = streamFrom([
      created("resp_stable_followup", "gpt-5.6-terra"),
      textItem(0, "Done", "msg_stable_followup"),
      sseEvent("response.completed", {
        response: {
          id: "resp_stable_followup",
          model: "gpt-5.6-terra",
          status: "completed",
          provider_metadata: { secret: privateValue },
          output: [
            {
              type: "message",
              id: "msg_stable_followup",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Done" }],
            },
          ],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_stable_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        sseEvent("response.completed", {
          response: {
            id: "resp_stable_principal",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_0",
                call_id: "call_0",
                name: "lore_recall",
                arguments: '{"query":"architecture"}',
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "public",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "anchor", resultText: "results" }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("Done");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain(privateValue);
    expect(out).not.toContain('"name":"lore_recall"');
  });

  test("charges only emitted continuation bytes after lifecycle-ID pinning", async () => {
    const principalEvents = [
      created("resp_principal_limit", "gpt-5.6-terra"),
      recallCall(0, { query: "architecture" }),
      sseEvent("response.completed", {
        response: {
          id: "resp_principal_limit",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "fc_0",
              call_id: "call_0",
              name: "lore_recall",
              arguments: '{"query":"architecture"}',
              status: "completed",
            },
          ],
        },
      }),
    ];
    const createdId = `resp_${"x".repeat(16_384)}`;
    const privateValue = "private_continuation_output";
    const followUpEvents = [
      created(createdId, "gpt-5.6-terra"),
      sseEvent("response.in_progress", {
        response: {
          id: "r",
          model: "gpt-5.6-terra",
          status: "in_progress",
          output: [],
        },
      }),
      textItem(0, privateValue, "msg_limit"),
      sseEvent("response.completed", {
        response: {
          id: "t",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_limit",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: privateValue }],
            },
          ],
        },
      }),
    ];
    const originalWireBytes = new TextEncoder().encode(
      [...principalEvents, ...followUpEvents].join(""),
    ).byteLength;
    const client = streamResponsesRecallAware(streamFrom(principalEvents), {
      validation: "public",
      pinResponseId: true,
      maxStreamBytes: originalWireBytes,
      onComplete: () => {},
      onRecall: async () => ({
        anchorText: "anchor",
        resultText: "results",
      }),
      runFollowUp: async () => ({
        reader: streamFrom(followUpEvents).body!.getReader(),
      }),
    });

    const out = await drain(client);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(originalWireBytes);
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).toContain(privateValue);
    expect(out).not.toContain(createdId);
    expect(out).not.toContain('"name":"lore_recall"');
  });

  test("rejects a pinned continuation lifecycle snapshot without an ID", async () => {
    const privateValue = "private_unanchored_continuation";
    const principalEvents = [
      created("resp_principal_identity", "gpt-5.6-terra"),
      recallCall(0, { query: "architecture" }),
      sseEvent("response.completed", {
        response: {
          id: "resp_principal_identity",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "fc_0",
              call_id: "call_0",
              name: "lore_recall",
              arguments: '{"query":"architecture"}',
              status: "completed",
            },
          ],
        },
      }),
    ];
    const followUpEvents = [
      created("resp_follow_identity", "gpt-5.6-terra"),
      sseEvent("response.in_progress", {
        response: {
          model: "gpt-5.6-terra",
          status: "in_progress",
          output: [],
        },
      }),
      textItem(0, privateValue, "msg_private_identity"),
      sseEvent("response.completed", {
        response: {
          id: "resp_follow_identity",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_private_identity",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: privateValue }],
            },
          ],
        },
      }),
    ];
    const runFollowUp = vi.fn(async () => ({
      reader: streamFrom(followUpEvents).body!.getReader(),
    }));
    const out = await drain(
      streamResponsesRecallAware(streamFrom(principalEvents), {
        validation: "public",
        pinResponseId: true,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "anchor",
          resultText: "results",
        }),
        runFollowUp,
      }),
    );

    expect(runFollowUp).toHaveBeenCalledOnce();
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain(privateValue);
    expect(out).not.toContain('"name":"lore_recall"');
  });

  test("forwards standard hosted-tool lifecycle deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_hosted_tool", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "code_interpreter_call",
            id: "ci_hosted_tool",
            status: "in_progress",
          },
        }),
        sseEvent("response.code_interpreter_call_code.delta", {
          output_index: 0,
          item_id: "ci_hosted_tool",
          delta: "print(1)",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "code_interpreter_call",
            id: "ci_hosted_tool",
            status: "completed",
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_hosted_tool",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "code_interpreter_call",
                id: "ci_hosted_tool",
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("response.code_interpreter_call_code.delta");
    expect(out).not.toContain("response.failed");
  });

  test("accepts a partial Codex terminal output after streamed items", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_codex_partial_output", "gpt-5.6-terra"),
        textItem(0, "omitted from terminal", "msg_omitted"),
        textItem(1, "answer", "msg_answer"),
        sseEvent("response.completed", {
          response: {
            id: "resp_codex_partial_output",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_answer",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "answer" }],
              },
            ],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("answer");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain("response.failed");
  });

  test.each(["failed", "cancelled"])(
    "hides recall when the principal response.done status is %s",
    async (status) => {
      let completedResponse: unknown;
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_principal_failure", "gpt-5.6-terra"),
          recallCall(0, { query: "architecture" }),
          doneWithStatus("resp_principal_failure", status),
        ]),
        {
          onComplete: (response) => {
            completedResponse = response;
          },
          onRecall: async () => {
            throw new Error("should not execute");
          },
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        },
      );

      const out = await drain(client);
      expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(out).not.toContain('"name":"lore_recall"');
      expect(out).not.toContain("call_0");
      expect(JSON.stringify(completedResponse)).not.toContain("recall");
      expect(JSON.stringify(completedResponse)).not.toContain("call_0");
    },
  );

  test("suppresses a recall function_call and emits a marker (mixed tools)", async () => {
    let completedResponse: GatewayResponse | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_mixed", "gpt-5.6-terra"),
        // recall call at output_index 0
        recallCall(0, { query: "what is lore" }),
        // a real (non-recall) tool_call at output_index 1
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 1,
          item_id: "fc_1",
          arguments: JSON.stringify({ file: "x" }),
        }),
        sseEvent("response.output_item.done", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "read",
            arguments: JSON.stringify({ file: "x" }),
            status: "completed",
          },
        }),
        completed("resp_mixed"),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "some results",
        }),
        runFollowUp: async () => {
          throw new Error("runFollowUp should not run for mixed tools");
        },
      },
    );
    const out = await drain(client);

    // The recall function_call must NOT leak to the client.
    expect(out).not.toMatch(/name":\s*"lore_recall/);
    // The non-recall tool (read) must still be present.
    expect(out).toMatch(/name":\s*"read/);
    expect(out).toContain(buildAnchor("what is lore"));
    expect(out).not.toContain("Searching");
    // A rebuilt response.completed is emitted.
    expect(out).toContain("response.completed");
    expect(out.indexOf(buildAnchor("what is lore"))).toBeLessThan(
      out.indexOf('name":"read"'),
    );
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: Array<{ id?: string }> } };
    expect(terminal.response?.output?.map((item) => item.id)).toEqual([
      "msg_resp_mixed_0",
      "fc_1",
    ]);
    const completedJSON = JSON.stringify(completedResponse);
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({
        id: "fc_1",
        call_id: "call_1",
        name: "read",
      }),
    );
    expect(completedJSON).not.toContain("what is lore");
    expect(completedJSON).not.toContain("fc_0");
    expect(completedJSON).not.toContain("call_0");
  });

  test("binds parallel recalls to their own call IDs and fails before an invalid follow-up", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const seen: string[] = [];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_parallel", "gpt-5.6-terra"),
        recallCall(0, { query: "same" }),
        recallCall(1, { query: "same" }),
        completed("resp_parallel"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ outputIndex, toolUseId }) => {
          seen.push(`${outputIndex}:${toolUseId}`);
          return {
            anchorText: buildAnchor(`${outputIndex}-${toolUseId}`),
            resultText: "results",
          };
        },
        runFollowUp: async () => {
          throw new Error("should not run for multiple recalls");
        },
      },
    );

    const out = await drain(client);
    expect(seen).toEqual([]);
    expect(out).toContain("response.failed");
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["parallel_recall"]);
  });

  test("rejects repeated call IDs before recall execution", async () => {
    const seen: Array<{ outputIndex: number; contentPosition: number }> = [];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_duplicate", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_read",
            call_id: "call_reused",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_read",
          arguments: "{}",
        }),
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_recall",
            call_id: "call_reused",
            name: "lore_recall",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 1,
          item_id: "fc_recall",
          arguments: JSON.stringify({ query: "same" }),
        }),
        completed("resp_duplicate"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ outputIndex, contentPosition }) => {
          seen.push({ outputIndex, contentPosition });
          return { anchorText: buildAnchor("same"), resultText: "results" };
        },
        runFollowUp: async () => {
          throw new Error("should not run for mixed tools");
        },
      },
    );

    const out = await drain(client);
    expect(seen).toEqual([]);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain('name":"lore_recall"');
  });

  test("rejects parallel recalls even when a non-recall tool is present", async () => {
    let executed = false;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_parallel_mixed", "gpt-5.6-terra"),
        recallCall(0, { query: "one" }),
        recallCall(1, { query: "two" }),
        sseEvent("response.output_item.added", {
          output_index: 2,
          item: {
            type: "function_call",
            id: "fc_read",
            call_id: "call_read",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 2,
          item_id: "fc_read",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 2,
          item: {
            type: "function_call",
            id: "fc_read",
            call_id: "call_read",
            name: "read",
            arguments: "{}",
          },
        }),
        completed("resp_parallel_mixed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          executed = true;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(executed).toBe(false);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
  });

  test("bounds deferred principal output after recall detection", async () => {
    const recall = recallCall(0, { query: "architecture" });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_deferred", "gpt-5.6-terra"),
        recall,
        textItem(1, "too large"),
        completed("resp_deferred"),
      ]),
      {
        maxDeferredBytes: new TextEncoder().encode(recall).byteLength + 1,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should fail before follow-up");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
  });

  test("bounds suppressed recall argument events", async () => {
    const added = sseEvent("response.output_item.added", {
      output_index: 0,
      item: {
        type: "function_call",
        id: "fc_args",
        call_id: "call_args",
        name: "lore_recall",
      },
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_args", "gpt-5.6-terra"),
        added,
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_args",
          arguments: JSON.stringify({ query: "architecture" }),
        }),
        completed("resp_args"),
      ]),
      {
        maxDeferredBytes: new TextEncoder().encode(added).byteLength + 1,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should fail before follow-up");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
  });

  test("bounds retained output before recall detection", async () => {
    const errors: string[] = [];
    let retries = 0;
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_retained", "gpt-5.6-terra"),
        textItem(0, "large retained output"),
        completed("resp_retained"),
      ]),
      {
        maxRetainedStateBytes: 1,
        onComplete: () => {},
        retryPrincipal: async () => {
          retries++;
          return streamFrom([]);
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const out = await drain(client);
    expect(out).toContain("response.failed");
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(retries).toBe(0);
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_resource_limit",
    ]);
  });

  test("does not retry a pre-output principal resource limit", async () => {
    let retries = 0;
    const client = streamResponsesRecallAware(
      streamFrom([created("resp_pre_output_limit", "gpt-5.6-terra")]),
      {
        maxStreamBytes: 1,
        onComplete: () => {},
        retryPrincipal: async () => {
          retries++;
          return streamFrom([]);
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(retries).toBe(0);
    // The configured cap cannot fit even the fixed failure terminal, so close
    // without exceeding it rather than serializing unbounded provider fields.
    expect(out).toBe("");
  });

  test("rejects an SSE event name that disagrees with the payload type", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    const protocol: PrincipalProtocolFailureSample[] = [];
    const errors: string[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_type_mismatch", "gpt-5.6-terra"),
        sseEvent("response.created", {
          type: "response.in_progress",
          response: { id: "resp_type_mismatch", model: "gpt-5.6-terra" },
        }),
        completed("resp_type_mismatch"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual([]);
    expect(protocol).toEqual([
      { phase: "decode", event: "created", reason: "payload_type_mismatch" },
    ]);
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_protocol phase=decode event=created reason=payload_type_mismatch",
    ]);
  });

  test("logs the specific output identity check without exposing provider values", async () => {
    const messages: string[] = [];
    log.registerSink({
      ...silentLogSink,
      info: (message) => messages.push(message),
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_diagnostic", "gpt-test"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "message",
            id: "PRIVATE_original",
            role: "assistant",
            content: [],
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "PRIVATE_changed",
            role: "assistant",
            status: "completed",
            content: [],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    await drain(client);
    expect(messages).toContain(
      "responses-validation check=output_identity_changed",
    );
    expect(messages.join("\n")).not.toContain("PRIVATE");
  });

  test("does not report arbitrary protocol diagnostics", () => {
    const samples: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => samples.push(sample));
    reportPrincipalProtocolFailure({
      phase: "private request text" as PrincipalProtocolFailureSample["phase"],
      event: "created",
      reason: "other",
    });
    reportPrincipalProtocolFailure({
      phase: "decode",
      event:
        "private upstream event" as PrincipalProtocolFailureSample["event"],
      reason: "other",
    });
    expect(samples).toEqual([]);
    reportPrincipalProtocolFailure({
      phase: "decode",
      event: "created",
      reason: "other",
      private_message: "secret\nforged-log-line",
    } as PrincipalProtocolFailureSample);
    expect(samples).toEqual([
      { phase: "decode", event: "created", reason: "other" },
    ]);
  });

  test("retries a principal read failure before emitting any client event", async () => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const transport: PrincipalTransportFailureSample[] = [];
    let retries = 0;
    const completions: Array<{ successful: boolean; text: string }> = [];
    log.registerSink({
      info: () => {},
      warn: (message) => warnings.push(message),
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    setPrincipalTransportFailureHook((sample) => transport.push(sample));
    const privateCause = "private principal socket failure";
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error(privateCause));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const client = streamResponsesRecallAware(upstream, {
      sessionID: "private-session\nforged-log-line",
      onComplete: (response, successful) =>
        completions.push({
          successful,
          text: response.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join(""),
        }),
      retryPrincipal: async ({ attempt }) => {
        retries++;
        expect(attempt).toBe(1);
        return streamFrom([
          created("resp_principal_retry", "gpt-5.6-terra"),
          textItem(0, "recovered"),
          completed("resp_principal_retry"),
        ]);
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(retries).toBe(1);
    expect(out.match(/^event: response\.created$/gm)).toHaveLength(1);
    expect(out).toContain("recovered");
    expect(out).not.toContain("response.failed");
    expect(out).not.toContain("response.incomplete");
    expect(out).not.toContain(privateCause);
    expect(warnings.join("\n")).not.toContain("private-session");
    expect(completions).toEqual([{ successful: true, text: "recovered" }]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      "retrying principal Responses stream after read transport failure",
    ]);
    expect(transport).toEqual([
      { kind: "read", stage: "pre_output", outcome: "retry" },
      { kind: "read", stage: "pre_output", outcome: "retry_succeeded" },
    ]);
  });

  test("sanitizes exhausted pre-output principal read retries", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    const transport: PrincipalTransportFailureSample[] = [];
    const errors: string[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    setPrincipalTransportFailureHook((sample) => transport.push(sample));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const privateCause = "private principal socket failure";
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error(privateCause));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const client = streamResponsesRecallAware(upstream, {
      onComplete: () => {},
      retryPrincipal: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("private retry socket failure"));
            },
          }),
        ),
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain(privateCause);
    expect(out).not.toContain("private retry socket failure");
    expect(out).toContain('"code":"server_error"');
    expect(failures).toEqual([]);
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_transport",
    ]);
    expect(transport).toEqual([
      { kind: "read", stage: "pre_output", outcome: "retry" },
      { kind: "read", stage: "pre_output", outcome: "retry_exhausted" },
    ]);
  });

  test("continues after a post-text read failure without replaying the request", async () => {
    let retries = 0;
    const transport: PrincipalTransportFailureSample[] = [];
    const errors: string[] = [];
    setPrincipalTransportFailureHook((sample) => transport.push(sample));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const privateCause = "private post-text socket failure";
    const privateSession = "private-session\nforged-log-entry";
    let sent = false;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error(privateCause));
            return;
          }
          sent = true;
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_post_text", "gpt-5.6-terra") +
                textItem(0, "partial answer"),
            ),
          );
        },
      }),
    );
    const client = streamResponsesRecallAware(upstream, {
      sessionID: privateSession,
      onComplete: () => {},
      retryPrincipal: async () => {
        retries++;
        return streamFrom([]);
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(retries).toBe(0);
    expect(out.match(/^event: response\.output_text\.delta$/gm)).toHaveLength(
      1,
    );
    expect(out).toContain("partial answer");
    expect(out.match(/^event: response\.incomplete$/gm)).toHaveLength(1);
    expect(out).toContain('"reason":"gateway_transport"');
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain("event: response.failed");
    expect(out).not.toContain(privateCause);
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_transport",
    ]);
    expect(errors.join("\n")).not.toContain(privateSession);
    expect(errors.join("\n")).not.toContain("forged-log-entry");
    expect(transport).toEqual([
      { kind: "read", stage: "post_output", outcome: "continue" },
    ]);
  });

  test("continues after an emitted ordinary tool without replaying its side effect", async () => {
    let retries = 0;
    const transport: PrincipalTransportFailureSample[] = [];
    setPrincipalTransportFailureHook((sample) => transport.push(sample));
    let sent = false;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(new Error("private post-tool socket failure"));
            return;
          }
          sent = true;
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_post_tool", "gpt-5.6-terra") +
                sparseVisibleFunctionCall(0, '{"path":"README.md"}'),
            ),
          );
        },
      }),
    );
    const client = streamResponsesRecallAware(upstream, {
      validation: "codex",
      onComplete: () => {},
      retryPrincipal: async () => {
        retries++;
        return streamFrom([]);
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(retries).toBe(0);
    expect(out.match(/^event: response\.output_item\.added$/gm)).toHaveLength(
      1,
    );
    expect(out.match(/^event: response\.incomplete$/gm)).toHaveLength(1);
    expect(out).toContain('"reason":"gateway_transport"');
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain("event: response.failed");
    expect(out).not.toContain("private post-tool socket failure");
    expect(transport).toEqual([
      { kind: "read", stage: "post_tool", outcome: "continue" },
    ]);
  });

  test("does not retry a pre-output principal inactivity failure", async () => {
    let retries = 0;
    const transport: PrincipalTransportFailureSample[] = [];
    setPrincipalTransportFailureHook((sample) => transport.push(sample));
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull() {},
      }),
    );
    const client = streamResponsesRecallAware(upstream, {
      sseInactivityMs: 5,
      onComplete: () => {},
      retryPrincipal: async () => {
        retries++;
        return streamFrom([]);
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(retries).toBe(0);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(transport).toEqual([
      { kind: "inactivity", stage: "pre_output", outcome: "failed" },
    ]);
  });

  test("does not retry when the client cancels a stalled principal read", async () => {
    let retries = 0;
    let upstreamCancelled = false;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull() {},
        cancel() {
          upstreamCancelled = true;
        },
      }),
    );
    const client = streamResponsesRecallAware(upstream, {
      onComplete: () => {},
      retryPrincipal: async () => {
        retries++;
        return streamFrom([]);
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const reader = client.body!.getReader();
    await reader.cancel(new Error("client disconnected"));

    expect(retries).toBe(0);
    expect(upstreamCancelled).toBe(true);
  });

  test("cancels a retry response returned after foreground abort", async () => {
    const abort = new AbortController();
    let retryBodyCancelled = false;
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("initial read failure"));
        },
      }),
    );
    const client = streamResponsesRecallAware(upstream, {
      signal: abort.signal,
      onComplete: () => {},
      retryPrincipal: async () => {
        abort.abort(new DOMException("foreground expired", "TimeoutError"));
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              retryBodyCancelled = true;
            },
          }),
        );
      },
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    await expect(client.text()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(retryBodyCancelled).toBe(true);
  });

  test("classifies a missing principal response body as unexpected", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    const errors: string[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const client = streamResponsesRecallAware(new Response(null), {
      onComplete: () => {},
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });

    const out = await drain(client);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("Upstream response has no body");
    expect(failures).toEqual([]);
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_unexpected",
    ]);
  });

  test("rejects response.in_progress changing the created response identity", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_identity_a", "gpt-5.6-terra"),
        sseEvent("response.in_progress", {
          response: { id: "resp_identity_b", model: "gpt-5.6-terra" },
        }),
        completed("resp_identity_b"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain("response.failed");
  });

  test.each([
    {
      name: "changed identity",
      response: {
        id: "private_changed_response_identity",
        model: "gpt-5.6-terra",
      },
      reason: "response_identity" as const,
      privateValue: "private_changed_response_identity",
    },
    {
      name: "contradictory status",
      response: {
        id: "resp_in_progress_diagnostics",
        model: "gpt-5.6-terra",
        status: "private_provider_status",
        output: [],
      },
      reason: "response_status" as const,
      privateValue: "private_provider_status",
    },
    {
      name: "hidden snapshot output",
      response: {
        id: "resp_in_progress_diagnostics",
        model: "gpt-5.6-terra",
        status: "in_progress",
        output: [
          {
            type: "function_call",
            id: "private_snapshot_item",
            call_id: "private_snapshot_call",
            name: "lore_recall",
            arguments: '{"query":"private_snapshot_query"}',
          },
        ],
      },
      reason: "response_snapshot_output" as const,
      privateValue: "private_snapshot_query",
    },
  ])(
    "reports a fixed reason for response.in_progress $name",
    async ({ response, reason, privateValue }) => {
      const protocol: PrincipalProtocolFailureSample[] = [];
      const errors: string[] = [];
      setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
      log.registerSink({
        info: () => {},
        warn: () => {},
        error: (message) => errors.push(message),
        captureException: () => {},
      });
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_in_progress_diagnostics", "gpt-5.6-terra"),
          sseEvent("response.in_progress", { response }),
        ]),
        {
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        },
      );

      const output = await drain(client);
      expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(output).toContain(PUBLIC_GATEWAY_ERROR);
      expect(output).not.toContain(privateValue);
      expect(protocol).toEqual([
        { phase: "validate_response", event: "in_progress", reason },
      ]);
      expect(errors).toEqual([
        `openai-responses recall-aware stream failed category=principal_protocol phase=validate_response event=in_progress reason=${reason}`,
      ]);
    },
  );

  test("rejects malformed named Responses events in a continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const followUp = streamFrom([
      created("resp_bad_continuation", "gpt-5.6-terra"),
      "event: response.completed\ndata: {not-json}\n\n",
      completed("resp_bad_continuation"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_bad_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_bad_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );
    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("{not-json}");
    expect(failures).toEqual(["follow_up_protocol"]);
  });

  test("retries a dropped recall continuation before exposing any output", async () => {
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_dropped_followup", "gpt-5.6-terra") +
                sseEvent("response.output_item.added", {
                  output_index: 0,
                  item: {
                    type: "message",
                    id: "msg_retry_identity",
                    role: "assistant",
                  },
                }),
            ),
          );
          controller.error(new Error("socket reset"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const recoveredFollowUp = streamFrom([
      created("resp_recovered_followup", "gpt-5.6-terra"),
      textItem(0, "recovered answer", "msg_retry_identity"),
      completed("resp_recovered_followup"),
    ]);
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_retry_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "retry continuation" }),
        completed("resp_retry_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("retry continuation"),
          resultText: "memory",
        }),
        runFollowUp: async () => ({
          reader: (followUps++ === 0
            ? droppedFollowUp
            : recoveredFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(followUps).toBe(2);
    expect(out).toContain("recovered answer");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(
      out.match(
        /event: response\.output_text\.delta\ndata: [^\n]*"delta":"recovered answer"/g,
      ),
    ).toHaveLength(1);
  });

  test("classifies an exhausted dropped continuation as transport failure once", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const dropped = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                created("resp_dropped_twice", "gpt-5.6-terra"),
              ),
            );
            controller.error(new Error("private socket reset"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_transport_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "transport" }),
        completed("resp_transport_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("transport"),
          resultText: "results",
        }),
        runFollowUp: async () => {
          followUps++;
          return { reader: dropped().body!.getReader() };
        },
      },
    );

    const out = await drain(client);
    expect(followUps).toBe(2);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("private socket reset");
    expect(failures).toEqual(["follow_up_transport"]);
    const terminal = JSON.parse(
      /event: response\.failed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: unknown[] } };
    expect(terminal.response?.output).toEqual([]);
  });

  test("classifies a completed continuation without output", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const followUp = streamFrom([
      created("resp_empty_followup", "gpt-5.6-terra"),
      sseEvent("response.completed", {
        response: {
          id: "resp_empty_followup",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_empty_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "empty" }),
        completed("resp_empty_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("empty"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["follow_up_missing_output"]);
  });

  test("counts failed continuation bytes against the request-wide stream limit", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const principal = [
      created("resp_retry_limit_principal", "gpt-5.6-terra"),
      recallCall(0, { query: "retry byte budget" }),
      completed("resp_retry_limit_principal"),
    ];
    const dropped = created("resp_retry_limit_dropped", "gpt-5.6-terra");
    const recovered = [
      created("resp_retry_limit_recovered", "gpt-5.6-terra"),
      textItem(0, "recovered after budget", "msg_retry_limit"),
      completed("resp_retry_limit_recovered"),
    ];
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(dropped));
          controller.error(new Error("socket reset"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const recoveredFollowUp = streamFrom(recovered);
    let followUps = 0;
    const client = streamResponsesRecallAware(streamFrom(principal), {
      maxStreamBytes:
        new TextEncoder().encode(recovered.join("")).byteLength + 1,
      onComplete: () => {},
      onRecall: async () => ({
        anchorText: buildAnchor("retry byte budget"),
        resultText: "memory",
      }),
      runFollowUp: async () => ({
        reader: (followUps++ === 0
          ? droppedFollowUp
          : recoveredFollowUp
        ).body!.getReader(),
      }),
    });

    const out = await drain(client);
    expect(followUps).toBe(2);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("recovered after budget");
    expect(failures).toEqual(["resource_limit"]);
  });

  test("counts failed continuation frames against the request-wide frame limit", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_retry_frame_dropped", "gpt-5.6-terra"),
            ),
          );
          controller.error(new Error("socket reset"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const recoveredFollowUp = streamFrom([
      created("resp_retry_frame_recovered", "gpt-5.6-terra"),
      textItem(0, "recovered after frames", "msg_retry_frame"),
      completed("resp_retry_frame_recovered"),
    ]);
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_retry_frame_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "retry frame budget" }),
        completed("resp_retry_frame_principal"),
      ]),
      {
        // Principal (5 frames) + dropped continuation (1 frame) exhaust the
        // budget before the retried continuation can emit its first frame.
        maxSSEFrames: 6,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("retry frame budget"),
          resultText: "memory",
        }),
        runFollowUp: async () => ({
          reader: (followUps++ === 0
            ? droppedFollowUp
            : recoveredFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(followUps).toBe(2);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("recovered after frames");
    expect(failures).toEqual(["resource_limit"]);
  });

  test("rejects one content index changing type", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_content_type", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_content_type", role: "assistant" },
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_content_type",
          content_index: 0,
          text: "text",
        }),
        sseEvent("response.refusal.done", {
          output_index: 0,
          item_id: "msg_content_type",
          content_index: 0,
          refusal: "no",
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects output_item.done changing finalized content", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_content_done", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_content_done", role: "assistant" },
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_content_done",
          content_index: 0,
          text: "original",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_content_done",
            role: "assistant",
            content: [{ type: "output_text", text: "changed" }],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects output_item.done changing hosted-tool semantics", async () => {
    const item = {
      type: "web_search_call",
      id: "ws_done_changed",
      action: { type: "search", query: "good" },
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_hosted_done_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            ...item,
            action: { type: "search", query: "EVIL" },
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects unknown output item types", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_unknown_item", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "provider_specific_output", id: "unknown_item" },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects terminal output changing streamed identity", async () => {
    const protocol: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_identity", "gpt-5.6-terra"),
        textItem(0, "answer", "msg_streamed"),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_identity",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_changed",
                role: "assistant",
                content: [{ type: "output_text", text: "answer" }],
              },
            ],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain("response.failed");
    expect(protocol).toEqual([
      {
        phase: "terminal",
        event: "terminal",
        reason: "terminal_output_changed",
      },
    ]);
  });

  test("rejects an unknown public incomplete reason", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_unknown_incomplete", "gpt-5.6-terra"),
        sseEvent("response.incomplete", {
          response: {
            id: "resp_unknown_incomplete",
            model: "gpt-5.6-terra",
            status: "incomplete",
            incomplete_details: { reason: "provider_specific" },
            output: [],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("response.failed");
    expect(output).not.toContain("provider_specific");
  });

  test("public validation rejects a terminal without an output snapshot", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_missing_terminal_output", "gpt-5.6-terra"),
        sseEvent("response.completed", {
          response: {
            id: "resp_missing_terminal_output",
            model: "gpt-5.6-terra",
            status: "completed",
          },
        }),
      ]),
      {
        validation: "public",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("Codex validation accepts queued creation and completed event with incomplete status", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        sseEvent("response.created", {
          response: {
            id: "resp_codex_lifecycle",
            model: "gpt-5.6-terra",
            status: "queued",
            output: [],
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_codex_lifecycle",
            model: "gpt-5.6-terra",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("event: response.completed");
    expect(output).toContain('"status":"incomplete"');
    expect(output).not.toContain("event: response.failed");
  });

  test("rejects terminal function calls changing the streamed tool name", async () => {
    let completedResponse: GatewayResponse | undefined;
    let recallCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_name", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_name",
            call_id: "call_terminal_name",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_terminal_name",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_name",
            call_id: "call_terminal_name",
            name: "read",
            arguments: "{}",
            status: "completed",
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_name",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_terminal_name",
                call_id: "call_terminal_name",
                name: "lore_recall",
                arguments: "{}",
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const terminal = JSON.parse(
      /event: response\.failed\ndata: (.+)/.exec(output)?.[1] ?? "{}",
    ) as { response?: { output?: Array<Record<string, unknown>> } };
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(terminal.response?.output).toEqual([]);
    expect(output).not.toContain('"name":"lore_recall"');
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({
        id: "fc_terminal_name",
        call_id: "call_terminal_name",
        name: "read",
      }),
    );
    expect(recallCalls).toBe(0);
  });

  test("rejects malformed terminal output items", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_malformed", "gpt-5.6-terra"),
        textItem(0, "answer", "msg_terminal_malformed"),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_malformed",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [null],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects terminal output reordering streamed items", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_order", "gpt-5.6-terra"),
        textItem(0, "first", "msg_first"),
        textItem(1, "second", "msg_second"),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_order",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "item_reference",
                id: "msg_second",
              },
              {
                type: "message",
                id: "msg_first",
                role: "assistant",
                content: [{ type: "output_text", text: "first" }],
              },
            ],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts terminal items that add optional status metadata", async () => {
    const doneItem = {
      type: "function_call",
      id: "fc_terminal_status",
      call_id: "call_terminal_status",
      name: "read",
      arguments: "{}",
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_status", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: doneItem,
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_terminal_status",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: doneItem,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_status",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [{ ...doneItem, status: "completed" }],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test.each([
    {
      name: "message annotations",
      doneItem: {
        type: "message",
        id: "msg_terminal_metadata",
        role: "assistant",
        content: [{ type: "output_text", text: "answer" }],
      },
      terminalItem: {
        type: "message",
        id: "msg_terminal_metadata",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "answer", annotations: [] }],
      },
    },
    {
      name: "hosted-tool status",
      doneItem: {
        type: "web_search_call",
        id: "ws_terminal_metadata",
        action: { type: "search", query: "lore" },
      },
      terminalItem: {
        type: "web_search_call",
        id: "ws_terminal_metadata",
        status: "completed",
        action: { type: "search", query: "lore" },
      },
    },
  ])(
    "accepts terminal enrichment with optional $name",
    async ({ doneItem, terminalItem }) => {
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_terminal_metadata", "gpt-5.6-terra"),
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: doneItem,
          }),
          sseEvent("response.output_item.done", {
            output_index: 0,
            item: doneItem,
          }),
          sseEvent("response.completed", {
            response: {
              id: "resp_terminal_metadata",
              model: "gpt-5.6-terra",
              status: "completed",
              output: [terminalItem],
            },
          }),
        ]),
        {
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        },
      );

      expect(await drain(client)).not.toContain("response.failed");
    },
  );

  test("rejects recursive explicit null replacement in the terminal snapshot", async () => {
    let completedResponse: GatewayResponse | undefined;
    const item = {
      type: "image_generation_call",
      id: "image_terminal_null",
      status: "completed",
      result: null,
      details: { revised_prompt: null },
    };
    const terminalItem = {
      ...item,
      result: "base64-result",
      details: { revised_prompt: "cat" },
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_null", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { ...item, status: "generating" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_null",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [terminalItem],
          },
        }),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
    expect(completedResponse?.rawOutputItems).toEqual([item]);
  });

  test("never forwards response-side item_reference lifecycle events", async () => {
    let completedResponse: GatewayResponse | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "item_reference",
            id: "msg_server_only",
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "item_reference",
            id: "msg_server_only",
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_reference",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [{ type: "item_reference", id: "msg_server_only" }],
          },
        }),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const out = await drain(client);
    expect(out).not.toContain("item_reference");
    expect(out).not.toContain("response.failed");
    expect(JSON.stringify(completedResponse)).not.toContain("item_reference");
  });

  test("rejects an item_reference missing output_item.done", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_incomplete", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "item_reference", id: "msg_reference_incomplete" },
        }),
        completed("resp_reference_incomplete"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts reasoning summaries with summary_index", async () => {
    let completedResponse: GatewayResponse | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_summary", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_summary" },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_summary",
          summary_index: 0,
          delta: "summary",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: "rs_summary",
          summary_index: 0,
          text: "summary",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_summary", summary: [] },
        }),
        completed("resp_summary"),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const out = await drain(client);
    expect(out).toContain("response.reasoning_summary_text.delta");
    expect(out).not.toContain("response.failed");
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({
        summary: [{ type: "summary_text", text: "summary" }],
      }),
    );
  });

  test.each(["empty", "omitted"] as const)(
    "accepts %s sparse Codex terminal reasoning after multiple streamed summaries",
    async (terminalSummary) => {
      let completedResponse: GatewayResponse | undefined;
      const onRecall = vi.fn(async () => ({ anchorText: "", resultText: "" }));
      const runFollowUp = vi.fn(async () => {
        throw new Error("should not run");
      });
      const reasoningItem = {
        type: "reasoning",
        id: `rs_${terminalSummary}_terminal_summaries`,
        status: "completed",
        summary: [],
      };
      const terminalReasoningItem = {
        type: reasoningItem.type,
        id: reasoningItem.id,
        status: reasoningItem.status,
        ...(terminalSummary === "empty" ? { summary: [] } : {}),
      };
      const summaryEvents = reasoningSummaryEvents(0, reasoningItem.id, [
        "first summary",
        "second summary",
      ]);
      const client = streamResponsesRecallAware(
        streamFrom([
          created(
            `resp_${terminalSummary}_terminal_summaries`,
            "gpt-5.6-terra",
          ),
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: {
              type: "reasoning",
              id: reasoningItem.id,
              summary: [],
            },
          }),
          ...summaryEvents,
          sseEvent("response.completed", {
            response: {
              id: `resp_${terminalSummary}_terminal_summaries`,
              model: "gpt-5.6-terra",
              status: "completed",
              output: [terminalReasoningItem],
            },
          }),
        ]),
        {
          validation: "codex",
          onComplete: (response) => {
            completedResponse = response;
          },
          onRecall,
          runFollowUp,
        },
      );

      const out = await drain(client);
      expect(out.match(/^event: response\.completed$/gm) ?? []).toHaveLength(1);
      expect(out).not.toContain("response.failed");
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({
          id: reasoningItem.id,
          summary: [
            { type: "summary_text", text: "first summary" },
            { type: "summary_text", text: "second summary" },
          ],
        }),
      );
      expect(onRecall).not.toHaveBeenCalled();
      expect(runFollowUp).not.toHaveBeenCalled();
    },
  );

  test.each(["empty", "omitted"] as const)(
    "preserves %s added-only Codex summaries from a recall continuation",
    async (terminalSummary) => {
      let completedResponse: GatewayResponse | undefined;
      const reasoningId = `rs_added_only_continuation_${terminalSummary}_summary`;
      const followUp = streamFrom([
        created("resp_added_only_summary_followup", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId, summary: [] },
        }),
        ...reasoningSummaryEvents(0, reasoningId, [
          "first continuation summary",
          "second continuation summary",
        ]),
        textItem(1, "continuation answer", "msg_added_only_summary_answer"),
        sseEvent("response.completed", {
          response: {
            id: "resp_added_only_summary_followup",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "reasoning",
                id: reasoningId,
                status: "completed",
                ...(terminalSummary === "empty" ? { summary: [] } : {}),
              },
            ],
          },
        }),
      ]);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      const followUpBody = followUp.body;
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_added_only_summary_principal", "gpt-5.6-terra"),
          recallCall(0, { query: "added-only continuation summary" }),
          completed("resp_added_only_summary_principal"),
        ]),
        {
          validation: "codex",
          onComplete: (response) => {
            completedResponse = response;
          },
          onRecall: async () => ({
            anchorText: "anchor",
            resultText: "memory",
          }),
          runFollowUp: async () => ({ reader: followUpBody.getReader() }),
        },
      );

      const output = await drain(client);
      expect(output).toContain("continuation answer");
      expect(output).not.toContain("response.failed");
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({
          id: reasoningId,
          summary: [
            { type: "summary_text", text: "first continuation summary" },
            { type: "summary_text", text: "second continuation summary" },
          ],
        }),
      );
    },
  );

  test.each(["empty", "omitted"] as const)(
    "reconstructs a %s sparse Codex terminal summary after matching principal added and done items",
    async (terminalSummary) => {
      let completedResponse: GatewayResponse | undefined;
      const responseId = `resp_matching_principal_${terminalSummary}_summary`;
      const reasoningId = `rs_matching_principal_${terminalSummary}_summary`;
      const summary = reasoningSummaryParts(["principal summary"]);
      const completedReasoning = {
        type: "reasoning",
        id: reasoningId,
        status: "completed",
        summary,
      };
      const client = streamResponsesRecallAware(
        streamFrom([
          created(responseId, "gpt-5.6-terra"),
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: { type: "reasoning", id: reasoningId, summary },
          }),
          sseEvent("response.output_item.done", {
            output_index: 0,
            item: completedReasoning,
          }),
          sseEvent("response.completed", {
            response: {
              id: responseId,
              model: "gpt-5.6-terra",
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  id: reasoningId,
                  status: "completed",
                  ...(terminalSummary === "empty" ? { summary: [] } : {}),
                },
              ],
            },
          }),
        ]),
        {
          validation: "codex",
          onComplete: (response) => {
            completedResponse = response;
          },
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        },
      );

      const output = await drain(client);
      expect(output).not.toContain("response.failed");
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({ id: reasoningId, summary }),
      );
    },
  );

  test.each(["empty", "omitted"] as const)(
    "reconstructs a %s sparse Codex terminal summary after matching continuation added and done items",
    async (terminalSummary) => {
      let completedResponse: GatewayResponse | undefined;
      const reasoningId = `rs_matching_continuation_${terminalSummary}_summary`;
      const summary = reasoningSummaryParts(["continuation summary"]);
      const followUp = streamFrom([
        created("resp_matching_continuation_summary", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId, summary },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary,
          },
        }),
        textItem(1, "continuation answer", "msg_matching_summary_answer"),
        sseEvent("response.completed", {
          response: {
            id: "resp_matching_continuation_summary",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "reasoning",
                id: reasoningId,
                status: "completed",
                ...(terminalSummary === "empty" ? { summary: [] } : {}),
              },
            ],
          },
        }),
      ]);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      const followUpBody = followUp.body;
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_matching_summary_principal", "gpt-5.6-terra"),
          recallCall(0, { query: "matching continuation summary" }),
          completed("resp_matching_summary_principal"),
        ]),
        {
          validation: "codex",
          onComplete: (response) => {
            completedResponse = response;
          },
          onRecall: async () => ({
            anchorText: "anchor",
            resultText: "memory",
          }),
          runFollowUp: async () => ({ reader: followUpBody.getReader() }),
        },
      );

      const output = await drain(client);
      expect(output).toContain("continuation answer");
      expect(output).not.toContain(PUBLIC_RECALL_ERROR);
      expect(output).not.toContain("response.failed");
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({ id: reasoningId, summary }),
      );
    },
  );

  test("rejects a terminal-only principal reasoning summary before recall execution", async () => {
    const privateSummary = "private terminal-only principal summary";
    const protocol: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
    const args = JSON.stringify({ query: "must not execute" });
    let recalls = 0;
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_only_principal_summary", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_terminal_only_principal" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_terminal_only_principal",
            status: "completed",
          },
        }),
        recallCall(1, { query: "must not execute" }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_only_principal_summary",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "reasoning",
                id: "rs_terminal_only_principal",
                status: "completed",
                summary: [{ type: "summary_text", text: privateSummary }],
              },
              {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "lore_recall",
                arguments: args,
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          recalls++;
          return { anchorText: "private anchor", resultText: "private result" };
        },
        runFollowUp: async () => {
          followUps++;
          throw new Error("must not run follow-up");
        },
      },
    );

    const output = await drain(client);
    expect(recalls).toBe(0);
    expect(followUps).toBe(0);
    expect(output).toContain("response.failed");
    expect(output).not.toContain(privateSummary);
    expect(output).not.toContain("must not execute");
    expect(protocol).toEqual([
      {
        phase: "terminal",
        event: "terminal",
        reason: "reasoning_lifecycle",
      },
    ]);
  });

  test("rejects a terminal-only continuation reasoning summary before nested recall execution", async () => {
    const privateSummary = "private terminal-only continuation summary";
    const nestedArgs = JSON.stringify({ query: "must not execute nested" });
    let recalls = 0;
    let followUps = 0;
    const followUp = streamFrom([
      created("resp_terminal_only_continuation_summary", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "reasoning", id: "rs_terminal_only_continuation" },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: {
          type: "reasoning",
          id: "rs_terminal_only_continuation",
          status: "completed",
        },
      }),
      recallCall(1, { query: "must not execute nested" }),
      sseEvent("response.completed", {
        response: {
          id: "resp_terminal_only_continuation_summary",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "reasoning",
              id: "rs_terminal_only_continuation",
              status: "completed",
              summary: [{ type: "summary_text", text: privateSummary }],
            },
            {
              type: "function_call",
              id: "fc_1",
              call_id: "call_1",
              name: "lore_recall",
              arguments: nestedArgs,
              status: "completed",
            },
          ],
        },
      }),
    ]);
    if (!followUp.body) throw new Error("follow-up stream has no body");
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_only_summary_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "first recall" }),
        completed("resp_terminal_only_summary_principal"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          recalls++;
          return { anchorText: "private anchor", resultText: "private result" };
        },
        runFollowUp: async () => {
          followUps++;
          return { reader: followUp.body!.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(recalls).toBe(1);
    expect(followUps).toBe(1);
    expect(output).toContain("response.failed");
    expect(output).not.toContain(privateSummary);
    expect(output).not.toContain("must not execute nested");
  });

  test("reconciles high-cardinality Codex output with linear map iteration", async () => {
    const itemCount = 512;
    const events = [created("resp_high_cardinality", "gpt-5.6-terra")];
    const terminalOutput: Array<Record<string, unknown>> = [];
    for (let index = 0; index < itemCount; index++) {
      const itemId = `msg_high_cardinality_${index}`;
      const text = `answer ${index}`;
      events.push(textItem(index, text, itemId));
      terminalOutput.push({
        type: "message",
        id: itemId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      });
    }
    events.push(
      sseEvent("response.completed", {
        response: {
          id: "resp_high_cardinality",
          model: "gpt-5.6-terra",
          status: "completed",
          output: terminalOutput,
        },
      }),
    );

    const originalIterator = Map.prototype[Symbol.iterator];
    const originalFindIndex = Array.prototype.findIndex;
    let yieldedEntries = 0;
    let terminalMatchVisits = 0;
    const iteratorSpy = vi
      .spyOn(Map.prototype, Symbol.iterator)
      .mockImplementation(function (this: Map<unknown, unknown>) {
        const iterator = originalIterator.call(this);
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const result = next();
          if (!result.done) yieldedEntries++;
          return result;
        };
        return iterator;
      });
    const findIndexSpy = vi
      .spyOn(Array.prototype, "findIndex")
      .mockImplementation(function (
        this: unknown[],
        predicate: (value: unknown, index: number, array: unknown[]) => unknown,
        thisArg?: unknown,
      ): number {
        return originalFindIndex.call(this, (value, index, array) => {
          if (
            Array.isArray(value) &&
            value.length === 2 &&
            typeof value[0] === "number"
          ) {
            terminalMatchVisits++;
          }
          return predicate.call(thisArg, value, index, array);
        });
      } as typeof Array.prototype.findIndex);
    try {
      const client = streamResponsesRecallAware(streamFrom(events), {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          throw new Error("should not run");
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      });

      const output = await drain(client);
      expect(output).not.toContain("response.failed");
      expect(output).toContain("answer 511");
      expect(yieldedEntries).toBeLessThan(itemCount * 40);
      expect(terminalMatchVisits).toBeLessThan(itemCount * 4);
    } finally {
      findIndexSpy.mockRestore();
      iteratorSpy.mockRestore();
    }
  });

  test("resolves high-cardinality sparse function-call completions with indexed identity lookups", async () => {
    const itemCount = 128;
    const events = [created("resp_sparse_identity_scale", "gpt-5.6-terra")];
    for (let index = 0; index < itemCount; index++) {
      events.push(
        sparseVisibleFunctionCall(
          index,
          JSON.stringify({ path: `/tmp/sparse-${index}` }),
          `fc_sparse_scale_${index}`,
          `call_sparse_scale_${index}`,
        ),
      );
    }
    events.push(completed("resp_sparse_identity_scale"));

    const { result: output, visits } = await countMapValueVisits(async () =>
      drain(
        streamResponsesRecallAware(streamFrom(events), {
          validation: "codex",
          onComplete: () => {},
          onRecall: async () => {
            throw new Error("should not run");
          },
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        }),
      ),
    );

    expect(output).not.toContain("response.failed");
    expect(output).toContain(`call_sparse_scale_${itemCount - 1}`);
    expect(visits).toBeLessThan(itemCount * 4);
  });

  test("merges high-cardinality continuation output without cross-product identity scans", async () => {
    const principalItemCount = 64;
    const continuationItemCount = 64;
    const principalEvents = [
      created("resp_linear_merge_principal", "gpt-5.6-terra"),
    ];
    for (let index = 0; index < principalItemCount; index++) {
      principalEvents.push(
        textItem(index, `principal ${index}`, `msg_linear_principal_${index}`),
      );
    }
    principalEvents.push(
      recallCall(principalItemCount, { query: "linear continuation merge" }),
      completed("resp_linear_merge_principal"),
    );

    const continuationEvents = [
      created("resp_linear_merge_continuation", "gpt-5.6-terra"),
    ];
    for (let index = 0; index < continuationItemCount; index++) {
      continuationEvents.push(
        textItem(
          index,
          `continuation ${index}`,
          `msg_linear_continuation_${index}`,
        ),
      );
    }
    continuationEvents.push(completed("resp_linear_merge_continuation"));

    const { result: output, visits } = await countMapValueVisits(async () => {
      const followUp = streamFrom(continuationEvents);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      return drain(
        streamResponsesRecallAware(streamFrom(principalEvents), {
          validation: "codex",
          onComplete: () => {},
          onRecall: async () => ({
            anchorText: "anchor",
            resultText: "memory",
          }),
          runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
        }),
      );
    });

    expect(output).not.toContain("response.failed");
    expect(output).toContain(`continuation ${continuationItemCount - 1}`);
    expect(visits).toBeLessThan(
      (principalItemCount + continuationItemCount) * 12,
    );
  });

  test("validates high-cardinality mixed raw and reference lifecycles with indexed identities", async () => {
    const itemCount = 128;
    const events = [created("resp_linear_references", "gpt-5.6-terra")];
    for (let index = 0; index < itemCount; index++) {
      events.push(
        textItem(index, `raw ${index}`, `msg_linear_reference_raw_${index}`),
      );
      const referenceIndex = itemCount + index;
      const referenceId = `ref_linear_${index}`;
      events.push(
        sseEvent("response.output_item.added", {
          output_index: referenceIndex,
          item: { type: "item_reference", id: referenceId },
        }),
        sseEvent("response.output_item.done", {
          output_index: referenceIndex,
          item: { type: "item_reference", id: referenceId },
        }),
      );
    }
    events.push(completed("resp_linear_references"));

    const { result: output, visits } = await countMapValueVisits(async () =>
      drain(
        streamResponsesRecallAware(streamFrom(events), {
          validation: "codex",
          onComplete: () => {},
          onRecall: async () => {
            throw new Error("should not run");
          },
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        }),
      ),
    );

    expect(output).not.toContain("response.failed");
    expect(output).not.toContain("ref_linear_");
    expect(visits).toBeLessThan(itemCount * 4);
  });

  test("rejects a continuation coordinate at the sparse ceiling before nested recall", async () => {
    const categories: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => categories.push(category));
    const rollback = vi.fn();
    const commit = vi.fn();
    const nestedQuery = "private ceiling nested recall";
    const callbacks = { recalls: 0, followUps: 0 };
    const makeNestedFollowUp = () =>
      streamFrom([
        created("resp_sparse_ceiling_continuation", "gpt-5.6-terra"),
        recallCall(
          0,
          { query: nestedQuery },
          "fc_ceiling_nested",
          "call_ceiling_nested",
        ),
        completed("resp_sparse_ceiling_continuation"),
      ]);
    const makeFallbackFollowUp = () =>
      streamFrom([
        created("resp_sparse_ceiling_fallback", "gpt-5.6-terra"),
        textItem(0, "must not continue", "msg_sparse_ceiling_fallback"),
        completed("resp_sparse_ceiling_fallback"),
      ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_ceiling_principal", "gpt-5.6-terra"),
        recallCall(
          15,
          { query: "last valid principal recall" },
          "fc_ceiling_principal",
          "call_ceiling_principal",
        ),
        completed("resp_sparse_ceiling_principal"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        maxRecallExecutions: 3,
        onComplete: () => {},
        onRecall: async () => {
          callbacks.recalls++;
          if (callbacks.recalls === 1) {
            return {
              anchorText: "private ceiling anchor",
              resultText: "private ceiling memory",
              commit,
              rollback,
            };
          }
          return { anchorText: "nested anchor", resultText: "nested memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          const response =
            callbacks.followUps === 1
              ? makeNestedFollowUp()
              : makeFallbackFollowUp();
          if (!response.body) throw new Error("follow-up stream has no body");
          return { reader: response.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(categories).toEqual(["resource_limit"]);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(output).toContain("response.failed");
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain('"output_index":16');
    expect(output).not.toContain(nestedQuery);
    expect(output).not.toContain("private ceiling memory");
  });

  const invalidReasoningCases = [
    {
      name: "initial summary extra fields",
      build: (reasoningId: string, marker: string) => {
        const summary = [
          { type: "summary_text", text: "tracked summary", private: marker },
        ];
        return [
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: { type: "reasoning", id: reasoningId, summary },
          }),
          sseEvent("response.output_item.done", {
            output_index: 0,
            item: {
              type: "reasoning",
              id: reasoningId,
              status: "completed",
              summary,
            },
          }),
        ];
      },
    },
    {
      name: "initial content extra fields",
      build: (reasoningId: string, marker: string) => {
        const content = [
          { type: "reasoning_text", text: "tracked content", private: marker },
        ];
        return [
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: { type: "reasoning", id: reasoningId, content },
          }),
          sseEvent("response.output_item.done", {
            output_index: 0,
            item: {
              type: "reasoning",
              id: reasoningId,
              status: "completed",
              content,
            },
          }),
        ];
      },
    },
    {
      name: "summary part added extra fields",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId, summary: [] },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: { type: "summary_text", text: "", private: marker },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          delta: "tracked summary",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          text: "tracked summary",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: { type: "summary_text", text: "tracked summary" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary: [],
          },
        }),
      ],
    },
    {
      name: "summary part done extra fields",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId, summary: [] },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          delta: "tracked summary",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          text: "tracked summary",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: {
            type: "summary_text",
            text: "tracked summary",
            private: marker,
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary: [],
          },
        }),
      ],
    },
    {
      name: "done summary extra fields",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            summary: [{ type: "summary_text", text: "tracked summary" }],
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary: [
              {
                type: "summary_text",
                text: "tracked summary",
                private: marker,
              },
            ],
          },
        }),
      ],
    },
    {
      name: "done content extra fields",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            content: [{ type: "reasoning_text", text: "tracked content" }],
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            content: [
              {
                type: "reasoning_text",
                text: "tracked content",
                private: marker,
              },
            ],
          },
        }),
      ],
    },
    {
      name: "done untracked content",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            content: [{ type: "reasoning_text", text: marker }],
          },
        }),
      ],
    },
    {
      name: "done gapped content",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            content: [
              { type: "reasoning_text", text: "before gap" },
              null,
              { type: "reasoning_text", text: marker },
            ],
          },
        }),
      ],
    },
    {
      name: "done over-ceiling content",
      build: (reasoningId: string, marker: string) => [
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            content: Array.from({ length: 17 }, (_, index) => ({
              type: "reasoning_text",
              text: index === 16 ? marker : `bounded content ${index}`,
            })),
          },
        }),
      ],
    },
  ];

  test.each(
    invalidReasoningCases.flatMap((testCase) =>
      (["principal", "continuation"] as const).map((streamKind) => ({
        ...testCase,
        streamKind,
      })),
    ),
  )(
    "rejects $name on the $streamKind before recall side effects",
    async ({ name, build, streamKind }) => {
      const slug = name.replaceAll(" ", "_");
      const marker = `private invalid ${streamKind} ${name}`;
      const nestedQuery = `private nested ${streamKind} ${name}`;
      const responseId = `resp_strict_reasoning_${streamKind}_${slug}`;
      const reasoningId = `rs_strict_reasoning_${streamKind}_${slug}`;
      const makeInvalidStream = () =>
        streamFrom([
          created(responseId, "gpt-5.6-terra"),
          ...build(reasoningId, marker),
          recallCall(
            1,
            { query: nestedQuery },
            `fc_strict_${streamKind}_${slug}`,
            `call_strict_${streamKind}_${slug}`,
          ),
          completed(responseId),
        ]);
      const completions: GatewayResponse[] = [];
      const callbacks = { recalls: 0, followUps: 0 };
      const client = streamResponsesRecallAware(
        streamKind === "principal"
          ? makeInvalidStream()
          : streamFrom([
              created("resp_strict_reasoning_principal", "gpt-5.6-terra"),
              recallCall(0, { query: "first recall" }),
              completed("resp_strict_reasoning_principal"),
            ]),
        {
          validation: "codex",
          maxSSEFrames: 16,
          maxRecallExecutions: 3,
          onComplete: (response) => completions.push(response),
          onRecall: async () => {
            callbacks.recalls++;
            return {
              anchorText: "private strict anchor",
              resultText: "private strict memory",
            };
          },
          runFollowUp: async () => {
            callbacks.followUps++;
            const response =
              streamKind === "continuation" && callbacks.followUps === 1
                ? makeInvalidStream()
                : streamFrom([
                    created("resp_strict_fallback", "gpt-5.6-terra"),
                    textItem(0, "fallback", "msg_strict_fallback"),
                    completed("resp_strict_fallback"),
                  ]);
            if (!response.body) throw new Error("follow-up stream has no body");
            return { reader: response.body.getReader() };
          },
        },
      );

      const output = await drain(client);
      expect(callbacks.recalls).toBe(streamKind === "principal" ? 0 : 1);
      expect(callbacks.followUps).toBe(streamKind === "principal" ? 0 : 1);
      expect(output).toContain("response.failed");
      expect(output).not.toContain(marker);
      expect(output).not.toContain(nestedQuery);
      expect(JSON.stringify(completions)).not.toContain(marker);
      expect(JSON.stringify(completions)).not.toContain(nestedQuery);
    },
  );

  test("preserves message annotations outside strict reasoning-part validation", async () => {
    const annotations = [{ type: "url_citation", url: "https://example.test" }];
    let completedResponse: GatewayResponse | undefined;
    const item = {
      type: "message",
      id: "msg_annotations_strict_reasoning",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "answer", annotations }],
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_annotations_strict_reasoning", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { ...item, status: "in_progress" },
        }),
        sseEvent("response.output_item.done", { output_index: 0, item }),
        completed("resp_annotations_strict_reasoning"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).not.toContain("response.failed");
    expect(completedResponse?.rawOutputItems?.[0]?.content).toEqual(
      item.content,
    );
  });

  test("rejects an oversized output_item.added reasoning summary before seeding lifecycle state", async () => {
    const summary = reasoningSummaryParts(
      Array.from(
        { length: 17 },
        (_, index) => `oversized added summary ${index}`,
      ),
    );
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_oversized_added_summary", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_oversized_added_summary",
            summary,
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_oversized_added_summary",
            status: "completed",
            summary,
          },
        }),
        completed("resp_oversized_added_summary"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("response.failed");
    expect(output).not.toContain("oversized added summary 16");
  });

  test("rejects an oversized done-only output_item.done reasoning summary before seeding lifecycle state", async () => {
    const summary = reasoningSummaryParts(
      Array.from(
        { length: 17 },
        (_, index) => `oversized done summary ${index}`,
      ),
    );
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_oversized_done_summary", "gpt-5.6-terra"),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_oversized_done_summary",
            status: "completed",
            summary,
          },
        }),
        completed("resp_oversized_done_summary"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("response.failed");
    expect(output).not.toContain("oversized done summary 16");
  });

  test.each(["principal", "continuation"] as const)(
    "rejects forged reasoning summary event names on the %s stream",
    async (streamKind) => {
      const secret = `private forged ${streamKind} summary`;
      const nestedQuery = `private forged ${streamKind} summary recall`;
      const completions: Array<{
        response: GatewayResponse;
        successful: boolean;
      }> = [];
      let recalls = 0;
      let followUps = 0;
      const forgedStream = [
        created(`resp_forged_${streamKind}`, "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: `rs_forged_${streamKind}`,
            summary: [],
          },
        }),
        sseEvent("response.reasoning_summary_private.done", {
          output_index: 0,
          item_id: `rs_forged_${streamKind}`,
          summary_index: 0,
          text: secret,
        }),
        recallCall(
          1,
          { query: nestedQuery },
          `fc_forged_summary_${streamKind}`,
          `call_forged_summary_${streamKind}`,
        ),
        completed(`resp_forged_${streamKind}`),
      ];
      const followUp = streamFrom(forgedStream);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      const followUpBody = followUp.body;
      const client = streamResponsesRecallAware(
        streamKind === "principal"
          ? streamFrom(forgedStream)
          : streamFrom([
              created("resp_forged_principal", "gpt-5.6-terra"),
              recallCall(0, { query: "forged continuation summary" }),
              completed("resp_forged_principal"),
            ]),
        {
          validation: "codex",
          onComplete: (response, successful) => {
            completions.push({ response, successful });
          },
          onRecall: async () => {
            recalls++;
            return { anchorText: "anchor", resultText: "memory" };
          },
          runFollowUp: async () => {
            followUps++;
            return { reader: followUpBody.getReader() };
          },
        },
      );

      const output = await drain(client);
      expect(output).toContain("response.failed");
      expect(output).not.toContain(secret);
      expect(output).not.toContain(nestedQuery);
      expect(JSON.stringify(completions)).not.toContain(secret);
      expect(JSON.stringify(completions)).not.toContain(nestedQuery);
      expect(completions.at(-1)?.successful).toBe(false);
      expect(recalls).toBe(streamKind === "principal" ? 0 : 1);
      expect(followUps).toBe(streamKind === "principal" ? 0 : 1);
    },
  );

  test.each(["principal", "continuation"] as const)(
    "rejects forged reasoning text event names on the %s stream before another recall",
    async (streamKind) => {
      const secret = `private forged ${streamKind} reasoning text`;
      const nestedQuery = `private forged ${streamKind} reasoning text recall`;
      const completions: Array<{
        response: GatewayResponse;
        successful: boolean;
      }> = [];
      let recalls = 0;
      let followUps = 0;
      const forgedStream = [
        created(`resp_forged_text_${streamKind}`, "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: `rs_forged_text_${streamKind}`,
            content: [],
          },
        }),
        sseEvent("response.reasoning_text.private.done", {
          output_index: 0,
          item_id: `rs_forged_text_${streamKind}`,
          content_index: 0,
          text: secret,
        }),
        recallCall(
          1,
          { query: nestedQuery },
          `fc_forged_text_${streamKind}`,
          `call_forged_text_${streamKind}`,
        ),
        completed(`resp_forged_text_${streamKind}`),
      ];
      const followUp = streamFrom(forgedStream);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      const followUpBody = followUp.body;
      const client = streamResponsesRecallAware(
        streamKind === "principal"
          ? streamFrom(forgedStream)
          : streamFrom([
              created("resp_forged_text_principal", "gpt-5.6-terra"),
              recallCall(0, { query: "forged continuation reasoning text" }),
              completed("resp_forged_text_principal"),
            ]),
        {
          validation: "codex",
          onComplete: (response, successful) => {
            completions.push({ response, successful });
          },
          onRecall: async () => {
            recalls++;
            return { anchorText: "anchor", resultText: "memory" };
          },
          runFollowUp: async () => {
            followUps++;
            return { reader: followUpBody.getReader() };
          },
        },
      );

      const output = await drain(client);
      expect(output).toContain("response.failed");
      expect(output).not.toContain(secret);
      expect(output).not.toContain(nestedQuery);
      expect(JSON.stringify(completions)).not.toContain(secret);
      expect(JSON.stringify(completions)).not.toContain(nestedQuery);
      expect(completions.at(-1)?.successful).toBe(false);
      expect(recalls).toBe(streamKind === "principal" ? 0 : 1);
      expect(followUps).toBe(streamKind === "principal" ? 0 : 1);
    },
  );

  test.each(["principal", "continuation"] as const)(
    "projects valid reasoning events through exact public schemas on the %s stream",
    async (streamKind) => {
      const responseId = `resp_projected_reasoning_${streamKind}`;
      const reasoningId = `rs_projected_reasoning_${streamKind}`;
      const summary = `projected summary ${streamKind}`;
      const reasoningText = `projected reasoning ${streamKind}`;
      const sentinel = `private provider envelope ${streamKind}`;
      const hostileEnvelope = {
        provider_metadata: { secret: sentinel },
        private_provider_value: sentinel,
      };
      const reasoningStream = [
        created(responseId, "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            summary: [],
            content: [],
          },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
          ...hostileEnvelope,
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          delta: summary,
          ...hostileEnvelope,
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          text: summary,
          ...hostileEnvelope,
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: reasoningId,
          summary_index: 0,
          part: { type: "summary_text", text: summary },
          ...hostileEnvelope,
        }),
        sseEvent("response.reasoning_text.delta", {
          output_index: 0,
          item_id: reasoningId,
          content_index: 0,
          delta: reasoningText,
          ...hostileEnvelope,
        }),
        sseEvent("response.reasoning_text.done", {
          output_index: 0,
          item_id: reasoningId,
          content_index: 0,
          text: reasoningText,
          ...hostileEnvelope,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary: [{ type: "summary_text", text: summary }],
            content: [{ type: "reasoning_text", text: reasoningText }],
          },
        }),
        completed(responseId),
      ];
      const followUp = streamFrom(reasoningStream);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      let completedResponse: GatewayResponse | undefined;
      let successful: boolean | undefined;
      const callbacks = { recalls: 0, followUps: 0 };
      const client = streamResponsesRecallAware(
        streamKind === "principal"
          ? streamFrom(reasoningStream)
          : streamFrom([
              created("resp_projected_reasoning_principal", "gpt-5.6-terra"),
              recallCall(0, { query: "project reasoning continuation" }),
              completed("resp_projected_reasoning_principal"),
            ]),
        {
          validation: "codex",
          onComplete: (response, didSucceed) => {
            completedResponse = response;
            successful = didSucceed;
          },
          onRecall: async () => {
            callbacks.recalls++;
            return { anchorText: "anchor", resultText: "memory" };
          },
          runFollowUp: async () => {
            callbacks.followUps++;
            return { reader: followUp.body!.getReader() };
          },
        },
      );

      const output = await drain(client);
      const reasoningEvents = new Set([
        "response.reasoning_summary_part.added",
        "response.reasoning_summary_part.done",
        "response.reasoning_summary_text.delta",
        "response.reasoning_summary_text.done",
        "response.reasoning_text.delta",
        "response.reasoning_text.done",
      ]);
      const expectedKeys = new Map<string, string[]>([
        [
          "response.reasoning_summary_part.added",
          ["type", "output_index", "item_id", "summary_index", "part"],
        ],
        [
          "response.reasoning_summary_part.done",
          ["type", "output_index", "item_id", "summary_index", "part"],
        ],
        [
          "response.reasoning_summary_text.delta",
          ["type", "output_index", "item_id", "summary_index", "delta"],
        ],
        [
          "response.reasoning_summary_text.done",
          ["type", "output_index", "item_id", "summary_index", "text"],
        ],
        [
          "response.reasoning_text.delta",
          ["type", "output_index", "item_id", "content_index", "delta"],
        ],
        [
          "response.reasoning_text.done",
          ["type", "output_index", "item_id", "content_index", "text"],
        ],
      ]);
      const projectedFrames = output
        .split("\n\n")
        .map((frame) => frame.split("\n"))
        .flatMap((lines) => {
          const eventLine = lines.find((line) => line.startsWith("event: "));
          const dataLine = lines.find((line) => line.startsWith("data: "));
          const event = eventLine?.slice("event: ".length);
          return event && dataLine && reasoningEvents.has(event)
            ? [
                {
                  event,
                  data: JSON.parse(dataLine.slice("data: ".length)) as Record<
                    string,
                    unknown
                  >,
                },
              ]
            : [];
        });

      expect(projectedFrames.map(({ event }) => event).sort()).toEqual(
        [...reasoningEvents].sort(),
      );
      for (const { event, data } of projectedFrames) {
        expect(Object.keys(data).sort()).toEqual(
          [...(expectedKeys.get(event) ?? []), "sequence_number"].sort(),
        );
        expect(data.output_index).toBe(streamKind === "principal" ? 0 : 1);
      }
      expect(output).toContain(summary);
      expect(output).toContain(reasoningText);
      expect(output).not.toContain(sentinel);
      expect(JSON.stringify(completedResponse)).not.toContain(sentinel);
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({
          id: reasoningId,
          summary: [{ type: "summary_text", text: summary }],
          content: [{ type: "reasoning_text", text: reasoningText }],
        }),
      );
      expect(successful).toBe(true);
      expect(callbacks).toEqual(
        streamKind === "principal"
          ? { recalls: 0, followUps: 0 }
          : { recalls: 1, followUps: 1 },
      );
    },
  );

  test.each(["principal", "continuation"] as const)(
    "preserves a completed %s reasoning summary when the terminal omits the whole item",
    async (streamKind) => {
      const summary = "whole-item omitted summary";
      const reasoningId = `rs_whole_item_omitted_${streamKind}`;
      const responseId = `resp_whole_item_omitted_${streamKind}`;
      const reasoningStream = [
        created(responseId, "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: reasoningId, summary: [] },
        }),
        ...reasoningSummaryEvents(0, reasoningId, [summary]),
        completed(responseId),
      ];
      const followUp = streamFrom(reasoningStream);
      if (!followUp.body) throw new Error("follow-up stream has no body");
      const followUpBody = followUp.body;
      let completedResponse: GatewayResponse | undefined;
      let successful: boolean | undefined;
      let recalls = 0;
      let followUps = 0;
      const client = streamResponsesRecallAware(
        streamKind === "principal"
          ? streamFrom(reasoningStream)
          : streamFrom([
              created("resp_whole_item_principal", "gpt-5.6-terra"),
              recallCall(0, { query: "whole item omitted summary" }),
              completed("resp_whole_item_principal"),
            ]),
        {
          validation: "codex",
          onComplete: (response, didSucceed) => {
            completedResponse = response;
            successful = didSucceed;
          },
          onRecall: async () => {
            recalls++;
            return { anchorText: "anchor", resultText: "memory" };
          },
          runFollowUp: async () => {
            followUps++;
            return { reader: followUpBody.getReader() };
          },
        },
      );

      const output = await drain(client);
      expect(output).not.toContain("response.failed");
      expect(completedResponse?.rawOutputItems).toContainEqual(
        expect.objectContaining({
          id: reasoningId,
          summary: [{ type: "summary_text", text: summary }],
        }),
      );
      expect(successful).toBe(true);
      expect(recalls).toBe(streamKind === "principal" ? 0 : 1);
      expect(followUps).toBe(streamKind === "principal" ? 0 : 1);
    },
  );

  test.each([
    {
      name: "malformed",
      maxSSEFrames: undefined,
      addedSummary: reasoningSummaryParts(["tracked malformed summary"]),
      summaryEvents: [],
      doneSummary: [{ type: "summary_text", text: 42 }],
      terminalSummary: [{ type: "summary_text", text: 42 }],
    },
    {
      name: "untracked",
      maxSSEFrames: undefined,
      addedSummary: [],
      summaryEvents: [],
      doneSummary: [{ type: "summary_text", text: "untracked" }],
      terminalSummary: [{ type: "summary_text", text: "untracked" }],
    },
    {
      name: "sparse",
      maxSSEFrames: undefined,
      addedSummary: [],
      summaryEvents: reasoningSummaryEvents(0, "rs_invalid_sparse", [
        "tracked before sparse gap",
        "tracked sparse gap",
        "sparse summary sentinel",
      ]),
      doneSummary: [
        { type: "summary_text", text: "tracked before sparse gap" },
        null,
        { type: "summary_text", text: "sparse summary sentinel" },
      ],
      terminalSummary: undefined,
    },
    {
      name: "gapped",
      maxSSEFrames: undefined,
      addedSummary: [],
      summaryEvents: [
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: "rs_invalid_gapped",
          summary_index: 1,
          part: { type: "summary_text", text: "gapped summary sentinel" },
        }),
      ],
      doneSummary: [],
      terminalSummary: [],
      rejectedMarker: "gapped summary sentinel",
    },
    {
      name: "over-limit",
      maxSSEFrames: 16,
      addedSummary: reasoningSummaryParts(
        Array.from({ length: 16 }, (_, index) => `bounded summary ${index}`),
      ),
      summaryEvents: [
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: "rs_invalid_over-limit",
          summary_index: 16,
          part: { type: "summary_text", text: "over-limit summary sentinel" },
        }),
      ],
      doneSummary: [],
      terminalSummary: [],
      acceptedMarker: "bounded summary 15",
      rejectedMarker: "over-limit summary sentinel",
    },
  ])("rejects $name Codex done reasoning summaries", async (testCase) => {
    const responseId = `resp_invalid_${testCase.name}_summary`;
    const reasoningId = `rs_invalid_${testCase.name}`;
    const client = streamResponsesRecallAware(
      streamFrom([
        created(responseId, "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            summary: testCase.addedSummary,
          },
        }),
        ...testCase.summaryEvents,
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningId,
            status: "completed",
            summary: testCase.doneSummary,
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: responseId,
            model: "gpt-5.6-terra",
            status: "completed",
            ...(testCase.terminalSummary === undefined
              ? {}
              : {
                  output: [
                    {
                      type: "reasoning",
                      id: reasoningId,
                      status: "completed",
                      summary: testCase.terminalSummary,
                    },
                  ],
                }),
          },
        }),
      ]),
      {
        validation: "codex",
        ...(testCase.maxSSEFrames === undefined
          ? {}
          : { maxSSEFrames: testCase.maxSSEFrames }),
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("response.failed");
    if (testCase.acceptedMarker) {
      expect(output).toContain(testCase.acceptedMarker);
    }
    if (testCase.rejectedMarker) {
      expect(output).not.toContain(testCase.rejectedMarker);
    }
  });

  test("rejects a non-empty Codex terminal reasoning summary contradiction", async () => {
    const reasoningItem = {
      type: "reasoning",
      id: "rs_terminal_summary_changed",
      status: "completed",
      summary: [],
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_summary_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: reasoningItem.id,
            summary: [],
          },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: reasoningItem.id,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: reasoningItem.id,
          summary_index: 0,
          delta: "streamed summary",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: reasoningItem.id,
          summary_index: 0,
          text: "streamed summary",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: reasoningItem.id,
          summary_index: 0,
          part: { type: "summary_text", text: "streamed summary" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: reasoningItem,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_summary_changed",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                ...reasoningItem,
                summary: [{ type: "summary_text", text: "changed summary" }],
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("uses completed reasoning ciphertext in a recall continuation", async () => {
    let completedResponse: GatewayResponse | undefined;
    let continuationCiphertext: unknown;
    const followUp = streamFrom([
      created("resp_reasoning_ciphertext_followup", "gpt-5.6-terra"),
      textItem(0, "answer", "msg_reasoning_ciphertext_answer"),
      completed("resp_reasoning_ciphertext_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_ciphertext", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_reasoning_ciphertext",
            summary: [],
            encrypted_content: "provisional-ciphertext",
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_reasoning_ciphertext",
            summary: [],
            encrypted_content: "completed-ciphertext",
          },
        }),
        recallCall(1, { query: "reasoning ciphertext" }),
        completed("resp_reasoning_ciphertext"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ acc }) => {
          continuationCiphertext = acc.rawOutputItems?.[0]?.encrypted_content;
          return {
            anchorText: buildAnchor("reasoning ciphertext"),
            resultText: "memory",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
    expect(continuationCiphertext).toBe("completed-ciphertext");
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({
        id: "rs_reasoning_ciphertext",
        encrypted_content: "completed-ciphertext",
      }),
    );
  });

  test("supports done-only sparse Codex items on principal and continuation streams", async () => {
    const seenRecallCiphertexts: unknown[] = [];
    let completedResponse: GatewayResponse | undefined;
    const followUp = streamFrom([
      created("resp_done_only_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        item: {
          type: "reasoning",
          id: "rs_added_only_followup",
          summary: [],
        },
      }),
      sseEvent("response.output_item.done", {
        item: {
          type: "reasoning",
          id: "rs_done_only_followup",
          status: "completed",
          summary: [],
          encrypted_content: "ciphertext-D",
        },
      }),
      sseEvent("response.output_item.done", {
        item: {
          type: "message",
          id: "msg_done_only_followup",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "done-only answer" }],
        },
      }),
      completed("resp_done_only_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_done_only_principal", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "reasoning",
            id: "rs_added_only_principal",
            summary: [],
          },
        }),
        sseEvent("response.output_item.done", {
          item: {
            type: "reasoning",
            id: "rs_done_only_principal",
            status: "completed",
            summary: [],
            encrypted_content: "ciphertext-B",
          },
        }),
        sseEvent("response.output_item.done", {
          item: {
            type: "function_call",
            id: "fc_done_only_recall",
            call_id: "call_done_only_recall",
            name: "lore_recall",
            arguments: JSON.stringify({ query: "done-only recall" }),
            status: "completed",
          },
        }),
        completed("resp_done_only_principal"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ acc }) => {
          seenRecallCiphertexts.push(
            acc.rawOutputItems?.find(
              (item) => item.id === "rs_done_only_principal",
            )?.encrypted_content,
          );
          return {
            anchorText: buildAnchor("done-only recall"),
            resultText: "memory",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain("done-only answer");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(seenRecallCiphertexts).toEqual(["ciphertext-B"]);
    expect(
      completedResponse?.rawOutputItems
        ?.filter(
          (item) =>
            item.id === "rs_added_only_principal" ||
            item.id === "rs_added_only_followup",
        )
        .map((item) => item.id),
    ).toEqual(["rs_added_only_principal", "rs_added_only_followup"]);
    expect(
      completedResponse?.rawOutputItems
        ?.filter(
          (item) =>
            item.type === "reasoning" &&
            typeof item.encrypted_content === "string",
        )
        .map((item) => item.encrypted_content),
    ).toEqual(["ciphertext-B", "ciphertext-D"]);
  });

  test("redacts a done-only failed Codex recall before lifecycle validation", async () => {
    const privateArguments = JSON.stringify({
      query: "private done-only query",
    });
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    let recallCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_done_only_failed_recall", "gpt-5.6-terra"),
        sseEvent("response.output_item.done", {
          item: {
            type: "function_call",
            id: "fc_done_only_failed_recall",
            call_id: "call_done_only_failed_recall",
            name: "lore_recall",
            arguments: privateArguments,
            status: "failed",
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "anchor", resultText: "result" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain("private done-only query");
    expect(output).not.toContain("fc_done_only_failed_recall");
    expect(output).not.toContain("call_done_only_failed_recall");
    expect(completedJSON).not.toContain("private done-only query");
    expect(completedJSON).not.toContain("fc_done_only_failed_recall");
    expect(completedJSON).not.toContain("call_done_only_failed_recall");
    expect(recallCalls).toBe(0);
    expect(successful).toBe(false);
  });

  test("redacts a sparse principal recall when promotion exceeds the hidden budget", async () => {
    const privateArguments = JSON.stringify({
      query: "private direct promotion query",
    });
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    let recallCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_promotion_limit", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_sparse_promotion_limit",
            call_id: "",
            name: "",
            arguments: "",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_sparse_promotion_limit",
          delta: privateArguments,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_sparse_promotion_limit",
            call_id: "call_sparse_promotion_limit",
            name: "lore_recall",
            arguments: privateArguments,
            status: "completed",
          },
        }),
        completed("resp_sparse_promotion_limit"),
      ]),
      {
        validation: "codex",
        maxDeferredBytes: 16 * 1024,
        maxHiddenRecallBytes: 1,
        maxRetainedStateBytes: 64 * 1024,
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "anchor", resultText: "result" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain("private direct promotion query");
    expect(output).not.toContain("fc_sparse_promotion_limit");
    expect(output).not.toContain("call_sparse_promotion_limit");
    expect(completedJSON).not.toContain("private direct promotion query");
    expect(completedJSON).not.toContain("fc_sparse_promotion_limit");
    expect(completedJSON).not.toContain("call_sparse_promotion_limit");
    expect(recallCalls).toBe(0);
    expect(successful).toBe(false);
  });

  test("seeds data-only Codex items on principal and continuation streams", async () => {
    let recallContent = "";
    let completedResponse: GatewayResponse | undefined;
    const followUp = streamFrom([
      created("resp_data_only_followup", "gpt-5.6-terra"),
      sseEvent("response.output_text.delta", {
        item_id: "msg_data_only_followup",
        content_index: 0,
        delta: "continuation answer",
      }),
      sseEvent("response.output_text.done", {
        item_id: "msg_data_only_followup",
        content_index: 0,
        text: "continuation answer",
      }),
      sseEvent("response.function_call_arguments.done", {
        item_id: "fc_data_only_followup",
        arguments: '{"path":"file"}',
      }),
      sseEvent("response.output_item.done", {
        item: {
          type: "function_call",
          id: "fc_data_only_followup",
          call_id: "call_data_only_followup",
          name: "read",
          arguments: '{"path":"file"}',
          status: "completed",
        },
      }),
      sseEvent("response.completed", {
        response: {
          id: "resp_data_only_followup",
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_data_only_followup",
              role: "assistant",
              status: "completed",
            },
            { type: "item_reference", id: "fc_data_only_followup" },
          ],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_data_only_principal", "gpt-5.6-terra"),
        sseEvent("response.output_text.delta", {
          item_id: "msg_data_only_principal",
          content_index: 0,
          delta: "principal preamble",
        }),
        sseEvent("response.output_text.done", {
          item_id: "msg_data_only_principal",
          content_index: 0,
          text: "principal preamble",
        }),
        recallCall(1, { query: "data-only" }),
        completed("resp_data_only_principal"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ acc }) => {
          recallContent = acc.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          return {
            anchorText: buildAnchor("data-only"),
            resultText: "memory",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain("continuation answer");
    expect(output).toContain('"name":"read"');
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(recallContent).toContain("principal preamble");
    expect(completedResponse?.content).toContainEqual({
      type: "tool_use",
      id: "call_data_only_followup",
      name: "read",
      input: { path: "file" },
    });
  });

  test("forwards a principal data-only non-recall tool after its name resolves", async () => {
    let recallCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_data_only_visible", "gpt-5.6-terra"),
        sseEvent("response.function_call_arguments.done", {
          item_id: "fc_data_only_visible",
          arguments: '{"path":"file"}',
        }),
        sseEvent("response.output_item.done", {
          item: {
            type: "function_call",
            id: "fc_data_only_visible",
            call_id: "call_data_only_visible",
            name: "read",
            arguments: '{"path":"file"}',
            status: "completed",
          },
        }),
        completed("resp_data_only_visible"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(recallCalls).toBe(0);
    expect(output).toContain('"name":"read"');
    expect(output).toContain('{\\"path\\":\\"file\\"}');
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("preserves principal finalized text when the Codex terminal item omits content", async () => {
    let completedResponse: GatewayResponse | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_omitted_message_content", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "message",
            id: "msg_omitted_message_content",
            role: "assistant",
          },
        }),
        sseEvent("response.output_text.done", {
          item_id: "msg_omitted_message_content",
          content_index: 0,
          text: "finalized text",
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_omitted_message_content",
            status: "completed",
            output: [
              {
                type: "message",
                id: "msg_omitted_message_content",
                role: "assistant",
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          throw new Error("should not run");
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("finalized text");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(completedResponse?.content).toContainEqual({
      type: "text",
      text: "finalized text",
    });
  });

  test("executes an added-only recall finalized by terminal arguments exactly once", async () => {
    let recallCalls = 0;
    const args = JSON.stringify({ query: "terminal recall" });
    const followUp = streamFrom([
      created("resp_terminal_recall_followup", "gpt-5.6-terra"),
      textItem(0, "terminal recall answer"),
      completed("resp_terminal_recall_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_recall", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "function_call",
            id: "fc_terminal_recall",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_recall",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_terminal_recall",
                call_id: "call_terminal_recall",
                name: "lore_recall",
                arguments: args,
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recallCalls++;
          expect(query).toBe("terminal recall");
          return {
            anchorText: buildAnchor(query),
            resultText: "memory",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(recallCalls).toBe(1);
    expect(output).toContain("terminal recall answer");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain('"name":"lore_recall"');
    expect(output).not.toContain("fc_terminal_recall");
    expect(output).not.toContain("call_terminal_recall");
  });

  test("redacts a sparse terminal-discovered recall before status validation", async () => {
    let recallCalls = 0;
    let completedResponse: GatewayResponse | undefined;
    const privateArguments = JSON.stringify({
      query: "private terminal query",
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_failed_sparse_recall", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_failed_sparse_recall",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_terminal_failed_sparse_recall",
          delta: privateArguments,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_failed_sparse_recall",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_terminal_failed_sparse_recall",
                call_id: "call_terminal_failed_sparse_recall",
                name: "lore_recall",
                arguments: privateArguments,
                status: "failed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain("private terminal query");
    expect(output).not.toContain("fc_terminal_failed_sparse_recall");
    expect(output).not.toContain("call_terminal_failed_sparse_recall");
    expect(completedJSON).not.toContain("private terminal query");
    expect(completedJSON).not.toContain("fc_terminal_failed_sparse_recall");
    expect(completedJSON).not.toContain("call_terminal_failed_sparse_recall");
    expect(recallCalls).toBe(0);
  });

  test("redacts a sparse terminal recall that changes item identity", async () => {
    let recallCalls = 0;
    let completedResponse: GatewayResponse | undefined;
    const privateArguments = JSON.stringify({
      query: "private changed identity query",
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_changed_recall", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_streamed_changed_recall",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_streamed_changed_recall",
          delta: privateArguments,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_changed_recall",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_terminal_changed_recall",
                call_id: "call_terminal_changed_recall",
                name: "lore_recall",
                arguments: privateArguments,
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain("private changed identity query");
    expect(output).not.toContain("fc_streamed_changed_recall");
    expect(output).not.toContain("fc_terminal_changed_recall");
    expect(output).not.toContain("call_terminal_changed_recall");
    expect(completedJSON).not.toContain("private changed identity query");
    expect(completedJSON).not.toContain("fc_streamed_changed_recall");
    expect(completedJSON).not.toContain("fc_terminal_changed_recall");
    expect(completedJSON).not.toContain("call_terminal_changed_recall");
    expect(recallCalls).toBe(0);
  });

  test("redacts a sparse call replaced by a terminal item reference", async () => {
    let recallCalls = 0;
    let completedResponse: GatewayResponse | undefined;
    const privateArguments = JSON.stringify({
      query: "private referenced query",
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_sparse_reference", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_sparse_reference",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_terminal_sparse_reference",
          delta: privateArguments,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_sparse_reference",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "item_reference",
                id: "fc_terminal_sparse_reference",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain("private referenced query");
    expect(output).not.toContain("fc_terminal_sparse_reference");
    expect(completedJSON).not.toContain("private referenced query");
    expect(completedJSON).not.toContain("fc_terminal_sparse_reference");
    expect(recallCalls).toBe(0);
  });

  test("redacts a sparse call whose terminal item changes type", async () => {
    let recallCalls = 0;
    let completedResponse: GatewayResponse | undefined;
    const privateArguments = JSON.stringify({
      query: "private changed type query",
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_sparse_changed_type", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_sparse_changed_type",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_terminal_sparse_changed_type",
          delta: privateArguments,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_sparse_changed_type",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "message",
                id: "fc_terminal_sparse_changed_type",
                role: "assistant",
                status: "completed",
                content: [],
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain("private changed type query");
    expect(output).not.toContain("fc_terminal_sparse_changed_type");
    expect(completedJSON).not.toContain("private changed type query");
    expect(completedJSON).not.toContain("fc_terminal_sparse_changed_type");
    expect(recallCalls).toBe(0);
  });

  test("redacts a sparse call omitted from the terminal output", async () => {
    let recallCalls = 0;
    let completedResponse: GatewayResponse | undefined;
    const privateArguments = JSON.stringify({
      query: "private omitted query",
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_sparse_omitted", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_terminal_sparse_omitted",
            call_id: "",
            name: "",
            arguments: "",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_terminal_sparse_omitted",
          delta: privateArguments,
        }),
        completed("resp_terminal_sparse_omitted"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output).toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain("private omitted query");
    expect(output).not.toContain("fc_terminal_sparse_omitted");
    expect(completedJSON).not.toContain("private omitted query");
    expect(completedJSON).not.toContain("fc_terminal_sparse_omitted");
    expect(recallCalls).toBe(0);
  });

  test("rejects terminal recall arguments that contradict an established final value", async () => {
    let recallCalls = 0;
    const established = JSON.stringify({ query: "established" });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_recall_mismatch", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "function_call",
            id: "fc_terminal_recall_mismatch",
            call_id: "",
            name: "lore_recall",
            arguments: "",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          item_id: "fc_terminal_recall_mismatch",
          arguments: established,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_recall_mismatch",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_terminal_recall_mismatch",
                call_id: "call_terminal_recall_mismatch",
                name: "lore_recall",
                arguments: JSON.stringify({ query: "changed" }),
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          recallCalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recallCalls).toBe(0);
  });

  test("uses continuation terminal ciphertext D for the next recall without mutating principal B", async () => {
    const recallCiphertexts: unknown[] = [];
    let completedResponse: GatewayResponse | undefined;
    const finalFollowUp = streamFrom([
      created("resp_ciphertext_chain_final", "gpt-5.6-terra"),
      sseEvent("response.output_item.done", {
        item: {
          type: "message",
          id: "msg_ciphertext_chain_final",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "final answer" }],
        },
      }),
      completed("resp_ciphertext_chain_final"),
    ]);
    const chainedFollowUp = streamFrom([
      created("resp_ciphertext_chain_middle", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        item: {
          type: "reasoning",
          id: "rs_ciphertext_chain_middle",
          status: "in_progress",
          summary: [],
          encrypted_content: "ciphertext-C",
        },
      }),
      sseEvent("response.output_item.added", {
        item: {
          type: "function_call",
          id: "fc_ciphertext_chain_recall",
          call_id: "",
          name: "",
          arguments: "",
          status: "in_progress",
        },
      }),
      sseEvent("response.completed", {
        response: {
          id: "resp_ciphertext_chain_middle",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [
            {
              type: "reasoning",
              id: "rs_ciphertext_chain_middle",
              status: "completed",
              summary: [],
              encrypted_content: "ciphertext-D",
            },
            {
              type: "function_call",
              id: "fc_ciphertext_chain_recall",
              call_id: "call_ciphertext_chain_recall",
              name: "lore_recall",
              arguments: JSON.stringify({ query: "second recall" }),
              status: "completed",
            },
          ],
        },
      }),
    ]);
    let followUpCount = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_ciphertext_chain_principal", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "reasoning",
            id: "rs_ciphertext_chain_principal",
            summary: [],
            encrypted_content: "ciphertext-A",
          },
        }),
        sseEvent("response.output_item.done", {
          item: {
            type: "reasoning",
            id: "rs_ciphertext_chain_principal",
            summary: [],
            encrypted_content: "ciphertext-B",
          },
        }),
        sseEvent("response.output_item.done", {
          item: {
            type: "function_call",
            id: "fc_ciphertext_chain_principal",
            call_id: "call_ciphertext_chain_principal",
            name: "lore_recall",
            arguments: JSON.stringify({ query: "first recall" }),
            status: "completed",
          },
        }),
        completed("resp_ciphertext_chain_principal"),
      ]),
      {
        validation: "codex",
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ acc }) => {
          recallCiphertexts.push(
            acc.rawOutputItems?.find((item) => item.type === "reasoning")
              ?.encrypted_content,
          );
          return {
            anchorText: buildAnchor(`ciphertext-${recallCiphertexts.length}`),
            resultText: "memory",
          };
        },
        runFollowUp: async () => ({
          reader: (followUpCount++ === 0
            ? chainedFollowUp
            : finalFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const output = await drain(client);
    expect(output).toContain("final answer");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(recallCiphertexts).toEqual(["ciphertext-B", "ciphertext-D"]);
    expect(
      completedResponse?.rawOutputItems
        ?.filter((item) => item.type === "reasoning")
        .map((item) => item.encrypted_content),
    ).toEqual(["ciphertext-B", "ciphertext-D"]);
  });

  test("retries the current follow-up in a chained recall", async () => {
    const droppedSecondFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_chained_retry_dropped", "gpt-5.6-terra"),
            ),
          );
          controller.error(new Error("socket reset"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const firstFollowUp = streamFrom([
      created("resp_chained_retry_first", "gpt-5.6-terra"),
      textItem(0, "first continuation preamble"),
      recallCall(1, { query: "second recall" }, "fc_second", "call_second"),
      completed("resp_chained_retry_first"),
    ]);
    const recoveredSecondFollowUp = streamFrom([
      created("resp_chained_retry_recovered", "gpt-5.6-terra"),
      textItem(0, "chained recovered answer", "msg_chained_retry_recovered"),
      completed("resp_chained_retry_recovered"),
    ]);
    const inputs: string[] = [];
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_chained_retry_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "first recall" }, "fc_first", "call_first"),
        completed("resp_chained_retry_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: `${query} result`,
        }),
        runFollowUp: async (input) => {
          inputs.push(input.resultText);
          const followUp = [
            firstFollowUp,
            droppedSecondFollowUp,
            recoveredSecondFollowUp,
          ][followUps++];
          if (!followUp) throw new Error("unexpected extra follow-up");
          return { reader: followUp.body!.getReader() };
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("first continuation preamble");
    expect(out).toContain("chained recovered answer");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(inputs).toEqual([
      "first recall result",
      "second recall result",
      "second recall result",
    ]);
  });

  test("rejects terminal omission of added-only provisional reasoning in Codex recall-aware mode", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_provisional_omitted", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "reasoning",
            id: "rs_provisional_omitted",
            summary: [],
            encrypted_content: "provisional-ciphertext",
          },
        }),
        completed("resp_provisional_omitted"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts an incomplete added-only Codex message lifecycle", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_added_only_message", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          item: {
            type: "message",
            id: "msg_added_only_message",
            role: "assistant",
          },
        }),
        completed("resp_added_only_message"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test("public mode still rejects an incomplete added-only message lifecycle", async () => {
    const item = {
      type: "message",
      id: "msg_public_added_only",
      role: "assistant",
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_public_added_only", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_public_added_only",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [{ ...item, status: "completed", content: [] }],
          },
        }),
      ]),
      {
        validation: "public",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test.each([
    ["A", { encrypted_content: "ciphertext-A" }],
    ["C", { encrypted_content: "ciphertext-C" }],
    ["omitted", {}],
  ])(
    "rejects repeated terminal reasoning ciphertext %s after done B",
    async (_case, terminalEnvelope) => {
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_repeated_ciphertext", "gpt-5.6-terra"),
          sseEvent("response.output_item.added", {
            item: {
              type: "reasoning",
              id: "rs_repeated_ciphertext",
              summary: [],
              encrypted_content: "ciphertext-A",
            },
          }),
          sseEvent("response.output_item.done", {
            item: {
              type: "reasoning",
              id: "rs_repeated_ciphertext",
              summary: [],
              encrypted_content: "ciphertext-B",
            },
          }),
          sseEvent("response.completed", {
            response: {
              id: "resp_repeated_ciphertext",
              model: "gpt-5.6-terra",
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  id: "rs_repeated_ciphertext",
                  summary: [],
                  ...terminalEnvelope,
                },
              ],
            },
          }),
        ]),
        {
          validation: "codex",
          onComplete: () => {},
          onRecall: async () => ({ anchorText: "", resultText: "" }),
          runFollowUp: async () => {
            throw new Error("should not run");
          },
        },
      );

      expect(await drain(client)).toContain("response.failed");
    },
  );

  test("rejects malformed terminal reasoning ciphertext before recall execution", async () => {
    let recalls = 0;
    let followUps = 0;
    const reasoning = {
      type: "reasoning",
      id: "rs_malformed_terminal_ciphertext",
      summary: [],
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_malformed_terminal_ciphertext", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: reasoning,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: reasoning,
        }),
        recallCall(1, { query: "must not execute" }),
        sseEvent("response.completed", {
          response: {
            id: "resp_malformed_terminal_ciphertext",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [{ ...reasoning, encrypted_content: 42 }],
          },
        }),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => {
          recalls++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          followUps++;
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(0);
    expect(followUps).toBe(0);
  });

  test("rejects unfinished reasoning omitted from output_item.done", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_summary_unfinished", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_summary_unfinished", summary: [] },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_summary_unfinished",
          summary_index: 0,
          delta: "partial",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_summary_unfinished", summary: [] },
        }),
        completed("resp_summary_unfinished"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects unfinished reasoning when output_item.done omits summary", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_summary_field_omitted", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_summary_field_omitted",
            summary: [],
          },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_summary_field_omitted",
          summary_index: 0,
          delta: "partial",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_summary_field_omitted" },
        }),
        completed("resp_summary_field_omitted"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects output text deltas that differ from the final text", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_text_delta_mismatch", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_text_delta_mismatch",
            role: "assistant",
          },
        }),
        sseEvent("response.output_text.delta", {
          output_index: 0,
          item_id: "msg_text_delta_mismatch",
          content_index: 0,
          delta: "different",
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_text_delta_mismatch",
          content_index: 0,
          text: "final",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_text_delta_mismatch",
            role: "assistant",
            content: [{ type: "output_text", text: "final" }],
          },
        }),
        completed("resp_text_delta_mismatch"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects function argument deltas that differ from the final arguments", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_argument_delta_mismatch", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_delta_mismatch",
            call_id: "call_argument_delta_mismatch",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_argument_delta_mismatch",
          delta: '{"path":"different"}',
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_argument_delta_mismatch",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_delta_mismatch",
            call_id: "call_argument_delta_mismatch",
            name: "read",
            arguments: "{}",
          },
        }),
        completed("resp_argument_delta_mismatch"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts function argument deltas extending an initial snapshot", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_argument_initial", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_initial",
            call_id: "call_argument_initial",
            name: "read",
            arguments: '{"path":"',
          },
        }),
        sseEvent("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: "fc_argument_initial",
          delta: 'file"}',
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_argument_initial",
          arguments: '{"path":"file"}',
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_initial",
            call_id: "call_argument_initial",
            name: "read",
            arguments: '{"path":"file"}',
          },
        }),
        completed("resp_argument_initial"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test("rejects output_item.done changing initial function arguments", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_argument_initial_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_initial_changed",
            call_id: "call_argument_initial_changed",
            name: "read",
            arguments: '{"path":"secret"}',
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_argument_initial_changed",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_argument_initial_changed",
            call_id: "call_argument_initial_changed",
            name: "read",
            arguments: "{}",
          },
        }),
        completed("resp_argument_initial_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects output_item.done changing initial message content", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_message_initial_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_initial_changed",
            role: "assistant",
            content: [{ type: "output_text", text: "secret" }],
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_initial_changed",
            role: "assistant",
            content: [{ type: "output_text", text: "safe" }],
          },
        }),
        completed("resp_message_initial_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects content_part.done changing initial part content", async () => {
    const protocol: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_part_initial_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_part_initial_changed",
            role: "assistant",
          },
        }),
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "msg_part_initial_changed",
          content_index: 0,
          part: { type: "output_text", text: "secret" },
        }),
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "msg_part_initial_changed",
          content_index: 0,
          part: { type: "output_text", text: "safe" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_part_initial_changed",
            role: "assistant",
            content: [{ type: "output_text", text: "safe" }],
          },
        }),
        completed("resp_part_initial_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
    expect(protocol).toContainEqual(
      expect.objectContaining({ event: "content_part" }),
    );
  });

  test("rejects finalized reasoning that contradicts summary deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_changed", summary: [] },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: "rs_changed",
          summary_index: 0,
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_changed",
          summary_index: 0,
          delta: "secret",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: "rs_changed",
          summary_index: 0,
          text: "secret",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: "rs_changed",
          summary_index: 0,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_changed",
            summary: [{ type: "summary_text", text: "safe" }],
          },
        }),
        completed("resp_reasoning_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects reuse of an item_reference output index", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_reuse", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "item_reference", id: "msg_server_only" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: { type: "item_reference", id: "msg_server_only" },
        }),
        recallCall(0, { query: "hidden" }),
        completed("resp_reference_reuse"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
    expect(recalled).toBe(0);
  });

  test("accepts the last valid principal item_reference index privately", async () => {
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    const callbacks = { recalls: 0, followUps: 0 };
    const referenceId = "private_principal_reference_15";
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_principal_reference_15", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 15,
          item: { type: "item_reference", id: referenceId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 15,
          item: { type: "item_reference", id: referenceId },
        }),
        completed("resp_principal_reference_15"),
      ]),
      {
        maxSSEFrames: 16,
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          throw new Error("should not run");
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("response.completed");
    expect(output).not.toContain("response.failed");
    expect(output).not.toContain(referenceId);
    expect(JSON.stringify(completedResponse)).not.toContain(referenceId);
    expect(completedResponse?.rawOutputItems).toEqual([]);
    expect(successful).toBe(true);
    expect(callbacks).toEqual({ recalls: 0, followUps: 0 });
  });

  test("rejects the first invalid principal item_reference index before recall side effects", async () => {
    const referenceId = "private_principal_reference_16";
    const nestedQuery = "private principal reference boundary recall";
    const callbacks = { recalls: 0, followUps: 0 };
    const completions: Array<{
      response: GatewayResponse;
      successful: boolean;
    }> = [];
    const fallback = streamFrom([
      created("resp_principal_reference_fallback", "gpt-5.6-terra"),
      textItem(0, "must not continue", "msg_principal_reference_fallback"),
      completed("resp_principal_reference_fallback"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_principal_reference_16", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 16,
          item: { type: "item_reference", id: referenceId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 16,
          item: { type: "item_reference", id: referenceId },
        }),
        recallCall(0, { query: nestedQuery }),
        completed("resp_principal_reference_16"),
      ]),
      {
        maxSSEFrames: 16,
        onComplete: (response, successful) => {
          completions.push({ response, successful });
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          if (!fallback.body) throw new Error("fallback stream has no body");
          return { reader: fallback.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_GATEWAY_ERROR);
    expect(output).not.toContain(referenceId);
    expect(output).not.toContain(nestedQuery);
    expect(JSON.stringify(completions)).not.toContain(referenceId);
    expect(JSON.stringify(completions)).not.toContain(nestedQuery);
    expect(completions.at(-1)?.successful).toBe(false);
    expect(callbacks).toEqual({ recalls: 0, followUps: 0 });
  });

  test("accepts the last valid shifted continuation item_reference index privately", async () => {
    const referenceId = "private_continuation_reference_15";
    const callbacks = { recalls: 0, followUps: 0 };
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    const followUp = streamFrom([
      created("resp_continuation_reference_15", "gpt-5.6-terra"),
      textItem(0, "visible continuation", "msg_continuation_reference"),
      sseEvent("response.output_item.added", {
        output_index: 14,
        item: { type: "item_reference", id: referenceId },
      }),
      sseEvent("response.output_item.done", {
        output_index: 14,
        item: { type: "item_reference", id: referenceId },
      }),
      completed("resp_continuation_reference_15"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_continuation_reference_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "continuation reference boundary" }),
        completed("resp_continuation_reference_principal"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          if (!followUp.body) throw new Error("follow-up stream has no body");
          return { reader: followUp.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("visible continuation");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(referenceId);
    expect(JSON.stringify(completedResponse)).not.toContain(referenceId);
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({ id: "msg_continuation_reference" }),
    );
    expect(successful).toBe(true);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
  });

  test("accepts an omitted continuation item_reference normalized below the shifted ceiling", async () => {
    const referenceId = "private_normalized_reference_15";
    const callbacks = { recalls: 0, followUps: 0 };
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    const followUp = streamFrom([
      created("resp_normalized_reference_15", "gpt-5.6-terra"),
      textItem(0, "normalized boundary output", "msg_normalized_reference"),
      sseEvent("response.output_item.added", {
        item: { type: "item_reference", id: referenceId },
      }),
      sseEvent("response.output_item.done", {
        item: { type: "item_reference", id: referenceId },
      }),
      completed("resp_normalized_reference_15"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_normalized_reference_principal", "gpt-5.6-terra"),
        recallCall(13, { query: "normalized reference below boundary" }),
        completed("resp_normalized_reference_principal"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          if (!followUp.body) throw new Error("follow-up stream has no body");
          return { reader: followUp.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output).toContain("normalized boundary output");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(referenceId);
    expect(JSON.stringify(completedResponse)).not.toContain(referenceId);
    expect(completedResponse?.rawOutputItems).toContainEqual(
      expect.objectContaining({ id: "msg_normalized_reference" }),
    );
    expect(successful).toBe(true);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
  });

  test("rejects the first invalid shifted continuation item_reference index before nested recall", async () => {
    const referenceId = "private_continuation_reference_16";
    const nestedQuery = "private shifted reference nested recall";
    const callbacks = { recalls: 0, followUps: 0 };
    const completions: Array<{
      response: GatewayResponse;
      successful: boolean;
    }> = [];
    const followUp = streamFrom([
      created("resp_continuation_reference_16", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 15,
        item: { type: "item_reference", id: referenceId },
      }),
      sseEvent("response.output_item.done", {
        output_index: 15,
        item: { type: "item_reference", id: referenceId },
      }),
      recallCall(
        0,
        { query: nestedQuery },
        "fc_shifted_reference_nested",
        "call_shifted_reference_nested",
      ),
      completed("resp_continuation_reference_16"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_continuation_reference_16_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "start continuation reference boundary" }),
        completed("resp_continuation_reference_16_principal"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        maxRecallExecutions: 3,
        onComplete: (response, successful) => {
          completions.push({ response, successful });
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          if (!followUp.body) throw new Error("follow-up stream has no body");
          return { reader: followUp.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(referenceId);
    expect(output).not.toContain(nestedQuery);
    expect(JSON.stringify(completions)).not.toContain(referenceId);
    expect(JSON.stringify(completions)).not.toContain(nestedQuery);
    expect(completions.at(-1)?.successful).toBe(false);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
  });

  test("rejects a continuation item_reference at the local sparse ceiling inside reference handling", async () => {
    const referenceId = "private_continuation_reference_32";
    const nestedQuery = "private local ceiling nested recall";
    const callbacks = { recalls: 0, followUps: 0 };
    const followUps = [
      streamFrom([
        created("resp_continuation_reference_32", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 32,
          item: { type: "item_reference", id: referenceId },
        }),
        sseEvent("response.output_item.done", {
          output_index: 32,
          item: { type: "item_reference", id: referenceId },
        }),
        recallCall(
          0,
          { query: nestedQuery },
          "fc_local_reference_nested",
          "call_local_reference_nested",
        ),
        completed("resp_continuation_reference_32"),
      ]),
      streamFrom([
        created("resp_continuation_reference_32_fallback", "gpt-5.6-terra"),
        textItem(0, "must not continue", "msg_reference_32_fallback"),
        completed("resp_continuation_reference_32_fallback"),
      ]),
    ];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_continuation_reference_32_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "start local reference ceiling" }),
        completed("resp_continuation_reference_32_principal"),
      ]),
      {
        maxSSEFrames: 32,
        maxRecallExecutions: 3,
        onComplete: () => {},
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          const followUp = followUps[callbacks.followUps++];
          if (!followUp?.body) throw new Error("follow-up stream has no body");
          return { reader: followUp.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain(referenceId);
    expect(output).not.toContain(nestedQuery);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
  });

  test("rejects an omitted continuation item_reference normalized to the first invalid shifted index", async () => {
    const invalidReferenceId = "private_normalized_reference_16";
    const callbacks = { recalls: 0, followUps: 0 };
    const completions: Array<{
      response: GatewayResponse;
      successful: boolean;
    }> = [];
    const followUp = streamFrom([
      created("resp_normalized_reference_boundary", "gpt-5.6-terra"),
      textItem(0, "last valid shifted output", "msg_normalized_boundary"),
      sseEvent("response.output_item.added", {
        item: { type: "item_reference", id: invalidReferenceId },
      }),
      sseEvent("response.output_item.done", {
        item: { type: "item_reference", id: invalidReferenceId },
      }),
      completed("resp_normalized_reference_boundary"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_normalized_reference_principal", "gpt-5.6-terra"),
        recallCall(14, { query: "start normalized reference boundary" }),
        completed("resp_normalized_reference_principal"),
      ]),
      {
        validation: "codex",
        maxSSEFrames: 16,
        maxRecallExecutions: 3,
        onComplete: (response, successful) => {
          completions.push({ response, successful });
        },
        onRecall: async () => {
          callbacks.recalls++;
          return { anchorText: "anchor", resultText: "memory" };
        },
        runFollowUp: async () => {
          callbacks.followUps++;
          if (!followUp.body) throw new Error("follow-up stream has no body");
          return { reader: followUp.body.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain("last valid shifted output");
    expect(output).not.toContain(invalidReferenceId);
    expect(JSON.stringify(completions)).not.toContain(
      "last valid shifted output",
    );
    expect(JSON.stringify(completions)).not.toContain(invalidReferenceId);
    expect(completions.at(-1)?.successful).toBe(false);
    expect(callbacks).toEqual({ recalls: 1, followUps: 1 });
  });

  test("accepts unchanged non-empty initial message content", async () => {
    const item = {
      type: "message",
      id: "msg_initial_unchanged",
      role: "assistant",
      content: [{ type: "output_text", text: "already complete" }],
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_message_initial_unchanged", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", { output_index: 0, item }),
        sseEvent("response.output_item.done", { output_index: 0, item }),
        completed("resp_message_initial_unchanged"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test("rejects output_item.done changing a message role", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_message_role_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_role_changed",
            role: "assistant",
            content: [],
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_role_changed",
            role: "user",
            content: [],
          },
        }),
        completed("resp_message_role_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts content-part prefixes extended by deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_part_prefix", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_part_prefix", role: "assistant" },
        }),
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "msg_part_prefix",
          content_index: 0,
          part: { type: "output_text", text: "pre" },
        }),
        sseEvent("response.output_text.delta", {
          output_index: 0,
          item_id: "msg_part_prefix",
          content_index: 0,
          delta: "fix",
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_part_prefix",
          content_index: 0,
          text: "prefix",
        }),
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "msg_part_prefix",
          content_index: 0,
          part: { type: "output_text", text: "prefix" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_part_prefix",
            role: "assistant",
            content: [{ type: "output_text", text: "prefix" }],
          },
        }),
        completed("resp_part_prefix"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test.each([
    {
      name: "part completion changing initial content",
      events:
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "msg_part_order",
          content_index: 0,
          part: { type: "output_text", text: "secret" },
        }) +
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "msg_part_order",
          content_index: 0,
          part: { type: "output_text", text: "safe" },
        }),
    },
    {
      name: "part added after text completion",
      events:
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_part_order",
          content_index: 0,
          text: "safe",
        }) +
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "msg_part_order",
          content_index: 0,
          part: { type: "output_text", text: "evil" },
        }) +
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "msg_part_order",
          content_index: 0,
          part: { type: "output_text", text: "safe" },
        }),
    },
  ])("rejects $name", async ({ events }) => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_part_order", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_part_order", role: "assistant" },
        }),
        events,
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_part_order",
            role: "assistant",
            content: [{ type: "output_text", text: "safe" }],
          },
        }),
        completed("resp_part_order"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("accepts reasoning summary prefixes extended by deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_summary_prefix", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_summary_prefix",
            summary: [{ type: "summary_text", text: "pre" }],
          },
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: "rs_summary_prefix",
          summary_index: 0,
          part: { type: "summary_text", text: "pre" },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_summary_prefix",
          summary_index: 0,
          delta: "fix",
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: "rs_summary_prefix",
          summary_index: 0,
          text: "prefix",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: "rs_summary_prefix",
          summary_index: 0,
          part: { type: "summary_text", text: "prefix" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_summary_prefix",
            summary: [{ type: "summary_text", text: "prefix" }],
          },
        }),
        completed("resp_summary_prefix"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test("accepts indexed reasoning-text content lifecycles", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_text", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_text", content: [] },
        }),
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "rs_text",
          content_index: 0,
          part: { type: "reasoning_text", text: "pre" },
        }),
        sseEvent("response.reasoning_text.delta", {
          output_index: 0,
          item_id: "rs_text",
          content_index: 0,
          delta: "fix",
        }),
        sseEvent("response.reasoning_text.done", {
          output_index: 0,
          item_id: "rs_text",
          content_index: 0,
          text: "prefix",
        }),
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "rs_text",
          content_index: 0,
          part: { type: "reasoning_text", text: "prefix" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_text",
            content: [{ type: "reasoning_text", text: "prefix" }],
          },
        }),
        completed("resp_reasoning_text"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).not.toContain("response.failed");
  });

  test("rejects reasoning deltas after text completion", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_late_delta", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_late_delta", summary: [] },
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: "rs_late_delta",
          summary_index: 0,
          text: "safe",
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_late_delta",
          summary_index: 0,
          delta: "evil",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_late_delta",
            summary: [{ type: "summary_text", text: "safe" }],
          },
        }),
        completed("resp_reasoning_late_delta"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects output_item.done changing reasoning text", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_text_changed", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_text_changed", content: [] },
        }),
        sseEvent("response.reasoning_text.done", {
          output_index: 0,
          item_id: "rs_text_changed",
          content_index: 0,
          text: "secret",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_text_changed",
            content: [{ type: "reasoning_text", text: "safe" }],
          },
        }),
        completed("resp_reasoning_text_changed"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects reuse of an item_reference index in a continuation", async () => {
    const followUp = streamFrom([
      created("resp_reference_reuse_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "item_reference", id: "msg_server_followup" },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: { type: "item_reference", id: "msg_server_followup" },
      }),
      recallCall(0, { query: "hidden followup" }),
      completed("resp_reference_reuse_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_reuse_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "start" }),
        completed("resp_reference_reuse_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
  });

  test("rejects content-part declarations after value deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_late_part", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_late_part", role: "assistant" },
        }),
        sseEvent("response.output_text.delta", {
          output_index: 0,
          item_id: "msg_late_part",
          content_index: 0,
          delta: "text",
        }),
        sseEvent("response.content_part.added", {
          output_index: 0,
          item_id: "msg_late_part",
          content_index: 0,
          part: { type: "output_text", text: "text" },
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_late_part",
          content_index: 0,
          text: "text",
        }),
        sseEvent("response.content_part.done", {
          output_index: 0,
          item_id: "msg_late_part",
          content_index: 0,
          part: { type: "output_text", text: "text" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_late_part",
            role: "assistant",
            content: [{ type: "output_text", text: "text" }],
          },
        }),
        completed("resp_late_part"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("uses the finalized content position for interleaved recall items", async () => {
    let observedPosition = -1;
    const followUp = streamFrom([
      created("resp_interleaved_followup", "gpt-5.6-terra"),
      textItem(0, "answer", "msg_interleaved_answer"),
      completed("resp_interleaved_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_interleaved", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_interleaved", role: "assistant" },
        }),
        recallCall(1, { query: "position" }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_interleaved",
          content_index: 0,
          text: "earlier",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_interleaved",
            role: "assistant",
            content: [{ type: "output_text", text: "earlier" }],
          },
        }),
        completed("resp_interleaved"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ contentPosition }) => {
          observedPosition = contentPosition;
          return { anchorText: "recalled", resultText: "result" };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).not.toContain(PUBLIC_RECALL_ERROR);
    expect(observedPosition).toBe(1);
  });

  test("rejects non-completed recall output items without executing them", async () => {
    let recalled = 0;
    const args = JSON.stringify({ query: "must not execute" });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_failed_recall_item", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_failed_recall",
            call_id: "call_failed_recall",
            name: "lore_recall",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_failed_recall",
          arguments: args,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_failed_recall",
            call_id: "call_failed_recall",
            name: "lore_recall",
            arguments: args,
            status: "failed",
          },
        }),
        completed("resp_failed_recall_item"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects terminal-only failed recall status without executing it", async () => {
    let recalled = 0;
    const args = JSON.stringify({ query: "terminal failure" });
    const streamedItem = {
      type: "function_call",
      id: "fc_terminal_failed_recall",
      call_id: "call_terminal_failed_recall",
      name: "lore_recall",
      arguments: args,
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_failed_recall", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: streamedItem,
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_terminal_failed_recall",
          arguments: args,
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: streamedItem,
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_terminal_failed_recall",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [{ ...streamedItem, status: "failed" }],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects nonterminal response.done status without executing recall", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_nonterminal_done", "gpt-5.6-terra"),
        recallCall(0, { query: "not terminal" }),
        doneWithStatus("resp_nonterminal_done", "in_progress"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test.each(["response.created", "response.in_progress"])(
    "rejects hidden output in %s snapshots",
    async (event) => {
      let recalled = 0;
      const snapshot = sseEvent(event, {
        response: {
          id: "resp_snapshot_output",
          model: "gpt-5.6-terra",
          status: "in_progress",
          output: [
            {
              type: "function_call",
              id: "fc_snapshot_recall",
              call_id: "call_snapshot_recall",
              name: "lore_recall",
              arguments: '{"query":"leaked"}',
            },
          ],
        },
      });
      const events =
        event === "response.created"
          ? [snapshot]
          : [created("resp_snapshot_output", "gpt-5.6-terra"), snapshot];
      const client = streamResponsesRecallAware(streamFrom(events), {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      });

      const output = await drain(client);
      expect(output).toContain("response.failed");
      expect(output).not.toContain("fc_snapshot_recall");
      expect(recalled).toBe(0);
    },
  );

  test.each(["response.created", "response.in_progress"])(
    "rejects contradictory status in %s snapshots",
    async (event) => {
      const snapshot = sseEvent(event, {
        response: {
          id: "resp_snapshot_status",
          model: "gpt-5.6-terra",
          status: "failed",
          output: [],
        },
      });
      const events =
        event === "response.created"
          ? [snapshot]
          : [created("resp_snapshot_status", "gpt-5.6-terra"), snapshot];
      const client = streamResponsesRecallAware(streamFrom(events), {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      });

      expect(await drain(client)).toContain("response.failed");
    },
  );

  test("preserves failed companion-tool status in rebuilt terminals", async () => {
    const companionArgs = "{}";
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_failed_companion", "gpt-5.6-terra"),
        recallCall(0, { query: "companion" }),
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_failed_companion",
            call_id: "call_failed_companion",
            name: "read",
            status: "in_progress",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 1,
          item_id: "fc_failed_companion",
          arguments: companionArgs,
        }),
        sseEvent("response.output_item.done", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_failed_companion",
            call_id: "call_failed_companion",
            name: "read",
            arguments: companionArgs,
          },
        }),
        sseEvent("response.completed", {
          response: {
            id: "resp_failed_companion",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_failed_companion",
                call_id: "call_failed_companion",
                name: "read",
                arguments: companionArgs,
                status: "failed",
              },
            ],
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => {
          throw new Error("mixed tools should not run a follow-up");
        },
      },
    );

    const output = await drain(client);
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(output).toContain(
      '"id":"fc_failed_companion","call_id":"call_failed_companion","name":"read","arguments":"{}","status":"failed"',
    );
    expect(output).not.toContain(
      '"id":"fc_failed_companion","call_id":"call_failed_companion","name":"read","arguments":"{}","status":"completed"',
    );
  });

  test("rejects reference identities reused by later output items", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_identity", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "item_reference", id: "call_shared_reference" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: { type: "item_reference", id: "call_shared_reference" },
        }),
        recallCall(
          1,
          { query: "identity" },
          "fc_reference_identity",
          "call_shared_reference",
        ),
        completed("resp_reference_identity"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects reference identities colliding with synthetic markers", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_marker", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "item_reference",
            id: "msg_resp_reference_marker_1",
          },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "item_reference",
            id: "msg_resp_reference_marker_1",
          },
        }),
        recallCall(1, { query: "marker identity" }),
        completed("resp_reference_marker"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects reasoning-part declarations after summary deltas", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_late_summary_part", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_late_part", summary: [] },
        }),
        sseEvent("response.reasoning_summary_text.delta", {
          output_index: 0,
          item_id: "rs_late_part",
          summary_index: 0,
          delta: "summary",
        }),
        sseEvent("response.reasoning_summary_part.added", {
          output_index: 0,
          item_id: "rs_late_part",
          summary_index: 0,
          part: { type: "summary_text", text: "summary" },
        }),
        sseEvent("response.reasoning_summary_text.done", {
          output_index: 0,
          item_id: "rs_late_part",
          summary_index: 0,
          text: "summary",
        }),
        sseEvent("response.reasoning_summary_part.done", {
          output_index: 0,
          item_id: "rs_late_part",
          summary_index: 0,
          part: { type: "summary_text", text: "summary" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_late_part",
            summary: [{ type: "summary_text", text: "summary" }],
          },
        }),
        completed("resp_late_summary_part"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain("response.failed");
  });

  test("rejects continuation index arithmetic beyond safe integers", async () => {
    const followUp = streamFrom([
      created("resp_index_overflow_followup", "gpt-5.6-terra"),
      textItem(0, "first", "msg_index_overflow_first"),
      textItem(1, "second", "msg_index_overflow_second"),
      completed("resp_index_overflow_followup"),
    ]);
    const maxIndex = Number.MAX_SAFE_INTEGER;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_index_overflow", "gpt-5.6-terra"),
        recallCall(maxIndex, { query: "overflow" }),
        completed("resp_index_overflow"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain('"output_index":9007199254740992');
  });

  test("rejects usage overflow while merging a continuation", async () => {
    const followUp = streamFrom([
      created("resp_usage_overflow_followup", "gpt-5.6-terra"),
      textItem(0, "answer", "msg_usage_overflow"),
      completed("resp_usage_overflow_followup", {
        input_tokens: 1,
        output_tokens: 0,
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_usage_overflow", "gpt-5.6-terra"),
        recallCall(0, { query: "usage" }),
        completed("resp_usage_overflow", {
          input_tokens: Number.MAX_SAFE_INTEGER,
          output_tokens: 0,
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain('"input_tokens":null');
  });

  test("rejects per-response usage overflow before recall side effects", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_usage_total_overflow", "gpt-5.6-terra"),
        recallCall(0, { query: "usage" }),
        completed("resp_usage_total_overflow", {
          input_tokens: Number.MAX_SAFE_INTEGER,
          output_tokens: 1,
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects impossible cache usage before recall side effects", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_cache_usage_overflow", "gpt-5.6-terra"),
        recallCall(0, { query: "usage" }),
        completed("resp_cache_usage_overflow", {
          input_tokens: 0,
          output_tokens: 1,
          input_tokens_details: {
            cached_tokens: Number.MAX_SAFE_INTEGER,
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects cache usage without input_tokens before recall", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_cache_without_input", "gpt-5.6-terra"),
        recallCall(0, { query: "usage" }),
        completed("resp_cache_without_input", {
          output_tokens: 1,
          input_tokens_details: {
            cached_tokens: Number.MAX_SAFE_INTEGER,
          },
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("continues after recall when the principal context exceeds 128k tokens", async () => {
    const completedResponses: GatewayResponse[] = [];
    const recalled = vi.fn(async () => ({
      anchorText: "recalled",
      resultText: "result",
    }));
    const followUp = streamFrom([
      created("resp_long_context_followup", "gpt-5.6-terra"),
      textItem(0, "answer from recall", "msg_long_context_answer"),
      completed("resp_long_context_followup", {
        input_tokens: 241_000,
        output_tokens: 30,
        input_tokens_details: { cached_tokens: 200_000 },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_long_context_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "first" }),
        completed("resp_long_context_principal", {
          input_tokens: 240_000,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 200_000 },
        }),
      ]),
      {
        modelContextTokens: 1_000_000,
        expectedPrincipalModel: "gpt-5.6-terra",
        onComplete: (response, successful) => {
          if (successful) completedResponses.push(response);
        },
        onRecall: recalled,
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(recalled).toHaveBeenCalledTimes(1);
    expect(output).toContain("answer from recall");
    expect(output).toContain("response.completed");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
    expect(completedResponses).toHaveLength(1);
    expect(completedResponses[0]?.usage).toMatchObject({
      inputTokens: 81_000,
      outputTokens: 40,
      cacheReadInputTokens: 400_000,
    });
  });

  test.each([
    { failure: "unmetered", usage: undefined, accepted: false },
    {
      failure: "over-budget",
      usage: { input_tokens: 970_000, output_tokens: 1 },
      accepted: true,
    },
  ])(
    "settles an $failure expanded final answer (accepted=$accepted)",
    async ({ failure, usage, accepted }) => {
      const commit = vi.fn();
      const rollback = vi.fn();
      const onTransactionReady = vi.fn();
      const onComplete = vi.fn();
      const followUp = streamFrom([
        created(`resp_${failure}_followup`, "gpt-5.6-terra"),
        textItem(0, `${failure} answer`, `msg_${failure}_answer`),
        completed(`resp_${failure}_followup`, usage),
      ]);
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_unmetered_principal", "gpt-5.6-terra"),
          recallCall(0, { query: "first" }),
          completed("resp_unmetered_principal", {
            input_tokens: 240_000,
            output_tokens: 10,
          }),
        ]),
        {
          modelContextTokens: 1_000_000,
          expectedPrincipalModel: "gpt-5.6-terra",
          onComplete,
          onTransactionReady,
          onRecall: async () => ({
            anchorText: "recalled",
            resultText: "result",
            commit,
            rollback,
          }),
          runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
        },
      );

      const output = await drain(client);
      if (accepted) {
        // The answer is complete and paid for, so it is delivered as usual.
        expect(output).not.toContain(PUBLIC_RECALL_ERROR);
        expect(output).toContain(`${failure} answer`);
        expect(output).toContain("response.completed");
        expect(onComplete).toHaveBeenCalledWith(expect.anything(), true);
        expect(rollback).not.toHaveBeenCalled();
        return;
      }
      expect(output).toContain(PUBLIC_RECALL_ERROR);
      expect(output).not.toContain(`${failure} answer`);
      expect(output).not.toContain("response.completed");
      expect(onTransactionReady).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalledWith(expect.anything(), true);
      expect(commit).not.toHaveBeenCalled();
      expect(rollback).toHaveBeenCalledTimes(1);
    },
  );

  test("rejects an implausibly large principal response before its first recall", async () => {
    let recalled = 0;
    const followUp = streamFrom([
      created("resp_chained_usage_overflow", "gpt-5.6-terra"),
      recallCall(0, { query: "second" }),
      completed("resp_chained_usage_overflow", {
        input_tokens: 0,
        output_tokens: 1,
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_chained_usage_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "first" }),
        completed("resp_chained_usage_principal", {
          input_tokens: Number.MAX_SAFE_INTEGER,
          output_tokens: 0,
        }),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "recalled", resultText: "result" };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    // The principal response is counted before the first recall admission, so
    // a request already beyond the chain token budget never dispatches recall.
    expect(recalled).toBe(0);
  });

  test("preserves content_filter continuation terminal and item metadata", async () => {
    const citation = {
      type: "url_citation",
      start_index: 0,
      end_index: 6,
      url: "https://example.com/lore",
      title: "Lore",
    };
    const followUp = streamFrom([
      created("resp_terminal_metadata_followup", "gpt-5.6-terra"),
      textItem(0, "answer", "msg_terminal_metadata_followup"),
      sseEvent("response.incomplete", {
        response: {
          id: "resp_terminal_metadata_followup",
          model: "gpt-5.6-terra",
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
          output: [
            {
              type: "message",
              id: "msg_terminal_metadata_followup",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: "answer",
                  annotations: [citation],
                },
              ],
            },
          ],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_terminal_metadata_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "metadata" }),
        completed("resp_terminal_metadata_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain('"reason":"content_filter"');
    expect(output).toContain('"status":"incomplete"');
    expect(output).toContain("https://example.com/lore");
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("rejects continuation references colliding with principal identities", async () => {
    const followUp = streamFrom([
      created("resp_reference_collision_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "item_reference", id: "call_principal_recall" },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: { type: "item_reference", id: "call_principal_recall" },
      }),
      textItem(1, "answer", "msg_reference_collision_answer"),
      completed("resp_reference_collision_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reference_collision_principal", "gpt-5.6-terra"),
        recallCall(
          0,
          { query: "collision" },
          "fc_principal_recall",
          "call_principal_recall",
        ),
        completed("resp_reference_collision_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
  });

  test("accepts reasoning-only recall continuations", async () => {
    const followUp = streamFrom([
      created("resp_reasoning_only_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "reasoning", id: "rs_only", summary: [] },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: { type: "reasoning", id: "rs_only", summary: [] },
      }),
      completed("resp_reasoning_only_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning_only_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "reason" }),
        completed("resp_reasoning_only_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "recalled",
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    expect(output).toContain('"id":"rs_only"');
    expect(output).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test.each([
    {
      name: "duplicate argument completion",
      extra: sseEvent("response.function_call_arguments.done", {
        output_index: 0,
        item_id: "fc_0",
        arguments: JSON.stringify({ query: "changed" }),
      }),
    },
    {
      name: "argument delta after completion",
      extra: sseEvent("response.function_call_arguments.delta", {
        output_index: 0,
        item_id: "fc_0",
        delta: "changed",
      }),
    },
  ])("rejects $name", async ({ extra }) => {
    let recalled = 0;
    const callWithoutItemDone =
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_0",
          call_id: "call_0",
          name: "lore_recall",
        },
      }) +
      sseEvent("response.function_call_arguments.done", {
        output_index: 0,
        item_id: "fc_0",
        arguments: JSON.stringify({ query: "original" }),
      });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_lifecycle", "gpt-5.6-terra"),
        callWithoutItemDone,
        extra,
        completed("resp_lifecycle"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects output_item.done arguments that differ from completed arguments", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_argument_toctou", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_toctou",
            call_id: "call_toctou",
            name: "lore_recall",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_toctou",
          arguments: JSON.stringify({ query: "original" }),
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_toctou",
            call_id: "call_toctou",
            name: "lore_recall",
            arguments: JSON.stringify({ query: "changed" }),
          },
        }),
        completed("resp_argument_toctou"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test.each([
    {
      name: "refusal on a function call",
      item: {
        type: "function_call",
        id: "fc_wrong_refusal",
        call_id: "call_wrong_refusal",
        name: "read",
      },
      event: sseEvent("response.refusal.delta", {
        output_index: 0,
        item_id: "fc_wrong_refusal",
        content_index: 0,
        delta: "cannot",
      }),
    },
    {
      name: "reasoning summary on a message",
      item: { type: "message", id: "msg_wrong_reasoning", role: "assistant" },
      event: sseEvent("response.reasoning_summary_text.delta", {
        output_index: 0,
        item_id: "msg_wrong_reasoning",
        summary_index: 0,
        delta: "summary",
      }),
    },
  ])("rejects $name", async ({ name, item, event }) => {
    const protocol: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => protocol.push(sample));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_wrong_item_type", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", { output_index: 0, item }),
        event,
        completed("resp_wrong_item_type"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain("response.failed");
    expect(protocol).toContainEqual(
      expect.objectContaining({
        event: name === "refusal on a function call" ? "refusal" : "reasoning",
      }),
    );
  });

  test("rejects a recall item missing output_item.done", async () => {
    const incompleteCall =
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_incomplete",
          call_id: "call_incomplete",
          name: "lore_recall",
        },
      }) +
      sseEvent("response.function_call_arguments.done", {
        output_index: 0,
        item_id: "fc_incomplete",
        arguments: JSON.stringify({ query: "architecture" }),
      });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_incomplete_call", "gpt-5.6-terra"),
        incompleteCall,
        completed("resp_incomplete_call"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
  });

  test.each([1, 10])(
    "marks only the final continuation at budget %i and preserves ordinary tools",
    async (budget) => {
      let recalls = 0;
      let follows = 0;
      let finalResponse: GatewayResponse | undefined;
      const finalFlags: boolean[] = [];
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_initial", "gpt-5.6-terra"),
          recallCall(0, { query: "start" }, "fc_initial", "call_initial"),
          completed("resp_initial", { input_tokens: 1, output_tokens: 2 }),
        ]),
        {
          maxRecallDepth: budget,
          onComplete: (response, successful) => {
            expect(successful).toBe(true);
            finalResponse = response;
          },
          onRecall: async () => {
            recalls++;
            return {
              anchorText: buildAnchor(`q${recalls}`),
              resultText: "result",
              // Production recall adapters provide coverage; model the
              // one-source result so this chain exercises execution policy,
              // rather than the conservative legacy-adapter reservation.
              coverage: [
                {
                  identity: `t:source-${recalls}`,
                  revision: `revision-${recalls}`,
                  offset: 0,
                  length: 1,
                  complete: true,
                },
              ],
            };
          },
          runFollowUp: async ({ finalRecallRound }) => {
            follows++;
            finalFlags.push(finalRecallRound);
            const item = recallCall(
              0,
              { query: `q${follows}` },
              `fc_${follows}`,
              `call_${follows}`,
            );
            return {
              reader: streamFrom([
                created(`resp_${follows}`, "gpt-5.6-terra"),
                follows === budget
                  ? item.replaceAll('"name":"lore_recall"', '"name":"Read"')
                  : item,
                completed(`resp_${follows}`, {
                  input_tokens: 3,
                  output_tokens: 4,
                }),
              ]).body!.getReader(),
            };
          },
        },
      );
      const output = await drain(client);
      expect(recalls).toBe(budget);
      expect(follows).toBe(budget);
      expect(finalFlags).toEqual([
        ...Array.from({ length: budget - 1 }, () => false),
        true,
      ]);
      expect(output.match(/^event: response\.completed$/gm)).toHaveLength(1);
      expect(finalResponse?.content).toContainEqual(
        expect.objectContaining({ type: "tool_use", name: "Read" }),
      );
      expect(finalResponse?.usage).toMatchObject({
        inputTokens: 1 + budget * 3,
        outputTokens: 2 + budget * 4,
      });
    },
  );

  test.each([
    "incomplete",
    "transport",
    "exhausted-recall",
    "reasoning",
  ] as const)(
    "final continuation %s fails transactionally without retry",
    async (mode) => {
      let follows = 0;
      let recalls = 0;
      let commits = 0;
      let rollbacks = 0;
      let successful: boolean | undefined;
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_initial", "gpt-5.6-terra"),
          recallCall(0, { query: "start" }, "fc_initial", "call_initial"),
          completed("resp_initial"),
        ]),
        {
          maxRecallDepth: 1,
          onComplete: (_, success) => {
            successful = success;
          },
          onRecall: async () => {
            recalls++;
            return {
              anchorText: buildAnchor("start"),
              resultText: "result",
              commit: () => {
                commits++;
              },
              rollback: () => {
                rollbacks++;
              },
            };
          },
          runFollowUp: async ({ finalRecallRound }) => {
            follows++;
            expect(finalRecallRound).toBe(true);
            if (mode === "transport")
              return {
                reader: new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.error(new Error("reset"));
                  },
                }).getReader(),
              };
            return {
              reader: streamFrom([
                created("resp_final", "gpt-5.6-terra"),
                mode === "reasoning"
                  ? sseEvent("response.output_item.added", {
                      output_index: 0,
                      item: {
                        type: "reasoning",
                        id: "rs_final",
                        summary: [],
                        encrypted_content: "opaque",
                      },
                    }) +
                    sseEvent("response.output_item.done", {
                      output_index: 0,
                      item: {
                        type: "reasoning",
                        id: "rs_final",
                        summary: [],
                        encrypted_content: "opaque",
                      },
                    })
                  : mode === "exhausted-recall"
                    ? recallCall(
                        0,
                        { query: "again" },
                        "fc_final",
                        "call_final",
                      )
                    : textItem(0, "partial"),
                mode === "incomplete"
                  ? incomplete("resp_final")
                  : completed("resp_final"),
              ]).body!.getReader(),
            };
          },
        },
      );
      const output = await drain(client);
      expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(output).not.toContain("event: response.completed");
      expect(output).not.toContain("event: response.incomplete");
      expect(successful).toBe(false);
      expect([recalls, follows, commits, rollbacks]).toEqual([1, 1, 0, 1]);
    },
  );

  test("caps chained recall depth", async () => {
    const chained = streamFrom([
      created("resp_chained", "gpt-5.6-terra"),
      recallCall(0, { query: "detail" }),
      completed("resp_chained"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        maxRecallDepth: 0,
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: chained.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
  });

  test("allows the final answer after one recall at depth one", async () => {
    const final = streamFrom([
      created("resp_final", "gpt-5.6-terra"),
      textItem(0, "final answer"),
      completed("resp_final"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        maxRecallDepth: 1,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async ({ finalRecallRound }) => {
          expect(finalRecallRound).toBe(true);
          return { reader: final.body!.getReader() };
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("final answer");
    expect(out).not.toContain("depth exhausted");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
  });

  test("reaches a final fact after twelve sequential productive recalls", async () => {
    let recalls = 0;
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_twelve_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "source 1" }),
        completed("resp_twelve_principal"),
      ]),
      {
        maxRecallDepth: 24,
        onComplete: () => {},
        onRecall: async () => {
          recalls++;
          return {
            anchorText: buildAnchor(`source ${recalls}`),
            resultText: `evidence ${recalls}`,
            coverage: [
              {
                identity: `t:source-${recalls}`,
                revision: `v${recalls}`,
                offset: 0,
                length: 10,
                complete: true,
              },
            ],
          };
        },
        runFollowUp: async () => {
          followUps++;
          if (recalls === 12) {
            return {
              reader: streamFrom([
                created("resp_twelve_final", "gpt-5.6-terra"),
                textItem(0, "twelfth source establishes the final fact"),
                completed("resp_twelve_final"),
              ]).body!.getReader(),
            };
          }
          return {
            reader: streamFrom([
              created(`resp_twelve_${recalls}`, "gpt-5.6-terra"),
              recallCall(
                0,
                { query: `source ${recalls + 1}` },
                `fc_twelve_${recalls}`,
                `call_twelve_${recalls}`,
              ),
              completed(`resp_twelve_${recalls}`),
            ]).body!.getReader(),
          };
        },
      },
    );

    const out = await drain(client);
    expect([recalls, followUps]).toEqual([12, 12]);
    expect(out).toContain("twelfth source establishes the final fact");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("fails an exhausted continuation recall without executing it", async () => {
    const followUp = streamFrom([
      created("resp_depth_exhausted_followup", "gpt-5.6-terra"),
      recallCall(0, { query: "more detail" }, "fc_depth", "call_depth"),
      completed("resp_depth_exhausted_followup"),
    ]);
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_depth_exhausted_principal", "gpt-5.6-terra"),
        recallCall(
          0,
          { query: "architecture" },
          "fc_principal",
          "call_principal",
        ),
        completed("resp_depth_exhausted_principal"),
      ]),
      {
        maxRecallDepth: 1,
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return { anchorText: buildAnchor(query), resultText: "results" };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(recalls).toBe(1);
    expect(out).not.toContain("Recall depth limit reached (1).");
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(out).not.toContain("event: response.completed");
  });

  test("recall-only: emits marker, pipes the continuation inline, rebuilds completed", async () => {
    // The follow-up stream includes its OWN lifecycle/terminal events
    // (response.created, response.in_progress, response.completed). These must
    // NEVER reach the client — the principal stream already emitted
    // response.created and we rebuild response.completed ourselves. Forwarding
    // them would duplicate init/terminal events and violate the SSE protocol.
    const followUpStream = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      sseEvent("response.in_progress", {
        response: {
          id: "resp_followup",
          model: "gpt-5.6-terra",
          status: "in_progress",
          output: [],
        },
      }),
      textItem(0, "Here is the answer from the continuation."),
      completed("resp_followup", { input_tokens: 5, output_tokens: 9 }),
    ]);

    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (r) => {
          // The completed response has no recall tool_use and includes the
          // continuation text (merged) + hidden replay anchor.
          expect(r.content.some((b) => b.type === "tool_use")).toBe(false);
          const text = r.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
          expect(text).toContain("Here is the answer from the continuation.");
          expect(text).toContain(buildAnchor("architecture"));
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "architecture results",
        }),
        runFollowUp: async ({ acc, resultText }) => {
          expect(resultText).toBe("architecture results");
          expect(acc.content.length).toBeGreaterThan(0);
          return { reader: followUpStream.body!.getReader() };
        },
      },
    );
    const out = await drain(client);

    expect(out).toContain(buildAnchor("architecture"));
    expect(out).not.toContain("Searching");
    // Continuation text streamed inline.
    expect(out).toContain("Here is the answer from the continuation.");
    // Rebuilt terminal event.
    expect(out).toContain("response.completed");
    // No raw recall function_call leaked.
    expect(out).not.toMatch(/name":\s*"lore_recall/);
    // The follow-up's OWN lifecycle/terminal events are suppressed — the
    // client sees exactly ONE response.created and ONE response.completed
    // (as `event:` boundaries; the rebuilt completed also carries
    // "type":"response.completed" in its payload, which is expected).
    expect(out.match(/^event: response\.created$/gm)).toHaveLength(1);
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out.match(/^event: response\.in_progress$/gm) ?? []).toHaveLength(0);
    const sequenceNumbers = [...out.matchAll(/"sequence_number":(\d+)/g)].map(
      (match) => Number(match[1]),
    );
    expect(sequenceNumbers).toEqual(sequenceNumbers.map((_, index) => index));
  });

  test("places continuation after deferred principal output without index collisions", async () => {
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      textItem(0, "continuation"),
      completed("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_collision", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        textItem(1, "principal"),
        completed("resp_collision"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: Array<{ content?: unknown }> } };
    expect(out).toContain('"output_index":1');
    expect(out).toContain('"output_index":2');
    expect(JSON.stringify(terminal.response?.output)).toContain("principal");
    expect(JSON.stringify(terminal.response?.output)).toContain("continuation");
  });

  test("rejects continuation identities that collide with principal output", async () => {
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: "fc_0", role: "assistant" },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: {
          type: "message",
          id: "fc_0",
          role: "assistant",
          status: "completed",
          content: [],
        },
      }),
      completed("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("lore-recall");
  });

  test("caps frames across the principal and chained continuations", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const second = streamFrom([
      created("resp_frame_second", "gpt-5.6-terra"),
      recallCall(
        0,
        { query: "detail" },
        "fc_frame_second",
        "call_frame_second",
      ),
      completed("resp_frame_second"),
    ]);
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_frame_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_frame_first"),
      ]),
      {
        maxSSEFrames: 8,
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return {
            anchorText: buildAnchor(query),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({ reader: second.body!.getReader() }),
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(1);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("caps hidden recall bytes across chained continuations", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const firstRecall = recallCall(0, { query: "architecture" });
    const secondRecall = recallCall(
      0,
      { query: "detail" },
      "fc_bytes_second",
      "call_bytes_second",
    );
    const second = streamFrom([
      created("resp_bytes_second", "gpt-5.6-terra"),
      secondRecall,
      completed("resp_bytes_second"),
    ]);
    const oneRecallBytes = new TextEncoder().encode(firstRecall).byteLength;
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_bytes_first", "gpt-5.6-terra"),
        firstRecall,
        completed("resp_bytes_first"),
      ]),
      {
        maxDeferredBytes: 1024 * 1024,
        maxHiddenRecallBytes: oneRecallBytes + 32,
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return {
            anchorText: buildAnchor(query),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({ reader: second.body!.getReader() }),
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(1);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("allows validated continuation output beyond the deferred input limit", async () => {
    const continuationText = "x".repeat(1024 * 1024 + 1);
    const followUp = streamFrom([
      created("resp_large_continuation", "gpt-5.6-terra"),
      textItem(0, continuationText),
      completed("resp_large_continuation"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_large_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "large continuation" }),
        completed("resp_large_principal"),
      ]),
      {
        // The validated continuation exceeds this pre-validation input cap,
        // but remains within the retained-state and request-wide limits.
        maxDeferredBytes: 1024 * 1024,
        maxRetainedStateBytes: 8 * 1024 * 1024,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("large continuation"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out.includes(continuationText)).toBe(true);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("caps unindexed transactional continuation output at the retained-state limit", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const unindexedEvent = `event: extension\ndata: ${"x".repeat(1024 * 1024)}\n\n`;
    const followUp = streamFrom([
      created("resp_transactional_limit", "gpt-5.6-terra"),
      unindexedEvent,
      textItem(0, "answer"),
      completed("resp_transactional_limit"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_transactional_limit_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "transactional limit" }),
        completed("resp_transactional_limit_principal"),
      ]),
      {
        // Indexed state stays small; the unindexed event must still be bounded.
        maxDeferredBytes: 2 * 1024 * 1024,
        maxRetainedStateBytes: 1024 * 1024,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("transactional limit"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("caps client-visible output across chained continuations", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const firstEvent = `event: extension\ndata: ${"a".repeat(600 * 1024)}\n\n`;
    const secondEvent = `event: extension\ndata: ${"b".repeat(600 * 1024)}\n\n`;
    const firstFollowUp = streamFrom([
      created("resp_spool_first", "gpt-5.6-terra"),
      firstEvent,
      recallCall(
        1,
        { query: "second spool" },
        "fc_spool_second",
        "call_spool_second",
      ),
      completed("resp_spool_first"),
    ]);
    const secondFollowUp = streamFrom([
      created("resp_spool_second", "gpt-5.6-terra"),
      secondEvent,
      textItem(0, "answer"),
      completed("resp_spool_second"),
    ]);
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_spool_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "first spool" }),
        completed("resp_spool_principal"),
      ]),
      {
        maxDeferredBytes: 2 * 1024 * 1024,
        maxRetainedStateBytes: 1024 * 1024,
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({
          reader: (followUps++ === 0
            ? firstFollowUp
            : secondFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain(firstEvent);
    expect(out).not.toContain(secondEvent);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("does not double-charge transactional output when retrying a continuation", async () => {
    const extension = `event: extension\ndata: ${"x".repeat(600 * 1024)}\n\n`;
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_transactional_retry_dropped", "gpt-5.6-terra") +
                extension,
            ),
          );
          controller.error(new Error("private retry transport failure"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const recoveredFollowUp = streamFrom([
      created("resp_transactional_retry_recovered", "gpt-5.6-terra"),
      extension,
      textItem(0, "recovered transactional output"),
      completed("resp_transactional_retry_recovered"),
    ]);
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_transactional_retry_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "transactional retry" }),
        completed("resp_transactional_retry_principal"),
      ]),
      {
        maxDeferredBytes: 2 * 1024 * 1024,
        maxRetainedStateBytes: 800 * 1024,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("transactional retry"),
          resultText: "results",
        }),
        runFollowUp: async () => ({
          reader: (followUps++ === 0
            ? droppedFollowUp
            : recoveredFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(followUps).toBe(2);
    expect(out).toContain(extension);
    expect(out).toContain("recovered transactional output");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("restores every continuation retry budget and identity baseline", async () => {
    const query = "q".repeat(30 * 1024);
    const retryRecall = recallCall(
      1,
      { query },
      "fc_retry_baseline",
      "call_retry_baseline",
    );
    const reference =
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "item_reference", id: "ref_retry_baseline" },
      }) +
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: { type: "item_reference", id: "ref_retry_baseline" },
      });
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              created("resp_retry_baseline_dropped", "gpt-5.6-terra") +
                reference +
                retryRecall,
            ),
          );
          controller.error(new Error("private retry transport failure"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const recoveredFollowUp = streamFrom([
      created("resp_retry_baseline_recovered", "gpt-5.6-terra"),
      reference,
      retryRecall,
      completed("resp_retry_baseline_recovered"),
    ]);
    const finalFollowUp = streamFrom([
      created("resp_retry_baseline_final", "gpt-5.6-terra"),
      textItem(0, "recovered after full retry rollback"),
      completed("resp_retry_baseline_final"),
    ]);
    let followUps = 0;
    const maxRetainedStateBytes =
      new TextEncoder().encode(retryRecall).byteLength * 2 + 4 * 1024;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_retry_baseline_principal", "gpt-5.6-terra"),
        recallCall(0, { query }, "fc_retry_principal", "call_retry_principal"),
        completed("resp_retry_baseline_principal"),
      ]),
      {
        maxDeferredBytes: 128 * 1024,
        maxHiddenRecallBytes:
          new TextEncoder().encode(retryRecall).byteLength * 2 + 1024,
        maxRetainedStateBytes,
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "anchor", resultText: "result" }),
        runFollowUp: async () => ({
          reader: (followUps++ === 0
            ? droppedFollowUp
            : followUps === 2
              ? recoveredFollowUp
              : finalFollowUp
          ).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(followUps).toBe(3);
    expect(out).toContain("recovered after full retry rollback");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("keeps sparse continuation candidates under the deferred input limit", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const itemId = "fc_sparse_limit";
    const candidate =
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: itemId,
          call_id: "call_sparse_limit",
          name: "",
        },
      }) +
      sseEvent("response.function_call_arguments.delta", {
        output_index: 0,
        item_id: itemId,
        delta: "x".repeat(1024 * 1024),
      });
    const followUp = streamFrom([
      created("resp_sparse_limit", "gpt-5.6-terra"),
      candidate,
      completed("resp_sparse_limit"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_limit_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "sparse limit" }),
        completed("resp_sparse_limit_principal"),
      ]),
      {
        validation: "codex",
        maxDeferredBytes: 1024 * 1024,
        maxRetainedStateBytes: 8 * 1024 * 1024,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("sparse limit"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("charges a resolved sparse continuation candidate to the transactional spool", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const anchorText = "a".repeat(4 * 1024);
    const followUp = streamFrom([
      created("resp_sparse_transactional_limit", "gpt-5.6-terra"),
      sparseVisibleFunctionCall(0, `{"path":"${"x".repeat(10 * 1024)}"}`),
      completed("resp_sparse_transactional_limit"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_transactional_limit_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "sparse transactional limit" }),
        completed("resp_sparse_transactional_limit_principal"),
      ]),
      {
        maxDeferredBytes: 16 * 1024,
        maxRetainedStateBytes: 32 * 1024,
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({
          anchorText,
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("delivers a resolved sparse continuation candidate exactly once", async () => {
    const sparseArguments = `{"path":"${"x".repeat(10 * 1024)}"}`;
    const anchorText = "a".repeat(4 * 1024);
    const followUp = streamFrom([
      created("resp_sparse_transactional_once", "gpt-5.6-terra"),
      sparseVisibleFunctionCall(0, sparseArguments),
      completed("resp_sparse_transactional_once"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_transactional_once_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "sparse transactional once" }),
        completed("resp_sparse_transactional_once_principal"),
      ]),
      {
        maxDeferredBytes: 16 * 1024,
        maxRetainedStateBytes: 48 * 1024,
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({
          anchorText,
          resultText: "result",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(
      out.match(/^event: response\.function_call_arguments\.delta$/gm),
    ).toHaveLength(1);
    const deltaFrame = out
      .split("\n\n")
      .find((frame) =>
        frame.startsWith("event: response.function_call_arguments.delta\n"),
      );
    expect(deltaFrame).toBeDefined();
    const deltaData = deltaFrame?.slice(deltaFrame.indexOf("data: ") + 6);
    expect(JSON.parse(deltaData ?? "")).toMatchObject({
      output_index: 1,
      item_id: "fc_sparse_0",
      delta: sparseArguments,
    });
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("stops reading upstream while the client applies backpressure", async () => {
    const encoder = new TextEncoder();
    const events = [
      created("resp_backpressure", "gpt-5.6-terra"),
      sseEvent("response.in_progress", { type: "response.in_progress" }),
      completed("resp_backpressure"),
    ];
    let pulls = 0;
    const thirdPull = Promise.withResolvers<void>();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 3) thirdPull.resolve();
          const event = events.shift();
          if (event) controller.enqueue(encoder.encode(event));
          else controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const client = streamResponsesRecallAware(upstream, {
      onComplete: () => {},
      onRecall: async () => ({ anchorText: "", resultText: "" }),
      runFollowUp: async () => {
        throw new Error("should not run");
      },
    });
    await thirdPull.promise;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pulls).toBe(3);
    const reader = client.body!.getReader();
    await reader.cancel();
  });

  test("bounds request-wide no-index stream bytes", async () => {
    const lifecycle = created("resp_stream_bytes", "gpt-5.6-terra");
    const maxStreamBytes = new TextEncoder().encode(lifecycle).byteLength + 1;
    const client = streamResponsesRecallAware(
      streamFrom([
        lifecycle,
        sseEvent("response.in_progress", { padding: "x".repeat(128) }),
        completed("resp_stream_bytes"),
      ]),
      {
        maxStreamBytes,
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(Buffer.byteLength(await drain(client))).toBeLessThanOrEqual(
      maxStreamBytes,
    );
  });

  test("caps raw stream bytes across a continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const principal = [
      created("resp_stream_chain", "gpt-5.6-terra"),
      recallCall(0, { query: "architecture" }),
      completed("resp_stream_chain"),
    ];
    const continuationCreated = created(
      "resp_stream_chain_followup",
      "gpt-5.6-terra",
    );
    const followUp = streamFrom([
      continuationCreated,
      textItem(0, "answer"),
      completed("resp_stream_chain_followup"),
    ]);
    const client = streamResponsesRecallAware(streamFrom(principal), {
      maxStreamBytes:
        new TextEncoder().encode(principal.join("") + continuationCreated)
          .byteLength + 1,
      onComplete: () => {},
      onRecall: async () => ({
        anchorText: buildAnchor("architecture"),
        resultText: "results",
      }),
      runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
    });
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("caps retained indexed state across a continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const principal = [
      created("resp_retained_chain", "gpt-5.6-terra"),
      recallCall(0, { query: "architecture" }),
      completed("resp_retained_chain"),
    ];
    const retainedPrincipalBytes = principal
      .join("")
      .matchAll(/data: (.+)\n\n/g)
      .reduce((sum, match) => {
        const parsed = JSON.parse(match[1]) as Record<string, unknown>;
        return Object.hasOwn(parsed, "output_index")
          ? sum + new TextEncoder().encode(match[1]).byteLength
          : sum;
      }, 0);
    const followUp = streamFrom([
      created("resp_retained_followup", "gpt-5.6-terra"),
      textItem(0, "answer"),
      completed("resp_retained_followup"),
    ]);
    const client = streamResponsesRecallAware(streamFrom(principal), {
      maxRetainedStateBytes: retainedPrincipalBytes + 1,
      onComplete: () => {},
      onRecall: async () => ({
        anchorText: buildAnchor("architecture"),
        resultText: "results",
      }),
      runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
    });
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["resource_limit"]);
  });

  test("shifts refusal event coordinates in a continuation", async () => {
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: "msg_refusal", role: "assistant" },
      }),
      sseEvent("response.refusal.delta", {
        output_index: 0,
        item_id: "msg_refusal",
        content_index: 0,
        delta: "no",
      }),
      sseEvent("response.refusal.done", {
        output_index: 0,
        item_id: "msg_refusal",
        content_index: 0,
        refusal: "no",
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: {
          type: "message",
          id: "msg_refusal",
          role: "assistant",
          status: "completed",
          content: [{ type: "refusal", refusal: "no" }],
        },
      }),
      completed("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("event: response.refusal.delta");
    expect(out).toContain('"output_index":1');
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: Array<Record<string, unknown>> } };
    expect(terminal.response?.output).toContainEqual(
      expect.objectContaining({
        id: "msg_refusal",
        content: [{ type: "refusal", refusal: "no" }],
      }),
    );
  });

  test("preserves refusal supplied only by output_item.done", async () => {
    let completedResponse: GatewayResponse | undefined;
    const followUp = streamFrom([
      created("resp_refusal_done", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: "msg_refusal_done", role: "assistant" },
      }),
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: {
          type: "message",
          id: "msg_refusal_done",
          role: "assistant",
          status: "completed",
          content: [{ type: "refusal", refusal: "cannot comply" }],
        },
      }),
      completed("resp_refusal_done"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain('"type":"refusal"');
    expect(out).toContain("cannot comply");
    expect(JSON.stringify(completedResponse)).toContain("cannot comply");
  });

  test("rejects an upstream item that collides with the synthetic anchor ID", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_collision", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "msg_resp_collision_0",
            call_id: "call_read",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 1,
          item_id: "msg_resp_collision_0",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "msg_resp_collision_0",
            call_id: "call_read",
            name: "read",
            arguments: "{}",
          },
        }),
        completed("resp_collision"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("lore-recall");
    expect(recalled).toBe(0);
  });

  test("rejects continuation output using the reserved principal anchor ID", async () => {
    const continuation = streamFrom([
      created("resp_continuation_collision", "gpt-5.6-terra"),
      textItem(0, "collision", "msg_resp_principal_collision_0"),
      completed("resp_continuation_collision"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_principal_collision", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_principal_collision"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: continuation.body!.getReader() }),
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
  });

  test("counts refusal content before a recall position", async () => {
    let seenPosition = -1;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_refusal_position", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_refusal", role: "assistant" },
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_refusal",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "cannot" }],
          },
        }),
        recallCall(1, { query: "architecture" }),
        completed("resp_refusal_position"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ contentPosition }) => {
          seenPosition = contentPosition;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_answer", "gpt-5.6-terra"),
            textItem(0, "answer"),
            completed("resp_answer"),
          ]).body!.getReader(),
        }),
      },
    );
    const out = await drain(client);
    expect(seenPosition).toBe(1);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("counts every part in a multi-part message before recall", async () => {
    let seenPosition = -1;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_multipart_position", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "message", id: "msg_multipart", role: "assistant" },
        }),
        sseEvent("response.output_text.done", {
          output_index: 0,
          item_id: "msg_multipart",
          content_index: 0,
          text: "preamble",
        }),
        sseEvent("response.refusal.done", {
          output_index: 0,
          item_id: "msg_multipart",
          content_index: 1,
          refusal: "cannot",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "message",
            id: "msg_multipart",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: "preamble" },
              { type: "refusal", refusal: "cannot" },
            ],
          },
        }),
        recallCall(1, { query: "architecture" }),
        completed("resp_multipart_position"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ contentPosition }) => {
          seenPosition = contentPosition;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_multipart_answer", "gpt-5.6-terra"),
            textItem(0, "answer"),
            completed("resp_multipart_answer"),
          ]).body!.getReader(),
        }),
      },
    );
    const out = await drain(client);
    expect(seenPosition).toBe(2);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: Array<Record<string, unknown>> } };
    expect(terminal.response?.output?.[0]).toMatchObject({
      id: "msg_multipart",
      content: [
        { type: "output_text", text: "preamble" },
        { type: "refusal", refusal: "cannot" },
      ],
    });
  });

  test("rejects a call_id that collides with the synthetic anchor ID", async () => {
    let recalled = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_cross_collision", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_read",
            call_id: "msg_resp_cross_collision_0",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 1,
          item_id: "fc_read",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_read",
            call_id: "msg_resp_cross_collision_0",
            name: "read",
            arguments: "{}",
          },
        }),
        completed("resp_cross_collision"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled++;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalled).toBe(0);
  });

  test("rejects a chained recall call_id matching its future marker ID", async () => {
    const second = streamFrom([
      created("resp_second_collision", "gpt-5.6-terra"),
      recallCall(
        0,
        { query: "detail" },
        "fc_second_collision",
        "msg_resp_first_collision_1",
      ),
      completed("resp_second_collision"),
    ]);
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first_collision", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first_collision"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return {
            anchorText: buildAnchor(query),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({ reader: second.body!.getReader() }),
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(1);
  });

  test("rejects cross-field identity reuse between upstream items", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_cross_fields", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_first",
            call_id: "call_shared",
            name: "read",
          },
        }),
        sseEvent("response.output_item.added", {
          output_index: 1,
          item: { type: "message", id: "call_shared", role: "assistant" },
        }),
        completed("resp_cross_fields"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const out = await drain(client);
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
  });

  test("intercepts a chained recall before streaming its final continuation", async () => {
    const second = streamFrom([
      created("resp_second", "gpt-5.6-terra"),
      recallCall(0, { query: "detail" }, "fc_second", "call_second"),
      completed("resp_second"),
    ]);
    const final = streamFrom([
      created("resp_final", "gpt-5.6-terra"),
      textItem(0, "final answer", "msg_final"),
      completed("resp_final"),
    ]);
    const seen: string[] = [];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          seen.push(query);
          return {
            anchorText: buildAnchor(query),
            resultText: `${query} results`,
          };
        },
        runFollowUp: async () => ({
          reader: (seen.length === 1 ? second : final).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(seen).toEqual(["architecture", "detail"]);
    expect(out).toContain("final answer");
    expect(out).not.toMatch(/name":\s*"lore_recall/);
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
  });

  test("rolls back intermediate continuation state when a later chain fails", async () => {
    const second = streamFrom([
      created("resp_second", "gpt-5.6-terra"),
      textItem(0, "intermediate", "msg_second"),
      recallCall(1, { query: "detail" }, "fc_second", "call_second"),
      completed("resp_second"),
    ]);
    let completedResponse: GatewayResponse | undefined;
    let followUps = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: `${query} results`,
        }),
        runFollowUp: async () => {
          followUps++;
          if (followUps === 1) return { reader: second.body!.getReader() };
          throw new Error("later continuation failed");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("intermediate");
    expect(out).not.toContain('"name":"lore_recall"');
    expect(out).not.toContain("detail");
    expect(out).not.toContain("call_second");
    expect(JSON.stringify(completedResponse)).not.toContain("intermediate");
    expect(JSON.stringify(completedResponse)).not.toContain("lore-recall");
  });

  test("commits deferred recall persistence after a successful continuation", async () => {
    let committed = 0;
    let rolledBack = 0;
    let transaction: { commit: () => void; rollback: () => void } | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_commit_success", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_commit_success"),
      ]),
      {
        onComplete: () => {},
        onTransactionReady: (ready) => {
          transaction = ready;
        },
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => committed++,
          rollback: () => rolledBack++,
        }),
        runFollowUp: async () => {
          const body = streamFrom([
            created("resp_commit_followup", "gpt-5.6-terra"),
            textItem(0, "answer", "msg_commit_answer"),
            completed("resp_commit_followup"),
          ]).body;
          if (!body) throw new Error("expected continuation body");
          return { reader: body.getReader() };
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("answer");
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(transaction).toBeDefined();
    expect(committed).toBe(0);
    expect(rolledBack).toBe(0);
    transaction?.commit();
    expect(committed).toBe(1);
    expect(rolledBack).toBe(0);
  });

  test("rolls back every recall mutation when a commit callback fails", async () => {
    let persisted = 0;
    let rolledBack = 0;
    let transaction: { commit: () => void; rollback: () => void } | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_commit_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_commit_failure"),
      ]),
      {
        onComplete: () => {},
        onTransactionReady: (ready) => {
          transaction = ready;
        },
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => {
            persisted++;
            throw new Error("recall persistence failed");
          },
          rollback: () => {
            persisted--;
            rolledBack++;
          },
        }),
        runFollowUp: async () => {
          const body = streamFrom([
            created("resp_commit_failure_followup", "gpt-5.6-terra"),
            textItem(0, "answer", "msg_commit_failure_answer"),
            completed("resp_commit_failure_followup"),
          ]).body;
          if (!body) throw new Error("expected continuation body");
          return { reader: body.getReader() };
        },
      },
    );

    expect(await drain(client)).toContain("answer");
    expect(transaction).toBeDefined();
    expect(() => transaction?.commit()).toThrow("recall persistence failed");
    expect(persisted).toBe(0);
    expect(rolledBack).toBe(1);
  });

  test("rolls back deferred persistence when a recall-only continuation fails", async () => {
    let committed = 0;
    let rolledBack = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_persist", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_persist"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => committed++,
          rollback: () => rolledBack++,
        }),
        runFollowUp: async () => {
          throw new Error("follow-up failed");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(committed).toBe(0);
    expect(rolledBack).toBe(1);
  });

  test("rolls back persistence without contradicting an already delivered terminal", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    let completedCalls = 0;
    let committed = 0;
    let rolledBack = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_complete_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_complete_failure"),
      ]),
      {
        onComplete: () => {
          completedCalls++;
          throw new Error("postResponse failed");
        },
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => committed++,
          rollback: () => rolledBack++,
        }),
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_followup", "gpt-5.6-terra"),
            textItem(0, "answer", "msg_answer"),
            completed("resp_followup"),
          ]).body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("lore-recall");
    expect(out).toContain("answer");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain("event: response.failed");
    expect(committed).toBe(0);
    expect(rolledBack).toBe(1);
    expect(completedCalls).toBe(1);
    expect(failures).toEqual(["delivery"]);
  });

  test("does not relabel malformed incomplete continuation as nested recall", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const followUp = streamFrom([
      created("resp_malformed_incomplete", "gpt-5.6-terra"),
      recallCall(0, { query: "detail" }, "fc_nested", "call_nested"),
      sseEvent("response.incomplete", {
        response: {
          id: "resp_wrong_identity",
          model: "gpt-5.6-terra",
          status: "incomplete",
          output: [],
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_malformed_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_malformed_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["follow_up_protocol"]);
  });

  test("does not relabel malformed continuation after unfinished recall arguments", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const followUp = streamFrom([
      created("resp_malformed_unfinished", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_malformed_unfinished",
          call_id: "call_malformed_unfinished",
          name: "lore_recall",
        },
      }),
      "event: response.output_item.done\ndata: {not json\n\n",
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_malformed_unfinished_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_malformed_unfinished_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(failures).toEqual(["follow_up_protocol"]);
  });

  test("never commits when an abort-ignoring recall callback resolves late", async () => {
    let markRecallStarted: (() => void) | undefined;
    const recallStarted = new Promise<void>((resolve) => {
      markRecallStarted = resolve;
    });
    let resolveRecall: (() => void) | undefined;
    const recallReady = new Promise<void>((resolve) => {
      resolveRecall = resolve;
    });
    let committed = 0;
    let rolledBack = 0;
    const rollbackObserved = Promise.withResolvers<void>();
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_abort_commit", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_abort_commit"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          markRecallStarted?.();
          await recallReady;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
            commit: () => committed++,
            rollback: () => {
              rolledBack++;
              rollbackObserved.resolve();
            },
          };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const reader = client.body!.getReader();
    await recallStarted;
    const cancelled = reader.cancel();
    resolveRecall?.();
    await cancelled;
    await rollbackObserved.promise;
    expect(committed).toBe(0);
    expect(rolledBack).toBe(1);
  });

  test("rolls back when the client disconnects after continuation delivery starts", async () => {
    let committed = 0;
    let completedCalls = 0;
    const rollbackObserved = Promise.withResolvers<void>();
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_mid_delivery_abort", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_mid_delivery_abort"),
      ]),
      {
        onComplete: () => completedCalls++,
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => committed++,
          rollback: () => rollbackObserved.resolve(),
        }),
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_mid_delivery_followup", "gpt-5.6-terra"),
            textItem(0, "answer", "msg_mid_delivery_answer"),
            completed("resp_mid_delivery_followup"),
          ]).body!.getReader(),
        }),
      },
    );

    const reader = client.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      if (value && decoder.decode(value).includes("lore-recall")) break;
    }
    await reader.cancel();
    await rollbackObserved.promise;
    expect(committed).toBe(0);
    expect(completedCalls).toBe(0);
  });

  test("cancellation never waits for a non-settling recall callback", async () => {
    const recallStarted = Promise.withResolvers<void>();
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_pending_recall", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_pending_recall"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recallStarted.resolve();
          return new Promise<never>(() => {});
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    const reader = client.body!.getReader();
    await recallStarted.promise;
    await expect(
      Promise.race([
        reader.cancel().then(() => "cancelled"),
        new Promise<string>((resolve) =>
          setImmediate(() => resolve("still pending")),
        ),
      ]),
    ).resolves.toBe("cancelled");
  });

  test("cancels a reader returned late by an abort-ignoring follow-up setup", async () => {
    const followUpStarted = Promise.withResolvers<void>();
    const releaseFollowUp = Promise.withResolvers<void>();
    const followUpCancelled = Promise.withResolvers<void>();
    let cancelCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_abort_late_followup", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_abort_late_followup"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => {
          followUpStarted.resolve();
          await releaseFollowUp.promise;
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              cancelCalls++;
              followUpCancelled.resolve();
            },
          });
          return { reader: stream.getReader() };
        },
      },
    );
    const reader = client.body!.getReader();
    await followUpStarted.promise;
    const cancelled = reader.cancel();
    releaseFollowUp.resolve();
    await cancelled;
    await followUpCancelled.promise;
    expect(cancelCalls).toBe(1);
  });

  test("does not retry when cancellation races a dropped continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const foreground = new AbortController();
    const followUpStarted = Promise.withResolvers<void>();
    const droppedStarted = Promise.withResolvers<void>();
    const releaseDrop = Promise.withResolvers<void>();
    let followUps = 0;
    let cancelCalls = 0;
    const droppedFollowUp = new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          droppedStarted.resolve();
          await releaseDrop.promise;
          controller.error(new Error("socket reset"));
        },
        cancel() {
          cancelCalls++;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_abort_retry", "gpt-5.6-terra"),
        recallCall(0, { query: "cancel retry" }),
        completed("resp_abort_retry"),
      ]),
      {
        signal: foreground.signal,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("cancel retry"),
          resultText: "memory",
        }),
        runFollowUp: async () => {
          followUps++;
          followUpStarted.resolve();
          return { reader: droppedFollowUp.body!.getReader() };
        },
      },
    );

    const pending = drain(client);
    await followUpStarted.promise;
    await droppedStarted.promise;
    foreground.abort(new DOMException("caller aborted", "AbortError"));
    releaseDrop.resolve();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(followUps).toBe(1);
    expect(cancelCalls).toBe(1);
    expect(droppedFollowUp.body?.locked).toBe(false);
    expect(failures).toEqual([]);
  });

  test("cancellation never waits for non-settling follow-up setup", async () => {
    const followUpStarted = Promise.withResolvers<void>();
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_pending_followup", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_pending_followup"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => {
          followUpStarted.resolve();
          return new Promise<never>(() => {});
        },
      },
    );
    const reader = client.body!.getReader();
    await followUpStarted.promise;
    await expect(
      Promise.race([
        reader.cancel().then(() => "cancelled"),
        new Promise<string>((resolve) =>
          setImmediate(() => resolve("still pending")),
        ),
      ]),
    ).resolves.toBe("cancelled");
  });

  test("foreground timeout settles a non-settling follow-up setup", async () => {
    const followUpStarted = Promise.withResolvers<void>();
    const foreground = new AbortController();
    let callbackSignal: AbortSignal | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_timeout_followup", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_timeout_followup"),
      ]),
      {
        signal: foreground.signal,
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async ({ signal }) => {
          callbackSignal = signal;
          followUpStarted.resolve();
          return new Promise<never>(() => {});
        },
      },
    );
    const pending = drain(client);
    await followUpStarted.promise;
    foreground.abort(new DOMException("foreground timed out", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    expect(callbackSignal?.aborted).toBe(true);
  });

  test.each([1, 10])(
    "foreground abort cancels and unlocks a hostile continuation reader (budget %i)",
    async (maxRecallDepth) => {
      const foreground = new AbortController();
      const continuationStarted = Promise.withResolvers<void>();
      let cancelled = false;
      const continuation = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                created("resp_hostile_continuation", "gpt-5.6-terra"),
              ),
            );
          },
          pull() {
            continuationStarted.resolve();
            return new Promise(() => {});
          },
          cancel() {
            cancelled = true;
            return new Promise<void>(() => {});
          },
        }),
      );
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_hostile_principal", "gpt-5.6-terra"),
          recallCall(0, { query: "architecture" }),
          completed("resp_hostile_principal"),
        ]),
        {
          maxRecallDepth,
          signal: foreground.signal,
          onComplete: () => {},
          onRecall: async () => ({
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          }),
          runFollowUp: async () => ({ reader: continuation.body!.getReader() }),
        },
      );
      const pending = drain(client);
      await continuationStarted.promise;
      foreground.abort(new DOMException("caller aborted", "AbortError"));
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(cancelled).toBe(true);
      expect(continuation.body?.locked).toBe(false);
    },
  );

  test("rejects a chained recall whose arguments never complete", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const malformed = streamFrom([
      created("resp_malformed", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_malformed",
          call_id: "call_malformed",
          name: "lore_recall",
        },
      }),
      incomplete("resp_malformed"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        sseEvent("response.completed", {
          response: {
            id: "resp_first",
            model: "gpt-5.6-terra",
            status: "completed",
            output: [
              {
                type: "function_call",
                id: "fc_0",
                call_id: "call_0",
                name: "lore_recall",
                arguments: JSON.stringify({ query: "architecture" }),
                status: "completed",
              },
            ],
          },
        }),
      ]),
      {
        validation: "public",
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: malformed.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("call_malformed");
    expect(out).not.toContain("response.completed");
    expect(failures).toEqual(["follow_up_incomplete_arguments"]);
  });

  test("rejects malformed completed recall arguments before execution", async () => {
    let executed = false;
    let completedResponse: unknown;
    const protocolFailures: PrincipalProtocolFailureSample[] = [];
    setPrincipalProtocolFailureHook((sample) => protocolFailures.push(sample));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_malformed_args", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_malformed",
            call_id: "call_malformed",
            name: "lore_recall",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_malformed",
          arguments: "{not json",
        }),
        completed("resp_malformed_args"),
      ]),
      {
        onComplete: (response) => {
          completedResponse = response;
        },
        onRecall: async () => {
          executed = true;
          return { anchorText: "", resultText: "" };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(executed).toBe(false);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).toContain("response.failed");
    expect(out).not.toContain('"name":"lore_recall"');
    expect(out).not.toContain("call_malformed");
    expect(JSON.stringify(completedResponse)).not.toContain("recall");
    expect(JSON.stringify(completedResponse)).not.toContain("call_malformed");
    expect(protocolFailures).toContainEqual({
      phase: "accumulate",
      event: "arguments",
      reason: "malformed_recall_json",
    });
  });

  test("lets the model correct invalid strict recall arguments in the same turn", async () => {
    const queries: string[] = [];
    const followUpResults: string[] = [];
    const invalid = {
      query: null,
      scope: null,
      id: null,
      ids: null,
      detailOffset: null,
      detailLimit: null,
    };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_invalid_recall", "gpt-5.6-terra"),
        recallCall(0, invalid),
        completed("resp_invalid_recall"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          queries.push(query);
          return {
            anchorText: buildAnchor(query),
            resultText: "Found the requested context",
          };
        },
        runFollowUp: async ({ resultText }) => {
          followUpResults.push(resultText);
          const response =
            followUpResults.length === 1
              ? streamFrom([
                  created("resp_repaired_recall", "gpt-5.6-terra"),
                  recallCall(
                    0,
                    { query: "architecture" },
                    "fc_corrected",
                    "call_corrected",
                  ),
                  completed("resp_repaired_recall"),
                ])
              : streamFrom([
                  created("resp_repaired_answer", "gpt-5.6-terra"),
                  textItem(0, "recovered answer"),
                  completed("resp_repaired_answer"),
                ]);
          return { reader: response.body!.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(queries).toEqual(["architecture"]);
    expect(followUpResults).toHaveLength(2);
    expect(followUpResults[0]).toContain("Invalid recall arguments");
    expect(output).toContain("recovered answer");
    expect(output).not.toContain('"name":"lore_recall"');
    expect(output).not.toContain("response.failed");
    expect(output).not.toContain('"call_id":"call_0"');
    const terminal = /event: response\.completed\ndata: (.+)/.exec(output);
    const terminalItems = (
      JSON.parse(terminal![1]) as {
        response: { output: Array<{ id: string }> };
      }
    ).response.output;
    const additions = [
      ...output.matchAll(/event: response\.output_item\.added\ndata: (.+)/g),
    ].map(
      (match) =>
        JSON.parse(match[1]) as { output_index: number; item: { id: string } },
    );
    expect(additions).toHaveLength(terminalItems.length);
    for (const addition of additions) {
      expect(terminalItems[addition.output_index]?.id).toBe(addition.item.id);
    }
  });

  test("leaves no orphaned anchor in the next turn after invalid recall", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_invalid_replay", "gpt-5.6-terra"),
        recallCall(0, { query: null, id: null, ids: null }),
        completed("resp_invalid_replay"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          throw new Error("invalid recall should not execute");
        },
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_invalid_replay_answer", "gpt-5.6-terra"),
            textItem(0, "answer after repair"),
            completed("resp_invalid_replay_answer"),
          ]).body!.getReader(),
        }),
      },
    );

    const streamed = await drain(client);
    expect(streamed).not.toContain("lore-recall:");
    const terminal = /event: response\.completed\ndata: (.+)/.exec(streamed);
    expect(terminal).not.toBeNull();
    const output = (
      JSON.parse(terminal![1]) as {
        response: { output: Record<string, unknown>[] };
      }
    ).response.output;
    expect(output).toHaveLength(1);
    expect(output).not.toContainEqual(
      expect.objectContaining({
        type: "function_call",
        name: "lore_recall",
      }),
    );
    const nextRequest = parseOpenAIResponsesRequest(
      {
        model: "gpt-5.6-terra",
        stream: true,
        input: [...output, { role: "user", content: "continue" }],
      },
      {},
    );
    expect(expandRecallMarkers(nextRequest, new Map())).toBe(false);
    expect(JSON.stringify(nextRequest.messages)).not.toContain("lore-recall:");
  });

  test("bounds repeated invalid recalls without executing search", async () => {
    let followUps = 0;
    let searched = false;
    const invalid = { query: null, id: null, ids: null };
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_invalid_loop_first", "gpt-5.6-terra"),
        recallCall(0, invalid, "fc_first", "call_first"),
        completed("resp_invalid_loop_first"),
      ]),
      {
        maxRecallExecutions: 2,
        onComplete: () => {},
        onRecall: async () => {
          searched = true;
          throw new Error("invalid recall should not execute");
        },
        runFollowUp: async () => {
          followUps++;
          const response = streamFrom([
            created(`resp_invalid_loop_${followUps}`, "gpt-5.6-terra"),
            recallCall(
              0,
              invalid,
              `fc_loop_${followUps}`,
              `call_loop_${followUps}`,
            ),
            completed(`resp_invalid_loop_${followUps}`),
          ]);
          return { reader: response.body!.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(searched).toBe(false);
    expect(followUps).toBe(2);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).not.toContain("call_loop_");
  });

  test("lets the model correct an invalid nested recall", async () => {
    const queries: string[] = [];
    const followUpResults: string[] = [];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_valid_first", "gpt-5.6-terra"),
        recallCall(0, { query: "first" }, "fc_first", "call_first"),
        completed("resp_valid_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          queries.push(query);
          return { anchorText: buildAnchor(query), resultText: "results" };
        },
        runFollowUp: async ({ resultText }) => {
          followUpResults.push(resultText);
          const response =
            followUpResults.length === 1
              ? streamFrom([
                  created("resp_invalid_nested", "gpt-5.6-terra"),
                  recallCall(0, { query: "" }, "fc_invalid", "call_invalid"),
                  completed("resp_invalid_nested"),
                ])
              : followUpResults.length === 2
                ? streamFrom([
                    created("resp_corrected_nested", "gpt-5.6-terra"),
                    recallCall(0, { query: "fixed" }, "fc_fixed", "call_fixed"),
                    completed("resp_corrected_nested"),
                  ])
                : streamFrom([
                    created("resp_final_nested", "gpt-5.6-terra"),
                    textItem(0, "nested answer"),
                    completed("resp_final_nested"),
                  ]);
          return { reader: response.body!.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(queries).toEqual(["first", "fixed"]);
    expect(followUpResults[1]).toContain("Invalid recall arguments");
    expect(output).toContain("nested answer");
    expect(output).not.toContain("response.failed");
  });

  test("does not hide an invalid recall beside a visible tool", async () => {
    let recalled = false;
    let followedUp = false;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_mixed_invalid", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_visible_mixed",
            call_id: "call_visible_mixed",
            name: "read",
          },
        }),
        sseEvent("response.function_call_arguments.done", {
          output_index: 0,
          item_id: "fc_visible_mixed",
          arguments: "{}",
        }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_visible_mixed",
            call_id: "call_visible_mixed",
            name: "read",
            arguments: "{}",
          },
        }),
        recallCall(1, { query: "" }, "fc_invalid_mixed", "call_invalid_mixed"),
        completed("resp_mixed_invalid"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalled = true;
          throw new Error("invalid recall should not execute");
        },
        runFollowUp: async () => {
          followedUp = true;
          throw new Error("mixed tools should not run a follow-up");
        },
      },
    );

    const output = await drain(client);
    expect(recalled).toBe(false);
    expect(followedUp).toBe(false);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).not.toContain("call_invalid_mixed");
    expect(output).not.toContain("fc_invalid_mixed");
  });

  test("does not lose an invalid nested recall beside a visible tool", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_mixed_nested_first", "gpt-5.6-terra"),
        recallCall(0, { query: "first" }, "fc_first", "call_first"),
        completed("resp_mixed_nested_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("first"),
          resultText: "first result",
        }),
        runFollowUp: async () => {
          const response = streamFrom([
            created("resp_mixed_nested", "gpt-5.6-terra"),
            sseEvent("response.output_item.added", {
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_read",
                call_id: "call_read",
                name: "read",
              },
            }),
            sseEvent("response.function_call_arguments.done", {
              output_index: 0,
              item_id: "fc_read",
              arguments: "{}",
            }),
            sseEvent("response.output_item.done", {
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_read",
                call_id: "call_read",
                name: "read",
                arguments: "{}",
              },
            }),
            recallCall(1, { query: "" }, "fc_invalid", "call_invalid"),
            completed("resp_mixed_nested"),
          ]);
          return { reader: response.body!.getReader() };
        },
      },
    );

    const output = await drain(client);
    expect(failures).toContain("nested_recall_execution");
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).not.toContain("fc_invalid");
    expect(output).not.toContain("call_invalid");
  });

  test("preserves output order for a nested recall beside an earlier visible tool", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_mixed_order_first", "gpt-5.6-terra"),
        recallCall(0, { query: "first" }),
        completed("resp_mixed_order_first"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "result",
        }),
        runFollowUp: async () => ({
          reader: streamFrom([
            created("resp_mixed_order_next", "gpt-5.6-terra"),
            sseEvent("response.output_item.added", {
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_read_order",
                call_id: "call_read_order",
                name: "",
              },
            }),
            sseEvent("response.function_call_arguments.done", {
              output_index: 0,
              item_id: "fc_read_order",
              arguments: "{}",
            }),
            recallCall(1, { query: "second" }, "fc_second", "call_second"),
            sseEvent("response.output_item.done", {
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_read_order",
                call_id: "call_read_order",
                name: "read",
                arguments: "{}",
              },
            }),
            completed("resp_mixed_order_next"),
          ]).body!.getReader(),
        }),
      },
    );

    const output = await drain(client);
    expect(output).not.toContain("response.failed");
    const terminal = /event: response\.completed\ndata: (.+)/.exec(output);
    const terminalItems = (
      JSON.parse(terminal![1]) as {
        response: { output: Array<{ id: string }> };
      }
    ).response.output;
    const additions = [
      ...output.matchAll(/event: response\.output_item\.added\ndata: (.+)/g),
    ].map(
      (match) =>
        JSON.parse(match[1]) as { output_index: number; item: { id: string } },
    );
    expect(additions.map(({ item }) => item.id)).toContain("fc_read_order");
    expect(additions).toHaveLength(3);
    expect(additions.map(({ output_index }) => output_index)).toEqual([
      0, 1, 2,
    ]);
    for (const addition of additions) {
      expect(terminalItems[addition.output_index]?.id).toBe(addition.item.id);
    }
  });

  test.each([
    [
      "arguments before item declaration",
      sseEvent("response.function_call_arguments.done", {
        output_index: 0,
        arguments: '{"query":"secret"}',
      }),
    ],
    [
      "recall only revealed by item.done",
      sseEvent("response.output_item.done", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_late",
          call_id: "call_late",
          name: "lore_recall",
          arguments: '{"query":"secret"}',
          status: "completed",
        },
      }),
    ],
    [
      "recall item without output index",
      sseEvent("response.output_item.added", {
        item: {
          type: "function_call",
          id: "fc_no_index",
          call_id: "call_no_index",
          name: "lore_recall",
        },
      }),
    ],
    [
      "item identity changes at done",
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: "msg_changed", role: "assistant" },
      }) +
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_changed",
            call_id: "call_changed",
            name: "lore_recall",
            arguments: '{"query":"secret"}',
          },
        }),
    ],
    [
      "function call omits its name at declaration",
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_hidden",
          call_id: "call_hidden",
        },
      }) +
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_hidden",
            call_id: "call_hidden",
            name: "lore_recall",
          },
        }),
    ],
  ])("fails closed for malformed event ordering: %s", async (_name, event) => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_order", "gpt-5.6-terra"),
        event,
        completed("resp_order"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          throw new Error("should not execute");
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("response.failed");
    expect(out).not.toContain('"name":"lore_recall"');
    expect(out).not.toContain("secret");
  });

  test("aborts an in-flight recall callback when the client disconnects", async () => {
    let callbackSignal: AbortSignal | undefined;
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let settledResolve: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_abort_recall", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_abort_recall"),
      ]),
      {
        onComplete: () => {},
        onRecall: ({ signal }) => {
          callbackSignal = signal;
          startedResolve?.();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                settledResolve?.();
                reject(signal.reason);
              },
              { once: true },
            );
          });
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const reader = client.body!.getReader();
    await started;
    await reader.cancel();
    await settled;
    expect(callbackSignal?.aborted).toBe(true);
  });

  test("aborts in-flight follow-up setup when the client disconnects", async () => {
    let callbackSignal: AbortSignal | undefined;
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let settledResolve: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_abort_followup", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_abort_followup"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: ({ signal }) => {
          callbackSignal = signal;
          startedResolve?.();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                settledResolve?.();
                reject(signal.reason);
              },
              { once: true },
            );
          });
        },
      },
    );

    const reader = client.body!.getReader();
    await started;
    await reader.cancel();
    await settled;
    expect(callbackSignal?.aborted).toBe(true);
  });

  test.each([
    ['{"query":"x","scope":42}', "scope_type"],
    ['{"query":"x","extra":true}', "unknown_property"],
    ['{"query":42}', "query_type"],
    [
      JSON.stringify({ query: "x".repeat(MAX_RECALL_QUERY_CHARS + 1) }),
      "query_length",
    ],
    ['{"query":"bad\\u0001query"}', "query_length"],
    ['{"query":"foo…bar"}', "query_length"],
    ['{"query":"x","id":42}', "id_type"],
  ])(
    "returns a repair result for invalid recall arguments %s",
    async (argumentsJSON, issue) => {
      let executed = false;
      let followUpResult = "";
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_strict_args", "gpt-5.6-terra"),
          sseEvent("response.output_item.added", {
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_strict",
              call_id: "call_strict",
              name: "lore_recall",
            },
          }),
          sseEvent("response.function_call_arguments.done", {
            output_index: 0,
            item_id: "fc_strict",
            arguments: argumentsJSON,
          }),
          sseEvent("response.output_item.done", {
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_strict",
              call_id: "call_strict",
              name: "lore_recall",
              arguments: argumentsJSON,
              status: "completed",
            },
          }),
          completed("resp_strict_args"),
        ]),
        {
          onComplete: () => {},
          onRecall: async () => {
            executed = true;
            return { anchorText: "", resultText: "" };
          },
          runFollowUp: async ({ resultText }) => {
            followUpResult = resultText;
            return {
              reader: streamFrom([
                created("resp_strict_repaired", "gpt-5.6-terra"),
                textItem(0, "corrected answer"),
                completed("resp_strict_repaired"),
              ]).body!.getReader(),
            };
          },
        },
      );

      const out = await drain(client);
      expect(executed).toBe(false);
      expect(followUpResult).toContain(`Invalid recall arguments (${issue})`);
      expect(out).toContain("corrected answer");
      expect(out).not.toContain(PUBLIC_RECALL_ERROR);
      expect(out).not.toContain('"name":"lore_recall"');
    },
  );

  test.each([
    {
      mode: "query",
      args: {
        query: "architecture",
        scope: null,
        id: null,
        ids: null,
        detailOffset: null,
        detailLimit: null,
      },
      expected: {
        query: "architecture",
        scope: undefined,
        id: undefined,
        ids: undefined,
        detailOffset: undefined,
        detailLimit: undefined,
      },
    },
    {
      mode: "single-id detail",
      args: {
        query: null,
        scope: null,
        id: "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6c",
        ids: null,
        detailOffset: 10,
        detailLimit: 20,
      },
      expected: {
        query: "",
        scope: undefined,
        id: "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6c",
        ids: undefined,
        detailOffset: 10,
        detailLimit: 20,
      },
    },
    {
      mode: "batch-id",
      args: {
        query: null,
        scope: null,
        id: null,
        ids: [
          "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6c",
          "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6d",
        ],
        detailOffset: null,
        detailLimit: null,
      },
      expected: {
        query: "",
        scope: undefined,
        id: undefined,
        ids: [
          "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6c",
          "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6d",
        ],
        detailOffset: undefined,
        detailLimit: undefined,
      },
    },
  ])(
    "accepts nullable strict $mode recall arguments",
    async ({ args, expected }) => {
      let seen:
        | {
            query: string;
            scope?: string;
            id?: string;
            ids?: string[];
            detailOffset?: number;
            detailLimit?: number;
          }
        | undefined;
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_nullable_args", "gpt-5.6-terra"),
          recallCall(0, args),
          completed("resp_nullable_args"),
        ]),
        {
          onComplete: () => {},
          onRecall: async ({
            query,
            scope,
            id,
            ids,
            detailOffset,
            detailLimit,
          }) => {
            seen = { query, scope, id, ids, detailOffset, detailLimit };
            return {
              anchorText: buildAnchor(query || "detail"),
              resultText: "results",
            };
          },
          runFollowUp: async () => {
            const response = streamFrom([
              created("resp_nullable_followup", "gpt-5.6-terra"),
              textItem(0, "answer"),
              completed("resp_nullable_followup"),
            ]);
            if (!response.body) throw new Error("missing follow-up body");
            return { reader: response.body.getReader() };
          },
        },
      );

      const out = await drain(client);
      expect(seen).toEqual(expected);
      expect(out).toContain("answer");
    },
  );

  test("holds no-index continuation events after chained recall detection", async () => {
    const malformed = streamFrom([
      created("resp_malformed", "gpt-5.6-terra"),
      sseEvent("response.output_item.added", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_malformed",
          call_id: "call_malformed",
          name: "lore_recall",
        },
      }),
      sseEvent("response.custom", { secret: "must-not-leak" }),
      completed("resp_malformed"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: malformed.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out).not.toContain("must-not-leak");
    expect(out).toContain(PUBLIC_RECALL_ERROR);
  });

  test("recall-only: fails the response when the continuation fails", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    const errors: string[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_failure"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "architecture results",
        }),
        runFollowUp: async () => {
          throw new Error("follow-up unavailable");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("response.failed");
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("follow-up unavailable");
    expect(out).not.toContain("lore-recall");
    expect(out).not.toContain("Searching");
    expect(out).not.toContain("response.completed");
    expect(failures).toEqual(["follow_up_setup"]);
    expect(errors).toEqual([
      "recall follow-up stream failed category=follow_up_setup",
      "openai-responses recall-aware stream failed category=follow_up_setup",
    ]);
    expect(errors.join("\n")).not.toContain("follow-up unavailable");
  });

  test("classifies recall execution failure without exposing callback details", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_recall_execution_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "private query" }),
        completed("resp_recall_execution_failure"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          throw new Error("private callback failure");
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("private callback failure");
    expect(out).not.toContain("private query");
    expect(failures).toEqual(["recall_execution"]);
  });

  test("recall-only: never converts a failed continuation into completed", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const failedFollowUp = streamFrom([
      created("resp_followup_failure", "gpt-5.6-terra"),
      textItem(0, "partial answer"),
      sseEvent("response.failed", {
        response: {
          id: "resp_followup_failure",
          model: "gpt-5.6-terra",
          status: "failed",
          usage: { input_tokens: 1_000, output_tokens: 100 },
          error: { message: "provider failed" },
        },
      }),
    ]);
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_failure"),
      ]),
      {
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "architecture results",
        }),
        runFollowUp: async () => ({
          reader: failedFollowUp.body!.getReader(),
        }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("response.failed");
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("recall follow-up returned response.failed");
    expect(out).not.toContain("lore-recall");
    expect(out).not.toContain("partial answer");
    expect(JSON.stringify(completedResponse)).not.toContain("partial answer");
    expect(completedResponse?.usage).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 100,
    });
    expect(successful).toBe(false);
    expect(out).not.toContain("response.completed");
    expect(failures).toEqual(["follow_up_failed"]);
  });

  test("redacts a done-only failed Codex recall in a continuation", async () => {
    const privateArguments = JSON.stringify({
      query: "private done-only continuation query",
    });
    const followUp = streamFrom([
      created("resp_done_only_failed_followup", "gpt-5.6-terra"),
      sseEvent("response.output_item.done", {
        item: {
          type: "function_call",
          id: "fc_done_only_failed_followup",
          call_id: "call_done_only_failed_followup",
          name: "lore_recall",
          arguments: privateArguments,
          status: "failed",
        },
      }),
    ]);
    let completedResponse: GatewayResponse | undefined;
    let successful: boolean | undefined;
    let recallCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_done_only_failed_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "principal query" }),
        completed("resp_done_only_failed_principal"),
      ]),
      {
        validation: "codex",
        onComplete: (response, didSucceed) => {
          completedResponse = response;
          successful = didSucceed;
        },
        onRecall: async () => {
          recallCalls++;
          return {
            anchorText: buildAnchor("principal query"),
            resultText: "result",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const output = await drain(client);
    const completedJSON = JSON.stringify(completedResponse);
    expect(output.match(/^event: response\.failed$/gm)).toHaveLength(1);
    expect(output).toContain(PUBLIC_RECALL_ERROR);
    expect(output).not.toContain("response.completed");
    expect(output).not.toContain("private done-only continuation query");
    expect(output).not.toContain("fc_done_only_failed_followup");
    expect(output).not.toContain("call_done_only_failed_followup");
    expect(completedJSON).not.toContain("private done-only continuation query");
    expect(completedJSON).not.toContain("fc_done_only_failed_followup");
    expect(completedJSON).not.toContain("call_done_only_failed_followup");
    expect(recallCalls).toBe(1);
    expect(successful).toBe(false);
  });

  test("recall continuation diagnostics never alter the fixed public failure", async () => {
    setRecallContinuationFailureHook(() => {
      throw new Error("private telemetry failure");
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_diagnostic_failure", "gpt-5.6-terra"),
        recallCall(0, { query: "private query" }),
        completed("resp_diagnostic_failure"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("private query"),
          resultText: "private result",
        }),
        runFollowUp: async () => {
          throw new Error("private provider failure");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("private telemetry failure");
    expect(out).not.toContain("private provider failure");
    expect(out).not.toContain("private query");
    expect(out).not.toContain("private result");
  });

  test.each(["failed", "cancelled"])(
    "treats response.done with %s status as a failed continuation",
    async (status) => {
      const followUp = streamFrom([
        created("resp_followup", "gpt-5.6-terra"),
        textItem(0, "partial"),
        doneWithStatus("resp_followup", status),
      ]);
      const client = streamResponsesRecallAware(
        streamFrom([
          created("resp_first", "gpt-5.6-terra"),
          recallCall(0, { query: "architecture" }),
          completed("resp_first"),
        ]),
        {
          onComplete: () => {},
          onRecall: async () => ({
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          }),
          runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
        },
      );

      const out = await drain(client);
      expect(out.match(/^event: response\.failed$/gm)).toHaveLength(1);
      expect(out).not.toContain('"type":"response.completed"');
    },
  );

  test("merges continuation cache usage into onComplete", async () => {
    let usage: unknown;
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      textItem(0, "answer"),
      completed("resp_followup", {
        input_tokens: 20,
        output_tokens: 5,
        input_tokens_details: {
          cached_tokens: 7,
          cache_write_tokens: 3,
        },
      }),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (response) => {
          usage = response.usage;
        },
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 3,
    });
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { usage?: Record<string, unknown> } };
    expect(terminal.response?.usage).toEqual({
      input_tokens: 20,
      output_tokens: 5,
      total_tokens: 25,
      input_tokens_details: {
        cached_tokens: 7,
        cache_write_tokens: 3,
      },
    });
  });

  test("preserves response.incomplete from the continuation", async () => {
    const outcomes: boolean[] = [];
    let commits = 0;
    let rollbacks = 0;
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      textItem(0, "partial"),
      incomplete("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (_response, successful) => outcomes.push(successful),
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
          commit: () => commits++,
          rollback: () => rollbacks++,
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out.match(/^event: response\.incomplete$/gm)).toHaveLength(1);
    expect(out.match(/^event: response\.completed$/gm) ?? []).toHaveLength(0);
    expect(outcomes).toEqual([false]);
    expect(commits).toBe(0);
    expect(rollbacks).toBe(1);
  });

  test("never executes recall from an incomplete principal", async () => {
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_incomplete_principal_recall", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        incomplete("resp_incomplete_principal_recall"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => {
          recalls++;
          return {
            anchorText: buildAnchor("architecture"),
            resultText: "results",
          };
        },
        runFollowUp: async () => {
          throw new Error("should not run");
        },
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(0);
  });

  test("never executes a chained recall from an incomplete continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const followUp = streamFrom([
      created("resp_incomplete_recall", "gpt-5.6-terra"),
      recallCall(0, { query: "detail" }),
      incomplete("resp_incomplete_recall"),
    ]);
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_incomplete_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_incomplete_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return {
            anchorText: buildAnchor(query),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );
    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(1);
    expect(failures).toEqual(["follow_up_protocol"]);
  });

  test("classifies a completed chained recall from a valid incomplete continuation", async () => {
    const failures: RecallContinuationFailureCategory[] = [];
    setRecallContinuationFailureHook((category) => failures.push(category));
    const args = JSON.stringify({ query: "detail" });
    const followUp = streamFrom([
      created("resp_valid_incomplete_recall", "gpt-5.6-terra"),
      recallCall(0, { query: "detail" }, "fc_nested", "call_nested"),
      sseEvent("response.incomplete", {
        response: {
          id: "resp_valid_incomplete_recall",
          model: "gpt-5.6-terra",
          status: "incomplete",
          output: [
            {
              type: "function_call",
              id: "fc_nested",
              call_id: "call_nested",
              name: "lore_recall",
              arguments: args,
              status: "completed",
            },
          ],
        },
      }),
    ]);
    let recalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_valid_incomplete_principal", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_valid_incomplete_principal"),
      ]),
      {
        onComplete: () => {},
        onRecall: async ({ query }) => {
          recalls++;
          return {
            anchorText: buildAnchor(query),
            resultText: "results",
          };
        },
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    expect(await drain(client)).toContain(PUBLIC_RECALL_ERROR);
    expect(recalls).toBe(1);
    expect(failures).toEqual(["nested_recall_incomplete"]);
  });

  test("maps response.done with incomplete status to response.incomplete", async () => {
    const outcomes: boolean[] = [];
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      textItem(0, "partial"),
      doneIncomplete("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_first", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_first"),
      ]),
      {
        onComplete: (_response, successful) => outcomes.push(successful),
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async () => ({ reader: followUp.body!.getReader() }),
      },
    );

    const out = await drain(client);
    expect(out.match(/^event: response\.incomplete$/gm)).toHaveLength(1);
    expect(out).not.toContain('"type":"response.completed"');
    expect(outcomes).toEqual([false]);
  });

  test("retains reasoning items in the rebuilt terminal", async () => {
    const followUp = streamFrom([
      created("resp_followup", "gpt-5.6-terra"),
      textItem(0, "answer"),
      completed("resp_followup"),
    ]);
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_reasoning", "gpt-5.6-terra"),
        sseEvent("response.output_item.added", {
          output_index: 0,
          item: { type: "reasoning", id: "rs_0", summary: [] },
        }),
        ...reasoningSummaryEvents(0, "rs_0", ["reasoned"]),
        recallCall(1, { query: "architecture" }),
        sseEvent("response.output_item.done", {
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_0",
            summary: [{ type: "summary_text", text: "reasoned" }],
          },
        }),
        completed("resp_reasoning"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: buildAnchor("architecture"),
          resultText: "results",
        }),
        runFollowUp: async ({ acc }) => {
          expect(acc.rawOutputItems).toContainEqual(
            expect.objectContaining({
              id: "rs_0",
              type: "reasoning",
            }),
          );
          return { reader: followUp.body!.getReader() };
        },
      },
    );

    const out = await drain(client);
    const terminal = JSON.parse(
      /event: response\.completed\ndata: (.+)/.exec(out)?.[1] ?? "{}",
    ) as { response?: { output?: Array<{ id?: string; type?: string }> } };
    expect(terminal.response?.output).toContainEqual(
      expect.objectContaining({ id: "rs_0", type: "reasoning" }),
    );
  });

  test("emits response.failed when upstream closes without a terminal event", async () => {
    const errors: string[] = [];
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: () => {},
    });
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_eof", "gpt-5.6-terra"),
        textItem(0, "partial"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );

    const out = await drain(client);
    expect(out).toContain("response.failed");
    expect(out).toContain(PUBLIC_GATEWAY_ERROR);
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("ended without a terminal event");
    expect(errors).toEqual([
      "openai-responses recall-aware stream failed category=principal_missing_terminal",
    ]);
  });

  test("does NOT emit a second response.completed when the follow-up has none and no recall", async () => {
    // A normal turn with no recall should pass through untouched.
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_none", "gpt-5.6-terra"),
        textItem(0, "plain response"),
        completed("resp_none"),
      ]),
      {
        onComplete: () => {},
        onRecall: async () => ({ anchorText: "", resultText: "" }),
        runFollowUp: async () => {
          throw new Error("should not be called");
        },
      },
    );
    const out = await drain(client);
    expect(out.match(/^event: response\.completed$/gm)).toHaveLength(1);
    expect(out).not.toContain("response.failed");
    expect(out).not.toContain("lore_marker");
  });

  test("synthesizes a response after an accepted recall continuation fails", async () => {
    let commits = 0;
    let rollbacks = 0;
    let recoveryCalls = 0;
    const completions: Array<{
      response: GatewayResponse;
      successful: boolean;
    }> = [];
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_recovery_principal", "gpt-5.6-terra"),
        sseEvent("codex.rate_limits", { plan_type: "principal_plan" }),
        recallCall(0, { query: "architecture" }),
        completed("resp_recovery_principal"),
      ]),
      {
        onComplete: (response, successful) => {
          completions.push({ response, successful });
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "private recall result",
          commit: () => commits++,
          rollback: () => rollbacks++,
        }),
        runFollowUp: async () => {
          throw new Error("follow-up unavailable");
        },
        runRecovery: async () => {
          recoveryCalls++;
          return {
            id: "resp_recovered_synthesis",
            model: "gpt-5.6-terra",
            content: [{ type: "text" as const, text: "recovered answer" }],
            rawOutputItems: [],
            stopReason: "end_turn",
            usage: { inputTokens: 5, outputTokens: 3 },
            codexRateLimits: [
              { type: "codex.rate_limits", plan_type: "recovery_plan" },
            ],
          };
        },
      },
    );

    const out = await drain(client);
    expect(recoveryCalls).toBe(1);
    expect(out).toContain("recovered answer");
    expect(out).toContain("response.completed");
    expect(out).not.toContain("response.failed");
    expect(out).not.toContain(PUBLIC_RECALL_ERROR);
    expect(out).not.toContain("private recall result");
    expect(out).not.toContain("lore-recall");
    expect(completions).toHaveLength(1);
    expect(completions[0]?.successful).toBe(true);
    expect(commits).toBe(1);
    expect(rollbacks).toBe(0);
  });

  test("accepts a statusless Codex recovery message", async () => {
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_statusless_recovery", "gpt-5.6-terra"),
        recallCall(0, { query: "architecture" }),
        completed("resp_statusless_recovery"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "anchor",
          resultText: "results",
        }),
        runFollowUp: async () => {
          throw new Error("follow-up unavailable");
        },
        runRecovery: async () => ({
          id: "resp_statusless_recovery_result",
          model: "gpt-5.6-terra",
          content: [],
          rawOutputItems: [
            {
              type: "message",
              id: "msg_statusless_recovery",
              role: "assistant",
              content: [{ type: "output_text", text: "Done" }],
            },
          ],
          stopReason: "end_turn",
        }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("Done");
    expect(out).not.toContain("response.failed");
  });

  test("recovers after hidden recall output follows a sparse visible index", async () => {
    let recoveryCalls = 0;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_sparse_recovery", "gpt-5.6-terra"),
        textItem(7, "visible before recall", "msg_sparse_visible"),
        recallCall(9, { query: "architecture" }),
        completed("resp_sparse_recovery"),
      ]),
      {
        validation: "codex",
        onComplete: () => {},
        onRecall: async () => ({
          anchorText: "anchor",
          resultText: "results",
        }),
        runFollowUp: async () => {
          throw new Error("follow-up unavailable");
        },
        runRecovery: async () => {
          recoveryCalls++;
          return {
            id: "resp_sparse_recovery_result",
            model: "gpt-5.6-terra",
            content: [{ type: "text" as const, text: "recovered" }],
            stopReason: "end_turn",
          };
        },
      },
    );

    const out = await drain(client);
    expect(recoveryCalls).toBe(1);
    expect(out).toContain("visible before recall");
    expect(out).toContain("recovered");
    expect(out).not.toContain("response.failed");

    const frames = out
      .trim()
      .split("\n\n")
      .map((frame) => {
        const event = frame.match(/^event: (.+)$/m)?.[1];
        const data = frame.match(/^data: (.+)$/m)?.[1];
        return {
          event,
          data: data === undefined ? undefined : JSON.parse(data),
        };
      });
    const outputItemEvents = frames.filter(
      ({ event }) =>
        event === "response.output_item.added" ||
        event === "response.output_item.done",
    );
    expect(outputItemEvents.map(({ data }) => data?.output_index)).toEqual([
      0, 0, 1, 1,
    ]);
    const terminal = frames.find(({ event }) => event === "response.completed");
    expect(terminal?.data?.response?.output).toHaveLength(2);
    expect(terminal?.data?.response?.output[0]).toMatchObject({
      id: "msg_sparse_visible",
    });
    expect(terminal?.data?.response?.output[1]?.content?.[0]).toMatchObject({
      text: "recovered",
    });
  });

  test("keeps private recovery reasoning out of the client projection", async () => {
    let completedResponse: GatewayResponse | undefined;
    const client = streamResponsesRecallAware(
      streamFrom([
        created("resp_recovery_refusal", "gpt-5.6-terra"),
        recallCall(0, { query: "private refusal query" }),
        completed("resp_recovery_refusal"),
      ]),
      {
        onComplete: (response, successful) => {
          expect(successful).toBe(true);
          completedResponse = response;
        },
        onRecall: async ({ query }) => ({
          anchorText: buildAnchor(query),
          resultText: "private refusal result",
        }),
        runFollowUp: async () => {
          throw new Error("follow-up unavailable");
        },
        runRecovery: async () => ({
          id: "resp_raw_recovery_refusal",
          model: "gpt-5.6-terra",
          content: [],
          rawOutputItems: [
            {
              type: "reasoning",
              id: "rs_recovery_refusal",
              status: "completed",
              summary: [
                { type: "summary_text", text: "private recovery reasoning" },
              ],
            },
            {
              type: "message",
              id: "msg_recovery_refusal",
              role: "assistant",
              status: "completed",
              content: [{ type: "refusal", refusal: "cannot comply" }],
            },
          ],
          stopReason: "end_turn",
        }),
      },
    );

    const out = await drain(client);
    expect(out).toContain("cannot comply");
    expect(out).not.toContain("private refusal query");
    expect(out).not.toContain("private refusal result");
    expect(out).not.toContain("resp_raw_recovery_refusal");
    expect(out).not.toContain("rs_recovery_refusal");
    expect(out).not.toContain("msg_recovery_refusal");
    expect(JSON.stringify(completedResponse)).not.toContain(
      "resp_raw_recovery_refusal",
    );
    expect(JSON.stringify(completedResponse)).not.toContain(
      "rs_recovery_refusal",
    );
    expect(JSON.stringify(completedResponse)).not.toContain(
      "msg_recovery_refusal",
    );
  });
});

/** Minimal marker builder (mirrors buildRecallMarker's shape). */
function buildAnchor(query: string): string {
  return `<!-- lore-recall:${query.replaceAll(" ", "-")} -->`;
}
