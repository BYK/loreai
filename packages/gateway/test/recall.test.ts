/**
 * Unit tests for gateway recall interception helpers.
 *
 * Tests the pure functions in recall.ts:
 *  - Tool definition
 *  - Detection helpers (findRecallToolUse, hasRecallToolUse, hasOtherToolUse)
 *  - Follow-up request builder
 *  - Pending recall injection
 *  - Response stripping
 */
import { describe, test, expect, vi } from "vitest";
import { log, RECALL_TOOL_INPUT_SCHEMA } from "@loreai/core";
import {
  LORE_COMMIT_REMINDER,
  accumulateOpenAINonStreamJSON,
  accumulateResponsesNonStreamJSON,
  loreMessagesToGateway,
  removeOrphanedToolResults,
  responsesProvenanceContent,
  responsesProvenanceByMessageId,
  responsesAnchorContext,
  shouldRejectUnusableRecallContinuation,
} from "../src/pipeline";
import {
  isUsableRecallContinuation,
  RECALL_GATEWAY_TOOL,
  RECALL_TOOL_NAME,
  MAX_RECALL_DEPTH,
  findRecallToolUse,
  hasRecallToolUse,
  hasOtherToolUse,
  clientHasRecallTool,
  markNativeRecallTool,
  appendNativeRecallToolReminder,
  hasGatewayRecallTool,
  shouldEnableRecallMarkerReplay,
  buildRecallFollowUpRequest,
  buildRecallRecoveryRequest,
  runRecallFollowUpStreaming,
  runRecallFollowUpJSON,
  runRecallFollowUpStreamAccumulated,
  runRecallRecovery,
  type RecallFollowUpCtx,
  buildRecallMarker,
  buildAnchoredRecallMarker,
  buildRecallAnchor,
  parseRecallAnchor,
  recallAnchorContext,
  parseRecallMarker,
  parseRecallAnchorFromText,
  isRecallMarker,
  scopeToLabel,
  labelToScope,
  recallStoreKey,
  expandRecallMarkers,
  cleanupRecallStore,
  replaceRecallWithMarker,
  serializeRecallStore,
  deserializeRecallStore,
  addRecallStoreEntry,
  MAX_RECALL_STORE_ENTRIES,
  MAX_RECALL_STORE_BYTES,
  executeRecall,
} from "../src/recall";
import {
  PreparationTiming,
  prepareSemanticMessages,
} from "../src/semantic-preparation";
import { MAX_RECALL_ID_CHARS, MAX_RECALL_QUERY_CHARS } from "@loreai/core";
import {
  buildOpenAIResponsesUpstreamRequest,
  parseOpenAIResponsesRequest,
} from "../src/translate/openai-responses";
import {
  buildOpenAIUpstreamRequest,
  parseOpenAIRequest,
} from "../src/translate/openai";
import {
  gatewayMessagesToLore,
  resolveToolResults,
} from "../src/temporal-adapter";
import type {
  GatewayContentBlock,
  GatewayResponse,
  GatewayMessage,
  GatewayRequest,
  GatewayTool,
  GatewayToolUseBlock,
  RecallStore,
  StoredRecall,
} from "../src/translate/types";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeResponse(
  content: GatewayResponse["content"],
  stopReason = "end_turn",
): GatewayResponse {
  return {
    id: "msg_test",
    model: "claude-sonnet-4-20250514",
    content,
    stopReason,
    usage: { inputTokens: 100, outputTokens: 50 },
  };
}

function makeRequest(
  messages: GatewayRequest["messages"] = [],
  tools: GatewayRequest["tools"] = [],
): GatewayRequest {
  return {
    protocol: "anthropic",
    model: "claude-sonnet-4-20250514",
    system: "test system",
    messages,
    tools,
    stream: true,
    maxTokens: 1024,
    metadata: {},
    rawHeaders: {},
  };
}

function makeRecallToolUse(
  query = "test query",
  scope = "all",
  id = "toolu_recall_1",
): GatewayToolUseBlock {
  return {
    type: "tool_use",
    id,
    name: RECALL_TOOL_NAME,
    input: { query, scope },
  };
}

function makeStoredRecall(overrides: Partial<StoredRecall> = {}): StoredRecall {
  return {
    toolUseId: "toolu_recall_1",
    input: { query: "test query", scope: "all" },
    position: 1,
    result: "## Recall Results\n* some result",
    anchorContextId: "0".repeat(64),
    ...overrides,
  };
}

function bindCanonicalAnchors(req: GatewayRequest, store: RecallStore): void {
  for (let i = 0; i < req.messages.length; i++) {
    const message = req.messages[i];
    if (message.role !== "assistant") continue;
    for (let j = 0; j < message.content.length; j++) {
      const block = message.content[j];
      if (block.type !== "text") continue;
      const anchorId = parseRecallAnchor(block.text);
      if (!anchorId) continue;
      const stored = store.get(`anchor:${anchorId}`);
      if (stored) {
        stored.anchorContextId = recallAnchorContext(
          req.messages,
          i,
          message.content.slice(0, j),
        );
      }
    }
  }
}

function bindReplayEntries(req: GatewayRequest, store: RecallStore): void {
  for (let i = 0; i < req.messages.length; i++) {
    const message = req.messages[i];
    if (message.role !== "assistant") continue;
    for (let j = 0; j < message.content.length; j++) {
      const block = message.content[j];
      if (block.type !== "text") continue;
      const anchorId = parseRecallAnchor(block.text);
      const marker = parseRecallMarker(block.text);
      const key = anchorId
        ? `anchor:${anchorId}`
        : marker
          ? recallStoreKey(marker.query, marker.scope, marker.id)
          : undefined;
      const stored = key ? store.get(key) : undefined;
      if (stored) {
        stored.anchorContextId = recallAnchorContext(
          req.messages,
          i,
          message.content.slice(0, j),
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

describe("RECALL_GATEWAY_TOOL", () => {
  test("has correct name and schema", () => {
    expect(RECALL_GATEWAY_TOOL.name).toBe(RECALL_TOOL_NAME);
    expect(RECALL_GATEWAY_TOOL.description).toBeTruthy();
    const schema = RECALL_GATEWAY_TOOL.inputSchema;
    expect(schema.type).toBe("object");
    const props = schema.properties as Record<string, unknown>;
    expect(props).toHaveProperty("query");
    expect(props).toHaveProperty("scope");
    expect(props).toHaveProperty("id");
    expect(props).toHaveProperty("ids");
    expect(props).toHaveProperty("detailOffset");
    expect(props).toHaveProperty("detailLimit");
    // Root combinators are rejected upstream (Copilot Gemini: 400
    // invalid_request_body); recall input is validated at execution instead.
    for (const keyword of ["anyOf", "oneOf", "allOf", "not", "if"]) {
      expect(schema).not.toHaveProperty(keyword);
    }
    expect(schema).not.toHaveProperty("required");
    expect(schema.additionalProperties).toBe(false);
  });

  test("instructs resolving named references via recall before exploring", () => {
    // Recall-first directive: the agent must resolve a named project/repo/
    // person/service reference against memory before filesystem exploration.
    expect(RECALL_GATEWAY_TOOL.description).toContain(
      "before searching the filesystem",
    );
  });
});

describe("executeRecall malformed input", () => {
  test.each([
    null,
    [],
    "query",
    { query: null },
    { query: "ok", scope: "invalid" },
    { query: "ok", limit: 0 },
    { query: "ok", limit: 1.5 },
    { ids: [] },
    { id: `k:${"x".repeat(MAX_RECALL_ID_CHARS)}` },
    { ids: [`k:${"x".repeat(MAX_RECALL_ID_CHARS)}`] },
    { id: "k:one", ids: ["k:two"] },
    { ids: ["k:one"], detailLimit: 10 },
    { query: "ok", unknown: true },
  ])("returns the safe failure result for %#", async (input) => {
    const result = await executeRecall(
      {
        type: "tool_use",
        id: "recall-malformed",
        name: RECALL_TOOL_NAME,
        input,
      },
      process.cwd(),
      "malformed-input",
    );
    expect(result.result).toBe(
      "Recall search failed. The memory system encountered an error.",
    );
    expect(result.valid).toBe(false);
    expect(result.input).toEqual({
      query: "",
      scope: undefined,
      id: undefined,
      ids: undefined,
      detailOffset: undefined,
      detailLimit: undefined,
    });
  });

  test('OpenAI arguments "null" reaches the same safe failure path', async () => {
    const parsed = accumulateOpenAINonStreamJSON({
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            tool_calls: [
              {
                id: "call-null",
                function: { name: RECALL_TOOL_NAME, arguments: "null" },
              },
            ],
          },
        },
      ],
    });
    const block = parsed.content[0];
    if (block?.type !== "tool_use") throw new Error("missing recall tool use");
    const result = await executeRecall(
      block,
      process.cwd(),
      "openai-null-input",
    );
    expect(result.result).toBe(
      "Recall search failed. The memory system encountered an error.",
    );
    expect(result.valid).toBe(false);
  });

  test("logs malformed recall input through a fixed error envelope", async () => {
    const errors: string[] = [];
    const captured: Error[] = [];
    const sentinel = "private recall query\nprovider diagnostic";
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
      captureException: (error) => {
        if (error instanceof Error) captured.push(error);
      },
    });

    try {
      await executeRecall(
        {
          type: "tool_use",
          id: "recall-private-log",
          name: RECALL_TOOL_NAME,
          input: { [sentinel]: true },
        },
        process.cwd(),
        "private-log-input",
      );
      expect(errors).toEqual(["gateway recall execution failed"]);
      expect(captured).toHaveLength(1);
      expect(captured[0]?.name).toBe("RecallExecutionError");
      expect(captured[0]?.message).toBe("gateway recall execution failed");
      expect(`${captured[0]?.message}\n${captured[0]?.stack}`).not.toContain(
        sentinel,
      );
    } finally {
      log.registerSink({
        info: () => {},
        warn: () => {},
        error: () => {},
        captureException: () => {},
      });
    }
  });

  test("does not let a throwing log sink change malformed recall handling", async () => {
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: () => {
        throw new Error("diagnostic sink failed");
      },
      captureException: () => {
        throw new Error("diagnostic capture failed");
      },
    });

    try {
      await expect(
        executeRecall(
          {
            type: "tool_use",
            id: "recall-throwing-log-sink",
            name: RECALL_TOOL_NAME,
            input: { unknown: true },
          },
          process.cwd(),
          "throwing-log-sink",
        ),
      ).resolves.toMatchObject({
        result: "Recall search failed. The memory system encountered an error.",
        valid: false,
      });
    } finally {
      log.registerSink({
        info: () => {},
        warn: () => {},
        error: () => {},
        captureException: () => {},
      });
    }
  });

  test("does not let a throwing log sink change recall execution failures", async () => {
    const core = await import("@loreai/core");
    const runRecall = vi
      .spyOn(core, "runRecallWithMetadata")
      .mockRejectedValueOnce(new Error("search failed"));
    log.registerSink({
      info: () => {},
      warn: () => {},
      error: () => {
        throw new Error("diagnostic sink failed");
      },
      captureException: () => {
        throw new Error("diagnostic capture failed");
      },
    });

    try {
      await expect(
        executeRecall(
          {
            type: "tool_use",
            id: "recall-throwing-execution-log-sink",
            name: RECALL_TOOL_NAME,
            input: { query: "valid query" },
          },
          process.cwd(),
          "throwing-execution-log-sink",
        ),
      ).resolves.toMatchObject({
        result: "Recall search failed. The memory system encountered an error.",
        valid: false,
      });
    } finally {
      runRecall.mockRestore();
      log.registerSink({
        info: () => {},
        warn: () => {},
        error: () => {},
        captureException: () => {},
      });
    }
  });
});

describe("LORE_COMMIT_REMINDER", () => {
  test("instructs `git add .lore.md` as a concrete pre-commit step", () => {
    expect(LORE_COMMIT_REMINDER).toContain("git add .lore.md");
  });

  test("explicitly forbids `git stash` on .lore.md", () => {
    expect(LORE_COMMIT_REMINDER).toContain("NEVER `git stash` `.lore.md`");
  });

  test("clarifies that background changes must also be committed", () => {
    expect(LORE_COMMIT_REMINDER).toContain("changes you did NOT make");
  });

  test("does not contain the old soft wording (regression guard)", () => {
    expect(LORE_COMMIT_REMINDER).not.toContain("always check if .lore.md");
  });

  test("does not start with whitespace (separator belongs at call site)", () => {
    expect(LORE_COMMIT_REMINDER).toMatch(/^\S/);
  });
});

describe("MAX_RECALL_DEPTH", () => {
  test("is a >10 emergency execution ceiling", () => {
    expect(MAX_RECALL_DEPTH).toBeGreaterThanOrEqual(12);
    expect(Number.isInteger(MAX_RECALL_DEPTH)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------

describe("findRecallToolUse", () => {
  test("finds recall block in response", () => {
    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([{ type: "text", text: "hello" }, recallBlock]);
    expect(findRecallToolUse(resp)).toBe(recallBlock);
  });

  test("returns undefined when no recall", () => {
    const resp = makeResponse([
      { type: "text", text: "hello" },
      { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "/a" } },
    ]);
    expect(findRecallToolUse(resp)).toBeUndefined();
  });

  test("returns undefined for empty response", () => {
    const resp = makeResponse([]);
    expect(findRecallToolUse(resp)).toBeUndefined();
  });
});

describe("hasRecallToolUse", () => {
  test("returns true when recall present", () => {
    const resp = makeResponse([makeRecallToolUse()]);
    expect(hasRecallToolUse(resp)).toBe(true);
  });

  test("returns false when no recall", () => {
    const resp = makeResponse([{ type: "text", text: "hello" }]);
    expect(hasRecallToolUse(resp)).toBe(false);
  });
});

describe("hasOtherToolUse", () => {
  test("returns true when non-recall tools present", () => {
    const resp = makeResponse([
      makeRecallToolUse(),
      { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
    ]);
    expect(hasOtherToolUse(resp)).toBe(true);
  });

  test("returns false when only recall present", () => {
    const resp = makeResponse([
      { type: "text", text: "let me search" },
      makeRecallToolUse(),
    ]);
    expect(hasOtherToolUse(resp)).toBe(false);
  });

  test("returns false when no tools at all", () => {
    const resp = makeResponse([{ type: "text", text: "hello" }]);
    expect(hasOtherToolUse(resp)).toBe(false);
  });
});

describe("clientHasRecallTool", () => {
  test("leaves the generic recall name available to caller-owned tools", () => {
    expect(
      clientHasRecallTool([
        { name: "Read", description: "Read a file", inputSchema: {} },
        { name: "recall", description: "Search memory", inputSchema: {} },
      ]),
    ).toBe(false);
  });

  test("returns false when client has no recall tool", () => {
    expect(
      clientHasRecallTool([
        { name: "Read", description: "Read a file", inputSchema: {} },
        { name: "Bash", description: "Run command", inputSchema: {} },
      ]),
    ).toBe(false);
  });
});

describe("hasGatewayRecallTool", () => {
  test("distinguishes the injected tool from a client-owned collision", () => {
    expect(
      hasGatewayRecallTool([
        { name: "recall", description: "Client tool", inputSchema: {} },
      ]),
    ).toBe(false);
    expect(hasGatewayRecallTool([RECALL_GATEWAY_TOOL])).toBe(true);
  });

  test("keeps the configured reminder variant owned without trusting client flags", () => {
    const decoratedTool = {
      ...RECALL_GATEWAY_TOOL,
      description: `${RECALL_GATEWAY_TOOL.description}\n\n${LORE_COMMIT_REMINDER}`,
    };
    expect(hasGatewayRecallTool([decoratedTool])).toBe(true);

    const clientTool: GatewayTool = {
      name: decoratedTool.name,
      description: decoratedTool.description,
      inputSchema: decoratedTool.inputSchema,
      gatewayOwned: true,
    };
    const [markedClientTool] = markNativeRecallTool([clientTool]);

    expect(markedClientTool.gatewayOwned).toBe(false);
    expect(hasGatewayRecallTool([markedClientTool])).toBe(false);
  });
});

describe("shared recall tool contract", () => {
  test("gateway injection uses the core schema without adapter-specific drift", () => {
    expect(RECALL_GATEWAY_TOOL.name).toBe(RECALL_TOOL_NAME);
    const expectedSchema: Record<string, unknown> = {
      ...RECALL_TOOL_INPUT_SCHEMA,
    };
    // Providers reject root schema combinators; execution still uses the full
    // shared parser contract.
    for (const keyword of ["anyOf", "oneOf", "allOf", "not", "if"]) {
      delete expectedSchema[keyword];
    }
    expect(RECALL_GATEWAY_TOOL.inputSchema).toEqual(expectedSchema);
  });
});

describe("markNativeRecallTool", () => {
  test("does not trust an exact caller-supplied copy of the shared contract", () => {
    const nativeTool = JSON.parse(
      JSON.stringify(RECALL_GATEWAY_TOOL),
    ) as GatewayTool;
    delete nativeTool.gatewayOwned;
    const marked = markNativeRecallTool([nativeTool]);

    expect(marked[0]).toBe(nativeTool);
    expect(marked[0].gatewayOwned).toBeUndefined();
    expect(hasGatewayRecallTool(marked)).toBe(false);
  });

  test("rejects a caller-supplied ownership flag on the exact shared contract", () => {
    const nativeTool = JSON.parse(
      JSON.stringify(RECALL_GATEWAY_TOOL),
    ) as GatewayTool;
    nativeTool.gatewayOwned = true;

    const marked = markNativeRecallTool([nativeTool]);

    expect(marked[0].gatewayOwned).toBe(false);
    expect(hasGatewayRecallTool(marked)).toBe(false);
  });

  test("does not trust a caller copy when a host omits root anyOf", () => {
    const { anyOf: _anyOf, ...hostSchema } = RECALL_TOOL_INPUT_SCHEMA;
    const nativeTool = {
      ...JSON.parse(JSON.stringify(RECALL_GATEWAY_TOOL)),
      gatewayOwned: false,
      inputSchema: hostSchema,
    };

    expect(markNativeRecallTool([nativeTool])[0].gatewayOwned).toBe(false);
    expect(hasGatewayRecallTool(markNativeRecallTool([nativeTool]))).toBe(
      false,
    );
  });

  test.each([
    [
      "a broadened parameter contract",
      {
        inputSchema: {
          ...RECALL_TOOL_INPUT_SCHEMA,
          additionalProperties: true,
        },
      },
    ],
    ["strict Responses validation", { strict: true }],
    [
      "a provider-owned built-in",
      { responsesBuiltin: "web_search_preview" as const },
    ],
  ])("does not claim %s", (_label, changes) => {
    const nativeTool = {
      ...RECALL_GATEWAY_TOOL,
      ...changes,
      gatewayOwned: false,
    };

    const marked = markNativeRecallTool([nativeTool]);

    expect(marked[0].gatewayOwned).toBe(false);
    expect(hasGatewayRecallTool(marked)).toBe(false);
  });

  test("preserves a client-owned tool with the same name but another definition", () => {
    const clientTool: GatewayTool = {
      name: "recall",
      description: "Client-owned recall tool",
      inputSchema: {},
      gatewayOwned: false,
    };

    const marked = markNativeRecallTool([clientTool]);

    expect(marked[0]).toBe(clientTool);
    expect(marked[0].gatewayOwned).toBe(false);
    expect(hasGatewayRecallTool(marked)).toBe(false);
    expect(RECALL_GATEWAY_TOOL.name).toBe("lore_recall");
    expect(shouldEnableRecallMarkerReplay(marked)).toBe(true);
  });
});

describe("appendNativeRecallToolReminder", () => {
  test("adds the enabled knowledge reminder without granting ownership", () => {
    const nativeTool = JSON.parse(
      JSON.stringify(RECALL_GATEWAY_TOOL),
    ) as GatewayTool;
    delete nativeTool.gatewayOwned;

    const [withReminder] = appendNativeRecallToolReminder(
      [nativeTool],
      LORE_COMMIT_REMINDER,
    );

    expect(withReminder.description).toBe(
      `${RECALL_GATEWAY_TOOL.description}\n\n${LORE_COMMIT_REMINDER}`,
    );
    expect(hasGatewayRecallTool([withReminder])).toBe(false);
    expect(
      appendNativeRecallToolReminder([withReminder], LORE_COMMIT_REMINDER)[0]
        .description,
    ).toBe(withReminder.description);
  });
});

describe("shouldEnableRecallMarkerReplay", () => {
  test("does not treat an exact caller tool contract as gateway-owned", () => {
    const callerTool = JSON.parse(
      JSON.stringify(RECALL_GATEWAY_TOOL),
    ) as GatewayTool;
    delete callerTool.gatewayOwned;
    const tools = markNativeRecallTool([callerTool]);

    expect(shouldEnableRecallMarkerReplay(tools)).toBe(false);
  });

  test("replays persisted markers when the next turn has no tools", () => {
    const store: RecallStore = new Map([
      [recallStoreKey("test query", "all"), makeStoredRecall()],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "continue" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: buildRecallMarker("test query", "all") },
        ],
      },
    ]);
    bindReplayEntries(req, store);
    const replayEnabled = shouldEnableRecallMarkerReplay(req.tools);

    expect(replayEnabled).toBe(true);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: replayEnabled }),
    ).toBe(true);
    expect(req.messages[1].content[0]).toMatchObject({
      type: "tool_use",
      name: RECALL_TOOL_NAME,
    });
  });

  test("does not confuse a client-owned recall tool with Lore's tool", () => {
    expect(
      shouldEnableRecallMarkerReplay([
        { name: "recall", description: "client", inputSchema: {} },
      ]),
    ).toBe(true);
    expect(shouldEnableRecallMarkerReplay([RECALL_GATEWAY_TOOL])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Marker utilities
// ---------------------------------------------------------------------------

describe("scopeToLabel / labelToScope", () => {
  test("maps all scopes to labels", () => {
    expect(scopeToLabel("all")).toBe("all archives");
    expect(scopeToLabel("session")).toBe("session history");
    expect(scopeToLabel("project")).toBe("project archives");
    expect(scopeToLabel("knowledge")).toBe("knowledge base");
  });

  test("defaults unknown scope to 'all archives'", () => {
    expect(scopeToLabel("unknown")).toBe("all archives");
    expect(scopeToLabel()).toBe("all archives");
  });

  test("reverse maps labels back to scopes", () => {
    expect(labelToScope("all archives")).toBe("all");
    expect(labelToScope("session history")).toBe("session");
    expect(labelToScope("project archives")).toBe("project");
    expect(labelToScope("knowledge base")).toBe("knowledge");
  });

  test("defaults unknown label to 'all'", () => {
    expect(labelToScope("unknown label")).toBe("all");
  });
});

describe("buildRecallMarker", () => {
  test("builds correct marker with default scope", () => {
    expect(buildRecallMarker("test query")).toBe(
      '📚 Searching all archives for "test query"…',
    );
  });

  test("builds correct marker with explicit scope", () => {
    expect(buildRecallMarker("auth flow", "session")).toBe(
      '📚 Searching session history for "auth flow"…',
    );
    expect(buildRecallMarker("config", "project")).toBe(
      '📚 Searching project archives for "config"…',
    );
    expect(buildRecallMarker("patterns", "knowledge")).toBe(
      '📚 Searching knowledge base for "patterns"…',
    );
  });

  test("round-trips an opaque detail reference in a marker", () => {
    const id = "r:123e4567-e89b-42d3-a456-426614174000";
    const marker = buildRecallMarker("", "all", id);

    expect(marker).toBe(`📚 Fetching detail for ${id}…`);
    expect(parseRecallMarker(marker)).toEqual({ query: "", scope: "all", id });
  });

  test("labels a bounded detail batch without exposing every source ID", () => {
    expect(buildRecallMarker("", "all", undefined, ["d:one", "t:two"])).toBe(
      "📚 Fetching details for 2 sources…",
    );
  });
});

describe("recall replay anchors", () => {
  test("round-trips a canonical UUID without exposing the recall query", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const anchor = buildRecallAnchor(id);
    expect(anchor).toBe(`<!-- lore-recall:${id} -->`);
    expect(anchor).not.toContain("Searching");
    expect(parseRecallAnchor(anchor)).toBe(id);
    expect(parseRecallAnchor(`<!-- lore-recall:${id} -->\n`)).toBeNull();
    expect(parseRecallAnchor("<!-- lore-recall:%31 -->")).toBeNull();
    expect(parseRecallAnchor("ordinary assistant text")).toBeNull();
  });

  test("finds an anchored status marker with safe query text", () => {
    const id = "123e4567-e89b-42d3-a456-426614174010";
    const marker = `${buildRecallMarker("line one line two")}\n${buildRecallAnchor(id)}`;
    expect(isRecallMarker(marker)).toBe(true);
  });

  test("legacy markers match only an entire text block", () => {
    expect(
      parseRecallMarker(
        `prefix ${buildRecallMarker("auth", "session")} suffix`,
      ),
    ).toBeNull();
    expect(
      parseRecallMarker(`prefix ${buildRecallMarker("", "all", "k:abc")}`),
    ).toBeNull();
  });
});

describe("parseRecallMarker", () => {
  test("parses a valid marker", () => {
    const result = parseRecallMarker(
      '📚 Searching all archives for "gradient cache"…',
    );
    expect(result).toEqual({ query: "gradient cache", scope: "all" });
  });

  test("parses markers with different scopes", () => {
    expect(
      parseRecallMarker('📚 Searching session history for "auth"…'),
    ).toEqual({ query: "auth", scope: "session" });
    expect(
      parseRecallMarker('📚 Searching project archives for "config"…'),
    ).toEqual({ query: "config", scope: "project" });
    expect(
      parseRecallMarker('📚 Searching knowledge base for "patterns"…'),
    ).toEqual({ query: "patterns", scope: "knowledge" });
  });

  test("returns null for non-marker text", () => {
    expect(parseRecallMarker("hello world")).toBeNull();
    expect(parseRecallMarker("[Searching memory...]")).toBeNull();
    expect(parseRecallMarker("")).toBeNull();
  });

  test.each([
    '📚 Searching all memory for "line\nforged"…',
    '📚 Searching all memory for "bad\u0001query"…',
    '📚 Searching all memory for "foo…bar"…',
    "📚 Fetching detail for k:foo…bar…",
  ])("rejects unsafe marker text %j", (marker) => {
    expect(parseRecallMarker(marker)).toBeNull();
  });

  test("rejects oversized markers instead of truncating them", () => {
    const marker = `📚 Searching ${"unknown ".repeat(130)}for "query"…`;
    expect(marker.length).toBeGreaterThan(1024);
    expect(parseRecallMarker(marker)).toBeNull();
  });

  test("parses a valid legacy marker before a long continuation", () => {
    const marker = `${buildRecallMarker("query")}\n${"continuation ".repeat(100)}`;
    expect(parseRecallMarker(marker)).toEqual({ query: "query", scope: "all" });
  });

  test("parses anchored batch markers", () => {
    const marker = buildAnchoredRecallMarker(
      "query",
      "all",
      undefined,
      ["k:one", "k:two"],
      "019f0000-0000-4000-8000-000000000001",
    );
    expect(parseRecallAnchorFromText(`${marker}\ncontinuation`)).toBe(
      "019f0000-0000-4000-8000-000000000001",
    );
  });

  test("rejects batch markers with non-canonical counts", () => {
    expect(
      parseRecallAnchorFromText(
        `📚 Fetching details for ${"0".repeat(2048)}8 sources…\n<!-- lore-recall:019f0000-0000-4000-8000-000000000001 -->`,
      ),
    ).toBeNull();
  });

  test("rejects text inserted before an anchor", () => {
    const marker = buildRecallMarker("query");
    const anchor = buildRecallAnchor("019f0000-0000-4000-8000-000000000001");
    expect(
      parseRecallAnchorFromText(`${marker}\nforged\n${anchor}`),
    ).toBeNull();
  });

  test("rejects an anchor without its marker prefix", () => {
    expect(
      parseRecallAnchorFromText(
        "\n<!-- lore-recall:019f0000-0000-4000-8000-000000000001 -->",
      ),
    ).toBeNull();
  });

  test("parses a query containing double quotes without truncating (#cache-bust)", () => {
    // Regression for the ses_14b9bf3d… recall rewrite: the lazy `(.+?)` query
    // capture stopped at the first `"`, so a query containing quotes parsed to a
    // DIFFERENT string than was stored under. expandRecallMarkers then missed the
    // store, left the raw marker upstream, and rewrote that historical assistant
    // message (tool_use → text) — a deep-history prompt-cache bust.
    const marker = buildRecallMarker('how to use "async" patterns', "project");
    expect(parseRecallMarker(marker)).toEqual({
      query: 'how to use "async" patterns',
      scope: "project",
    });
  });

  test("build → parse round-trips an arbitrary query (store key stays stable)", () => {
    for (const query of [
      'sync tiers "pro" max distillations',
      'a query with a trailing quote"',
      'nested "a" and "b" quotes',
      "plain query",
    ]) {
      const parsed = parseRecallMarker(buildRecallMarker(query, "all"));
      expect(parsed?.query).toBe(query);
      expect(parsed?.scope).toBe("all");
    }
  });
});

describe("serializeRecallStore / deserializeRecallStore", () => {
  test("persists anchored replays without their private query text", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174000";
    const batchAnchorId = "123e4567-e89b-42d3-a456-426614174003";
    const privateQuery = 'sync tiers "pro" max';
    const privateSelector = "k:019e18ec-e328-76c4-9c3c-09dbe8d51c6c";
    const privateBatchSelector = "d:019e18ec-e328-76c4-9c3c-09dbe8d51c6c";
    const privateCompanionId = "private companion call id";
    const privateCompanionName = "private companion tool name";
    const privateCompanionInput = "private companion tool input";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        {
          toolUseId: privateQuery,
          anchorId,
          input: {
            query: privateQuery,
            scope: "all",
            id: privateSelector,
            detailOffset: 8,
            detailLimit: 20,
          },
          position: 2,
          result: "## Results\n\n* entry one\n* entry two",
          anchorContextId: "1".repeat(64),
          companionToolUseIds: [privateSelector],
          companionToolUses: [
            {
              id: privateCompanionId,
              name: privateCompanionName,
              input: { query: privateCompanionInput },
              side: "before",
            },
          ],
          privateMetadata: privateQuery,
        } as StoredRecall,
      ],
      [
        `anchor:${batchAnchorId}`,
        {
          toolUseId: "provider-call-id",
          anchorId: batchAnchorId,
          input: {
            query: privateQuery,
            scope: "project",
            ids: [privateBatchSelector],
          },
          position: 4,
          result: "batch recall result",
          anchorContextId: "3".repeat(64),
        },
      ],
      [
        "anchor:123e4567-e89b-42d3-a456-426614174001",
        {
          toolUseId: "toolu_bad_selector",
          anchorId: "123e4567-e89b-42d3-a456-426614174001",
          input: {
            query: privateQuery,
            scope: "all",
            id: "private selector text",
          },
          position: 3,
          result: "invalid selector result",
          anchorContextId: "2".repeat(64),
        },
      ],
      [
        `all:${privateQuery}`,
        {
          toolUseId: "toolu_legacy",
          input: { query: privateQuery, scope: "all" },
          position: 1,
          result: "legacy result",
        },
      ],
      [
        "id:k:private-detail",
        {
          toolUseId: "toolu_detail",
          input: { query: "", scope: "all", id: "k:private-detail" },
          position: 0,
          result: "detail body",
        },
      ],
    ]);
    const serialized = serializeRecallStore(store);
    expect(serialized).not.toContain(privateQuery);
    expect(serialized).not.toContain(privateSelector);
    expect(serialized).not.toContain(privateBatchSelector);
    expect(serialized).not.toContain(privateCompanionId);
    expect(serialized).not.toContain(privateCompanionName);
    expect(serialized).not.toContain(privateCompanionInput);
    expect(serialized).not.toContain("privateMetadata");
    expect(serialized).not.toContain("private-detail");
    expect(serialized).not.toContain("private selector text");

    const restored = deserializeRecallStore(serialized);
    expect(restored.size).toBe(2);
    expect(restored.get(`anchor:${anchorId}`)).toMatchObject({
      anchorId,
      input: {
        query: "[recall query omitted from persistent state]",
        scope: "all",
      },
      toolUseId: `lore-recall-${anchorId}`,
      result: "## Results\n\n* entry one\n* entry two",
      companionToolUseCounts: { before: 1, after: 0 },
    });
    expect(restored.get(`anchor:${batchAnchorId}`)).toMatchObject({
      anchorId: batchAnchorId,
      input: {
        query: "[recall query omitted from persistent state]",
        scope: "project",
      },
      toolUseId: `lore-recall-${batchAnchorId}`,
      result: "batch recall result",
    });
  });

  test.each([false, true])(
    "does not coalesce unrelated neighboring tools after restart (legacy counts: %s)",
    (legacyCounts) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174004";
      const liveStore: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            ...(legacyCounts
              ? { companionToolUseCounts: { before: 0, after: 1 } }
              : {
                  companionToolUses: [
                    {
                      id: "private-original-call",
                      name: "private-original-name",
                      input: { query: "private-original-input" },
                      side: "after" as const,
                    },
                  ],
                }),
          }),
        ],
      ]);
      const restored = deserializeRecallStore(serializeRecallStore(liveStore));
      const neighboringCall = {
        type: "tool_use" as const,
        id: "different-call",
        name: "different-tool",
        input: { query: "different input" },
      };
      const req = makeRequest([
        { role: "user", content: [{ type: "text", text: "continue" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
        },
        { role: "assistant", content: [{ ...neighboringCall }] },
      ]);
      bindCanonicalAnchors(req, restored);

      expect(expandRecallMarkers(req, restored)).toBe(true);
      expect(req.messages[3]?.content).toEqual([neighboringCall]);
      expect(req.messages[1]?.content).toMatchObject([
        { type: "tool_use", id: `lore-recall-${anchorId}` },
      ]);
    },
  );

  test.each([
    "id",
    "name",
    "input",
    "side",
    "order",
    "array order",
    "nested special key",
  ] as const)(
    "does not coalesce a persisted companion group with changed %s",
    (changed) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174006";
      const calls: GatewayToolUseBlock[] = [
        {
          type: "tool_use",
          id: "call_read",
          name: "read",
          input: JSON.parse(
            '{"file":"original","values":[1,2],"nested":{"__proto__":"original"}}',
          ),
        },
        {
          type: "tool_use",
          id: "call_list",
          name: "list",
          input: { path: "original" },
        },
      ];
      const liveStore: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            companionToolUses: calls.map((call) => ({
              ...call,
              side: "before" as const,
            })),
          }),
        ],
      ]);
      const restored = deserializeRecallStore(serializeRecallStore(liveStore));
      const incoming = structuredClone(calls);
      if (changed === "id") incoming[0].id = "other-id";
      if (changed === "name") incoming[0].name = "write";
      if (changed === "input") incoming[0].input = { file: "changed" };
      if (changed === "order") incoming.reverse();
      if (changed === "array order")
        incoming[0].input = JSON.parse(
          '{"file":"original","values":[2,1],"nested":{"__proto__":"original"}}',
        );
      if (changed === "nested special key")
        incoming[0].input = JSON.parse(
          '{"file":"original","values":[1,2],"nested":{"__proto__":"changed"}}',
        );
      const marker = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: buildRecallAnchor(anchorId) }],
      };
      const neighbor = { role: "assistant" as const, content: incoming };
      const req = makeRequest(
        changed === "side" ? [marker, neighbor] : [neighbor, marker],
      );
      bindCanonicalAnchors(req, restored);
      expect(expandRecallMarkers(req, restored)).toBe(true);
      expect(
        req.messages.find((message) =>
          message.content.some(
            (block) => block.type === "tool_use" && block.id === "call_list",
          ),
        )?.content,
      ).toEqual(incoming);
    },
  );

  test("validates and allowlists durable companion fingerprints", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174007";
    const key = `anchor:${anchorId}`;
    const entry = makeStoredRecall({ anchorId });
    for (const fingerprints of [
      null,
      {},
      [{ hash: "bad", side: "before" }],
      [{ hash: "a".repeat(64), side: "elsewhere" }],
      Array.from({ length: 129 }, () => ({
        hash: "a".repeat(64),
        side: "before",
      })),
    ]) {
      expect(
        deserializeRecallStore(
          JSON.stringify([
            [key, { ...entry, companionToolUseFingerprints: fingerprints }],
          ]),
        ).size,
      ).toBe(0);
    }
    const restored = deserializeRecallStore(
      JSON.stringify([
        [
          key,
          {
            ...entry,
            companionToolUseFingerprints: [
              {
                hash: "a".repeat(64),
                side: "before",
                privateMetadata: "private fingerprint data",
              },
            ],
            companionToolUseCounts: {
              before: 1,
              after: 0,
              privateMetadata: "private count data",
            },
          },
        ],
      ]),
    );
    expect(restored.size).toBe(1);
    expect(serializeRecallStore(restored)).not.toContain("private");
    expect(restored.get(key)?.companionToolUseFingerprints).toEqual([
      { hash: "a".repeat(64), side: "before" },
    ]);
  });

  test.each([
    ["before", false],
    ["after", false],
    ["before", true],
    ["after", true],
  ] as const)(
    "preserves a %s recall companion and its host result through restart and semantic preparation (legacy counts: %s)",
    async (side, legacyCounts) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174005";
      const call = {
        type: "function_call",
        call_id: "call_read",
        name: "read",
        arguments:
          '{"file":"private-file","options":{"b":2,"a":1},"__proto__":{"value":"original"}}',
      };
      const marker = {
        role: "assistant",
        content: [{ type: "output_text", text: buildRecallAnchor(anchorId) }],
      };
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-5.6",
          input: [
            { role: "user", content: "inspect this file" },
            ...(side === "before" ? [call, marker] : [marker, call]),
            {
              type: "function_call_output",
              call_id: "call_read",
              output: "actual host file contents",
            },
            { role: "user", content: "continue" },
          ],
        },
        {},
      );
      const liveStore: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            companionToolUses: [
              {
                id: call.call_id,
                name: call.name,
                input: JSON.parse(
                  '{"__proto__":{"value":"original"},"options":{"a":1,"b":2},"file":"private-file"}',
                ),
                side,
              },
            ],
          }),
        ],
      ]);
      // Bind against the original client transcript, before the durable boundary.
      bindCanonicalAnchors(req, liveStore);
      let durable = serializeRecallStore(liveStore);
      if (legacyCounts) {
        // Records written before companion fingerprints contain side counts only.
        const entries = JSON.parse(durable);
        delete entries[0][1].companionToolUseFingerprints;
        durable = JSON.stringify(entries);
      }
      const restored = deserializeRecallStore(durable);
      expect(expandRecallMarkers(req, restored)).toBe(true);
      const prepared = await prepareSemanticMessages({
        messages: req.messages,
        sessionID: `restart-companion-${side}`,
        projectPath: "/test/restart-companions",
        noStore: true,
        timing: new PreparationTiming(req),
      });
      const messages = loreMessagesToGateway(
        prepared.loreMessages,
        prepared.provenanceByMessageId,
      );
      removeOrphanedToolResults(messages);
      const body = buildOpenAIResponsesUpstreamRequest(
        { ...req, messages },
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(
        body.input
          .filter((item) => item.type === "function_call")
          .map((item) => item.call_id),
      ).toEqual(
        side === "before"
          ? ["call_read", `lore-recall-${anchorId}`]
          : [`lore-recall-${anchorId}`, "call_read"],
      );
      expect(
        body.input.filter((item) => item.type === "function_call_output"),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            call_id: "call_read",
            output: "actual host file contents",
          }),
          expect.objectContaining({ call_id: `lore-recall-${anchorId}` }),
        ]),
      );
    },
  );

  test.each([false, true])(
    "preserves multiple companions on both sides after restart (legacy counts: %s)",
    async (legacyCounts) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174008";
      const companions = ["before", "before", "after", "after"].map(
        (side, index) => ({
          id: `host-call-${index}`,
          name: "read",
          input: { file: `file-${index}` },
          side: side as "before" | "after",
        }),
      );
      const calls = companions.map(({ id, name, input }) => ({
        type: "function_call",
        call_id: id,
        name,
        arguments: JSON.stringify(input),
      }));
      const outputs = companions.map(({ id }) => ({
        type: "function_call_output",
        id: `fco-${id}`,
        call_id: id,
        status: "completed",
        output: [
          {
            type: "output_text",
            text: `actual output for ${id}`,
            annotations: [
              { type: "url_citation", url: "https://example.test/file" },
            ],
          },
          {
            type: "input_image",
            image_url:
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9FeAAAAABJRU5ErkJggg==",
          },
        ],
      }));
      const expectedOutputs = structuredClone(outputs);
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-5.6",
          input: [
            { role: "user", content: "read all files" },
            ...calls.slice(0, 2),
            {
              role: "assistant",
              content: [
                { type: "output_text", text: buildRecallAnchor(anchorId) },
              ],
            },
            ...calls.slice(2),
            ...outputs,
          ],
        },
        {},
      );
      const liveStore: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({ anchorId, companionToolUses: companions }),
        ],
      ]);
      bindCanonicalAnchors(req, liveStore);
      const entries = JSON.parse(serializeRecallStore(liveStore));
      if (legacyCounts) delete entries[0][1].companionToolUseFingerprints;
      const restored = deserializeRecallStore(JSON.stringify(entries));
      expect(expandRecallMarkers(req, restored)).toBe(true);
      const prepared = await prepareSemanticMessages({
        messages: req.messages,
        sessionID: `both-sides-${legacyCounts}`,
        projectPath: "/test/restart-companions",
        noStore: true,
        timing: new PreparationTiming(req),
      });
      const messages = loreMessagesToGateway(
        prepared.loreMessages,
        prepared.provenanceByMessageId,
        true,
        true,
        false,
        true,
        true,
      );
      removeOrphanedToolResults(messages);
      const body = buildOpenAIResponsesUpstreamRequest(
        { ...req, messages },
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(
        body.input
          .filter((item) => item.type === "function_call")
          .map((item) => item.call_id),
      ).toEqual([
        companions[0].id,
        companions[1].id,
        `lore-recall-${anchorId}`,
        companions[2].id,
        companions[3].id,
      ]);
      expect(
        body.input.filter((item) => item.type === "function_call_output"),
      ).toHaveLength(5);
      for (const output of expectedOutputs)
        expect(body.input).toContainEqual(output);
    },
  );

  test.each(["id", "name", "input"] as const)(
    "rejects legacy preceding companions with changed %s using the original prefix proof",
    (changed) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174009";
      const call: GatewayToolUseBlock = {
        type: "tool_use",
        id: "original-id",
        name: "read",
        input: { file: "original" },
      };
      const req = makeRequest([
        { role: "assistant", content: [call] },
        {
          role: "assistant",
          content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
        },
      ]);
      const liveStore: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            companionToolUses: [{ ...call, side: "before" }],
          }),
        ],
      ]);
      bindCanonicalAnchors(req, liveStore);
      const entries = JSON.parse(serializeRecallStore(liveStore));
      delete entries[0][1].companionToolUseFingerprints;
      const restored = deserializeRecallStore(JSON.stringify(entries));
      if (changed === "id") call.id = "changed-id";
      if (changed === "name") call.name = "write";
      if (changed === "input") call.input = { file: "changed" };
      expect(expandRecallMarkers(req, restored)).toBe(true);
      expect(req.messages[0].content).toEqual([call]);
      expect(JSON.stringify(req.messages)).not.toContain("Recall Results");
      expect(
        req.messages
          .flatMap((message) => message.content)
          .filter((block) => block.type === "tool_use"),
      ).toEqual([call]);
    },
  );

  test("deserialize tolerates corrupt / empty blobs", () => {
    expect(deserializeRecallStore("not json").size).toBe(0);
    expect(deserializeRecallStore("{}").size).toBe(0);
    expect(deserializeRecallStore("[]").size).toBe(0);
    expect(
      deserializeRecallStore(
        JSON.stringify([
          [
            "bad-optional",
            {
              toolUseId: "t",
              input: { query: "q" },
              position: 0,
              result: "r",
              companionToolUses: {},
            },
          ],
        ]),
      ).size,
    ).toBe(0);
    // Entries missing required fields are dropped, valid anchor records kept.
    const mixed = JSON.stringify([
      ["bad", { toolUseId: 123 }],
      [
        "anchor:123e4567-e89b-42d3-a456-426614174001",
        {
          toolUseId: "t",
          anchorId: "123e4567-e89b-42d3-a456-426614174001",
          input: { query: "q" },
          position: 0,
          result: "r",
          anchorContextId: "3".repeat(64),
        },
      ],
    ]);
    const restored = deserializeRecallStore(mixed);
    expect(restored.size).toBe(1);
    expect(
      restored.get("anchor:123e4567-e89b-42d3-a456-426614174001")?.result,
    ).toBe("r");

    const oversized = makeStoredRecall({
      input: { query: "x".repeat(MAX_RECALL_QUERY_CHARS + 1) },
    });
    expect(
      deserializeRecallStore(JSON.stringify([["oversized", oversized]])).size,
    ).toBe(0);
    expect(() =>
      addRecallStoreEntry(new Map(), "oversized", oversized),
    ).toThrow("invalid recall store entry");

    const valid = makeStoredRecall({ input: { query: "round trip" } });
    expect(() => addRecallStoreEntry(new Map(), "all:wrong", valid)).toThrow(
      "invalid recall store entry",
    );
    expect(() =>
      addRecallStoreEntry(new Map(), "all:round trip", valid),
    ).not.toThrow();
  });

  test("drops legacy query-keyed entries and replays redacted anchors", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174099";
    const legacy = {
      toolUseId: "legacy-tool",
      input: { query: "old query", scope: "all" },
      position: 0,
      result: "old result",
    };
    const anchorKey = `anchor:${anchorId}`;
    const restored = deserializeRecallStore(
      JSON.stringify([
        ["all:old query", legacy],
        [
          anchorKey,
          {
            ...legacy,
            anchorId,
            anchorContextId: "3".repeat(64),
          },
        ],
      ]),
    );
    expect(restored.has("all:old query")).toBe(false);
    expect(restored.size).toBe(1);
    expect(restored.get(anchorKey)?.input.query).toBe(
      "[recall query omitted from persistent state]",
    );

    expect(
      deserializeRecallStore(JSON.stringify([["all:wrong query", legacy]]))
        .size,
    ).toBe(0);

    const req = makeRequest([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: buildAnchoredRecallMarker(
              "old query",
              "all",
              undefined,
              undefined,
              anchorId,
            ),
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, restored);
    expect(expandRecallMarkers(req, restored)).toBe(true);
    expect(
      req.messages.flatMap((message) => message.content),
    ).not.toContainEqual(expect.objectContaining({ type: "tool_use" }));
    expect(JSON.stringify(req.messages)).not.toContain("lore-recall:");
  });

  test.each(["xyz", "A".repeat(64), "g".repeat(64)])(
    "rejects anchored entry with malformed context hash %s",
    (anchorContextId) => {
      const anchorId = "123e4567-e89b-42d3-a456-426614174001";
      const restored = deserializeRecallStore(
        JSON.stringify([
          [
            `anchor:${anchorId}`,
            {
              toolUseId: "legacy-tool",
              anchorId,
              input: { query: "old query", scope: "all" },
              position: 0,
              result: "old result",
              anchorContextId,
            },
          ],
        ]),
      );
      expect(restored.size).toBe(0);
    },
  );

  test("rejects a new entry without evicting live anchors at the entry cap", () => {
    const store: RecallStore = new Map();
    for (let i = 0; i < MAX_RECALL_STORE_ENTRIES; i++) {
      addRecallStoreEntry(store, `legacy-${i}`, {
        toolUseId: `tool-${i}`,
        input: { query: `query-${i}` },
        position: 0,
        result: "result",
        anchorContextId: "5".repeat(64),
      });
    }
    expect(() =>
      addRecallStoreEntry(store, "overflow", {
        toolUseId: "overflow",
        input: { query: "overflow" },
        position: 0,
        result: "result",
        anchorContextId: "6".repeat(64),
      }),
    ).toThrow("recall store capacity exceeded");
    expect(store.size).toBe(MAX_RECALL_STORE_ENTRIES);
    expect(store.has("legacy-0")).toBe(true);
  });

  test("bounds restored stores", () => {
    const entries = Array.from(
      { length: MAX_RECALL_STORE_ENTRIES + 1 },
      (_, i) => {
        const anchorId = `123e4567-e89b-42d3-a456-${i.toString(16).padStart(12, "0")}`;
        return [
          `anchor:${anchorId}`,
          {
            toolUseId: `tool-${i}`,
            anchorId,
            input: { query: `query-${i}` },
            position: 0,
            result: "result",
            anchorContextId: "4".repeat(64),
          },
        ];
      },
    );
    expect(deserializeRecallStore(JSON.stringify(entries)).size).toBe(
      MAX_RECALL_STORE_ENTRIES,
    );
  });

  test("rejects oversized persisted blobs before JSON parsing", () => {
    const parse = vi.spyOn(JSON, "parse");
    expect(
      deserializeRecallStore("[" + " ".repeat(MAX_RECALL_STORE_BYTES)).size,
    ).toBe(0);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  test("rejects an oversized entry without mutating the store", () => {
    const store: RecallStore = new Map();
    expect(() =>
      addRecallStoreEntry(store, "oversized", {
        toolUseId: "tool",
        input: { query: "oversized" },
        position: 0,
        result: "x".repeat(MAX_RECALL_STORE_BYTES),
        anchorContextId: "7".repeat(64),
      }),
    ).toThrow("recall store capacity exceeded");
    expect(store.size).toBe(0);
  });

  test.each([
    [
      "anchor key does not match value",
      "123e4567-e89b-42d3-a456-426614174001",
      "123e4567-e89b-42d3-a456-426614174002",
      0,
      undefined,
    ],
    ["non-canonical anchor", "not-a-uuid", "not-a-uuid", 0, undefined],
    [
      "invalid context hash",
      "123e4567-e89b-42d3-a456-426614174001",
      "123e4567-e89b-42d3-a456-426614174001",
      0,
      "xyz",
    ],
    [
      "unsafe position",
      "123e4567-e89b-42d3-a456-426614174001",
      "123e4567-e89b-42d3-a456-426614174001",
      Number.MAX_SAFE_INTEGER + 1,
      undefined,
    ],
  ])(
    "rejects canonical anchor record with %s",
    (_name, keyId, anchorId, position, anchorContextId) => {
      const restored = deserializeRecallStore(
        JSON.stringify([
          [
            `anchor:${keyId}`,
            {
              toolUseId: "call_recall",
              anchorId,
              anchorContextId,
              input: { query: "architecture", scope: "all" },
              position,
              result: "results",
            },
          ],
        ]),
      );
      expect(restored.size).toBe(0);
    },
  );
});

describe("isRecallMarker", () => {
  test("detects search markers", () => {
    expect(isRecallMarker('📚 Searching all archives for "test query"…')).toBe(
      true,
    );
    expect(isRecallMarker('📚 Searching session history for "auth"…')).toBe(
      true,
    );
    expect(isRecallMarker('📚 Searching project archives for "config"…')).toBe(
      true,
    );
    expect(isRecallMarker('📚 Searching knowledge base for "patterns"…')).toBe(
      true,
    );
  });

  test("detects id-based detail markers", () => {
    expect(isRecallMarker("📚 Fetching detail for k:abc123…")).toBe(true);
    expect(isRecallMarker("📚 Fetching detail for d:019abc…")).toBe(true);
  });

  test("rejects non-marker text", () => {
    expect(isRecallMarker("hello world")).toBe(false);
    expect(isRecallMarker("[Searching memory...]")).toBe(false);
    expect(isRecallMarker("")).toBe(false);
    expect(isRecallMarker("📚 Some other text")).toBe(false);
  });
});

describe("recallStoreKey", () => {
  test("creates key from query and scope", () => {
    expect(recallStoreKey("test", "all")).toBe("all:test");
    expect(recallStoreKey("test", "session")).toBe("session:test");
  });

  test("defaults scope to all", () => {
    expect(recallStoreKey("test")).toBe("all:test");
  });
});

// ---------------------------------------------------------------------------
// buildRecallFollowUpRequest
// ---------------------------------------------------------------------------

describe("buildRecallFollowUpRequest", () => {
  test("does not apply the unusable-continuation policy to client tools", () => {
    const response = makeResponse([makeRecallToolUse()], "tool_use");

    expect(
      shouldRejectUnusableRecallContinuation(false, "tokens", response),
    ).toBe(false);
    expect(
      shouldRejectUnusableRecallContinuation(true, "tokens", response),
    ).toBe(true);
  });

  test.each([
    ["anthropic", { type: "tool", name: RECALL_TOOL_NAME }],
    ["openai-responses", { type: "function", name: RECALL_TOOL_NAME }],
  ] as const)(
    "final %s continuation preserves cached tools and controls",
    (protocol, choice) => {
      const req = makeRequest(
        [],
        [
          { name: "Read", description: "Read", inputSchema: {} },
          {
            name: RECALL_TOOL_NAME,
            description: "Recall",
            inputSchema: {},
          },
        ],
      );
      req.protocol = protocol;
      req.metadata = Object.freeze({ tool_choice: Object.freeze(choice) });
      req.extras = Object.freeze({ tool_choice: Object.freeze(choice) });
      Object.freeze(req.tools);
      Object.freeze(req.messages);
      Object.freeze(req);
      const block = makeRecallToolUse("architecture");
      const follow = buildRecallFollowUpRequest(
        req,
        makeResponse([block], "tool_use"),
        "real result",
        block,
        true,
        true,
      );
      expect(follow.tools).toBe(req.tools);
      expect(follow.metadata).toBe(req.metadata);
      expect(follow.extras).toBe(req.extras);
      expect(JSON.stringify(follow.messages.at(-1))).toContain("real result");
      expect(JSON.stringify(follow.messages.at(-1))).toContain(
        "The recall budget for this turn has been used",
      );
      expect(req.tools.map((tool) => tool.name)).toEqual([
        "Read",
        RECALL_TOOL_NAME,
      ]);
      expect(req.metadata.tool_choice).toBe(choice);
      expect(req.extras?.tool_choice).toBe(choice);
    },
  );

  test("a throwing budget diagnostic cannot change the follow-up request", () => {
    vi.spyOn(log, "info").mockImplementation(() => {
      throw new Error("diagnostic sink failed");
    });
    const block = makeRecallToolUse("architecture");

    expect(() =>
      buildRecallFollowUpRequest(
        makeRequest(),
        makeResponse([block], "tool_use"),
        "real result",
        block,
        false,
        true,
      ),
    ).not.toThrow();
  });

  test.each([
    ["anthropic", { tool_choice: { type: "tool", name: RECALL_TOOL_NAME } }],
    ["openai", { tool_choice: { type: "function", name: RECALL_TOOL_NAME } }],
    [
      "openai-responses",
      { tool_choice: { type: "function", name: RECALL_TOOL_NAME } },
    ],
    ["vertex", { tool_choice: { type: "tool", name: RECALL_TOOL_NAME } }],
    ["gemini", { toolConfig: { functionCallingConfig: { mode: "ANY" } } }],
  ] as const)(
    "builds an isolated %s recovery request without recall or forced controls",
    (protocol, metadata) => {
      const recall = makeRecallToolUse("recover this task");
      const request = makeRequest(
        [{ role: "user", content: [{ type: "text", text: "finish" }] }],
        [
          { name: "Read", description: "Read", inputSchema: {} },
          {
            name: RECALL_TOOL_NAME,
            description: "Recall",
            inputSchema: {},
          },
        ],
      );
      request.protocol = protocol;
      request.metadata = {
        ...metadata,
        cachedContent: "cachedContents/private",
      };
      request.extras = {
        tool_choice: { type: "function", name: RECALL_TOOL_NAME },
        prompt_cache_key: "private-cache-key",
      };
      const original = structuredClone(request);

      const recovery = buildRecallRecoveryRequest(
        request,
        makeResponse(
          [
            {
              type: "thinking",
              thinking: "preserve this reasoning",
              signature: "signed",
            },
            { type: "text", text: "already delivered answer prefix" },
            {
              type: "tool_use",
              id: "call_delivered_read",
              name: "Read",
              input: { path: "README.md" },
            },
            recall,
          ],
          "tool_use",
        ),
        "accepted recall result",
        recall,
        true,
      );

      expect(recovery).not.toBe(request);
      expect(recovery.tools.map((tool) => tool.name)).toEqual(["Read"]);
      expect(recovery.metadata).not.toHaveProperty("tool_choice");
      expect(recovery.metadata).not.toHaveProperty("toolConfig");
      expect(recovery.metadata).not.toHaveProperty("cachedContent");
      expect(recovery.extras).not.toHaveProperty("tool_choice");
      expect(recovery.extras).not.toHaveProperty("prompt_cache_key");
      expect(recovery.stream).toBe(true);
      expect(recovery.messages.at(-2)?.content).toContainEqual(
        expect.objectContaining({
          type: "thinking",
          thinking: "preserve this reasoning",
          signature: "signed",
        }),
      );
      expect(recovery.messages.at(-2)?.content).toContainEqual(
        expect.objectContaining({
          type: "tool_use",
          id: recall.id,
          name: RECALL_TOOL_NAME,
        }),
      );
      expect(recovery.messages.at(-1)?.content).toContainEqual(
        expect.objectContaining({
          type: "tool_result",
          toolUseId: recall.id,
          toolName: RECALL_TOOL_NAME,
          content: expect.arrayContaining([
            { type: "text", text: "accepted recall result" },
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining("Continue the user's task"),
            }),
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining("already delivered answer prefix"),
            }),
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining('tool Read: {"path":"README.md"}'),
            }),
          ]),
        }),
      );
      expect(
        recovery.messages
          .at(-2)
          ?.content.filter(
            (block) =>
              block.type === "tool_use" && block.id === "call_delivered_read",
          ),
      ).toEqual([]);
      expect(request).toEqual(original);
    },
  );

  test("builds correct follow-up request structure with tool_use/tool_result", () => {
    const req = makeRequest(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      [
        { name: "Read", description: "Read", inputSchema: {} },
        {
          name: RECALL_TOOL_NAME,
          description: "Recall",
          inputSchema: {},
        },
      ],
    );

    const recallBlock = makeRecallToolUse("find config");
    const resp = makeResponse(
      [{ type: "text", text: "Let me search." }, recallBlock],
      "tool_use",
    );

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "## Recall Results\n* config is in /root",
      recallBlock,
      /* stream */ false,
    );

    // Original messages + assistant (tool_use) + user (tool_result)
    expect(followUp.messages).toHaveLength(3);
    expect(followUp.messages[0].role).toBe("user");
    expect(followUp.messages[1].role).toBe("assistant");
    expect(followUp.messages[2].role).toBe("user");

    // Assistant message keeps its text and the tool_use block (not marker text)
    expect(followUp.messages[1].content).toHaveLength(2);
    expect(followUp.messages[1].content[0]).toEqual({
      type: "text",
      text: "Let me search.",
    });
    const toolUse = followUp.messages[1].content[1] as GatewayToolUseBlock;
    expect(toolUse.type).toBe("tool_use");
    expect(toolUse.name).toBe(RECALL_TOOL_NAME);
    expect(toolUse.id).toBe(recallBlock.id);
    expect(toolUse.input).toEqual(recallBlock.input);

    // User message contains recall results as tool_result
    const resultBlock = followUp.messages[2].content[0];
    expect(resultBlock.type).toBe("tool_result");
    expect(
      (resultBlock as { content: Array<{ type: string; text?: string }> })
        .content,
    ).toEqual([
      { type: "text", text: "## Recall Results\n* config is in /root" },
    ]);
    expect((resultBlock as { toolUseId: string }).toolUseId).toBe(
      recallBlock.id,
    );
    expect((resultBlock as { toolName?: string }).toolName).toBe(
      RECALL_TOOL_NAME,
    );

    // Tools list keeps recall — the continuation is recall-aware and
    // can handle further recall calls (multi-turn recall).
    expect(followUp.tools).toHaveLength(2);
    expect(followUp.tools.map((t) => t.name).sort()).toEqual([
      "Read",
      RECALL_TOOL_NAME,
    ]);
  });

  test("keeps distinct provider id/name on a generated follow-up result", () => {
    const call: GatewayToolUseBlock = {
      type: "tool_use",
      id: "call-1",
      name: "lookup",
      input: { query: "x" },
    };
    const followUp = buildRecallFollowUpRequest(
      makeRequest(),
      makeResponse([call], "tool_use"),
      '{"value":1}',
      call,
      false,
    );
    expect(followUp.messages.at(-1)?.content[0]).toMatchObject({
      type: "tool_result",
      toolUseId: "call-1",
      toolName: "lookup",
    });
  });

  test("preserves other request properties", () => {
    const req = makeRequest();
    req.system = "my system prompt";
    req.model = "claude-opus-4";
    req.stream = true; // originalReq.stream is irrelevant — explicit arg wins

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([recallBlock]);

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      /* stream */ false,
    );

    expect(followUp.system).toBe("my system prompt");
    expect(followUp.model).toBe("claude-opus-4");
    // stream flag comes from the explicit parameter, NOT originalReq.stream
    expect(followUp.stream).toBe(false);
  });

  test("stream flag is set by the explicit parameter (true for SSE)", () => {
    const req = makeRequest();
    req.stream = false; // originalReq says false, but explicit arg overrides

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([recallBlock]);

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      /* stream */ true,
    );

    // The explicit stream arg wins — this is what the streaming follow-up
    // path needs so parseSSEStream() receives an SSE body.
    expect(followUp.stream).toBe(true);
  });

  test("preserves thinking blocks in assistant message for extended thinking", () => {
    const req = makeRequest(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      [
        { name: "Read", description: "Read", inputSchema: {} },
        {
          name: RECALL_TOOL_NAME,
          description: "Recall",
          inputSchema: {},
        },
      ],
    );

    const recallBlock = makeRecallToolUse("find config");
    const resp = makeResponse(
      [
        {
          type: "thinking",
          thinking: "Let me search for config info...",
          signature: "sig_abc123",
        },
        { type: "text", text: "Let me search." },
        recallBlock,
      ],
      "tool_use",
    );

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "## Recall Results\n* config is in /root",
      recallBlock,
      /* stream */ false,
    );

    // Assistant message should contain thinking block + tool_use
    const assistant = followUp.messages[1];
    expect(assistant.content).toHaveLength(3);
    expect(assistant.content[0].type).toBe("thinking");
    expect((assistant.content[0] as { thinking: string }).thinking).toBe(
      "Let me search for config info...",
    );
    expect((assistant.content[0] as { signature: string }).signature).toBe(
      "sig_abc123",
    );
    expect(assistant.content[2].type).toBe("tool_use");
    expect((assistant.content[2] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );
  });

  test("preserves raw Responses reasoning for a stateless follow-up", () => {
    const req = makeRequest();
    req.protocol = "openai-responses";
    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([recallBlock], "tool_use");
    resp.rawOutputItems = [
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "encrypted",
      },
      {
        type: "item_reference",
        id: "msg_server_only",
      },
      {
        type: "function_call",
        id: "fc_1",
        call_id: recallBlock.id,
        name: RECALL_TOOL_NAME,
        arguments: JSON.stringify(recallBlock.input),
      },
    ];

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      true,
    );

    expect(followUp.messages[0].content).toContainEqual({
      type: "opaque",
      responsesItem: true,
      raw: {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "encrypted",
      },
    });
    expect(followUp.messages[0].content).not.toContainEqual(
      expect.objectContaining({
        type: "opaque",
        raw: expect.objectContaining({ type: "function_call" }),
      }),
    );
    expect(followUp.messages[0].content).not.toContainEqual(
      expect.objectContaining({
        type: "opaque",
        raw: expect.objectContaining({ type: "item_reference" }),
      }),
    );
    const wire = buildOpenAIResponsesUpstreamRequest(
      followUp,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(wire.input).toContainEqual({
      type: "reasoning",
      id: "rs_1",
      encrypted_content: "encrypted",
    });
    expect(wire.input).not.toContainEqual(
      expect.objectContaining({ type: "item_reference" }),
    );
  });

  test("keeps text and thinking blocks in their original order", () => {
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse(
      [
        { type: "thinking", thinking: "reasoning...", signature: "sig_1" },
        { type: "text", text: "Some pre-recall text" },
        { type: "text", text: "More text" },
        recallBlock,
      ],
      "tool_use",
    );

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      false,
    );

    const assistant = followUp.messages[1];
    // Claude binds the next thinking block to this message, and later turns
    // replay it with its text, so the follow-up must not drop the text.
    expect(assistant.content.map((block) => block.type)).toEqual([
      "thinking",
      "text",
      "text",
      "tool_use",
    ]);
    expect((assistant.content[3] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );
  });

  test("handles multiple thinking blocks", () => {
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse(
      [
        { type: "thinking", thinking: "first thought", signature: "sig_1" },
        { type: "thinking", thinking: "second thought", signature: "sig_2" },
        recallBlock,
      ],
      "tool_use",
    );

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      false,
    );

    const assistant = followUp.messages[1];
    expect(assistant.content).toHaveLength(3);
    expect(assistant.content[0].type).toBe("thinking");
    expect(assistant.content[1].type).toBe("thinking");
    expect(assistant.content[2].type).toBe("tool_use");
    expect((assistant.content[2] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );
  });

  test("works without thinking blocks (non-thinking model)", () => {
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse(
      [{ type: "text", text: "Let me search." }, recallBlock],
      "tool_use",
    );

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "result",
      recallBlock,
      false,
    );

    const assistant = followUp.messages[1];
    // No thinking blocks — just the text and the tool_use
    expect(assistant.content).toHaveLength(2);
    expect(assistant.content[1].type).toBe("tool_use");
    expect((assistant.content[1] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );
  });

  test("uses '[No results found.]' for empty recall result", () => {
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([recallBlock], "tool_use");

    const followUp = buildRecallFollowUpRequest(
      req,
      resp,
      "",
      recallBlock,
      false,
    );

    const resultBlock = followUp.messages[2].content[0];
    expect(resultBlock.type).toBe("tool_result");
    expect(
      (resultBlock as { content: Array<{ type: string; text?: string }> })
        .content,
    ).toEqual([{ type: "text", text: "[No results found.]" }]);
    expect((resultBlock as { toolUseId: string }).toolUseId).toBe(
      recallBlock.id,
    );
  });
});

// ---------------------------------------------------------------------------
// runRecallFollowUpStreaming / runRecallFollowUpJSON — coupled helpers
// ---------------------------------------------------------------------------

describe("runRecallFollowUpStreaming", () => {
  const recallBlock = makeRecallToolUse("test query");
  const resp = makeResponse([recallBlock], "tool_use");

  function makeSseResponse(): Response {
    return new Response("data: test\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  test("sends stream:true and returns the SSE reader", async () => {
    let capturedReq: GatewayRequest | null = null;
    const ctx: RecallFollowUpCtx = {
      forward: async (r) => {
        capturedReq = r;
        return { response: makeSseResponse(), effectiveProtocol: "anthropic" };
      },
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const result = await runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(capturedReq).not.toBeNull();
    const req = capturedReq as unknown as GatewayRequest;
    expect(req.stream).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.reader).toBeDefined();
      expect(result.followUp).toBeDefined();
      void result.reader.cancel(); // cleanup
    }
  });

  test("passes one abort signal through follow-up forwarding", async () => {
    const controller = new AbortController();
    let forwardedSignal: AbortSignal | undefined;
    const ctx: RecallFollowUpCtx = {
      forward: async (_request, signal) => {
        forwardedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const pending = runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    controller.abort(new DOMException("client disconnected", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(forwardedSignal).toBe(controller.signal);
  });

  test("settles on abort when follow-up setup ignores its signal", async () => {
    const controller = new AbortController();
    const ctx: RecallFollowUpCtx = {
      forward: () => new Promise(() => {}),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };
    const pending = runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    controller.abort(new DOMException("client disconnected", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test.each(["abort", "timeout"] as const)(
    "%s cancels both branches of a pending SSE content probe without awaiting hostile cancellation",
    async (mode) => {
      if (mode === "timeout") vi.useFakeTimers();
      const caller = new AbortController();
      let sourceCancelled = false;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            sourceCancelled = true;
            return new Promise<void>(() => {});
          },
        }),
      );
      const pending = runRecallFollowUpStreaming(
        {
          forward: async () => ({
            response,
            effectiveProtocol: "openai-responses",
          }),
          parseJSON: () => Promise.reject(new Error("should not be called")),
        },
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
        mode === "abort" ? caller.signal : undefined,
      );
      await Promise.resolve();
      const rejected = expect(pending).rejects.toMatchObject({
        name: mode === "abort" ? "AbortError" : "TimeoutError",
      });
      if (mode === "abort") {
        caller.abort(new DOMException("client disconnected", "AbortError"));
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      await rejected;
      await Promise.resolve();
      expect(sourceCancelled).toBe(true);
      if (mode === "timeout") vi.useRealTimers();
    },
  );

  test("cancellation interrupts a stalled non-OK response body", async () => {
    const controller = new AbortController();
    let bodyCancelled = false;
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              bodyCancelled = true;
            },
          }),
          { status: 500 },
        ),
        effectiveProtocol: "openai-responses",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };
    const pending = runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    await Promise.resolve();
    controller.abort(new DOMException("client disconnected", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(bodyCancelled).toBe(true);
  });

  test("accepts headerless SSE and preserves the stream body", async () => {
    const body =
      'event: response.created\ndata: {"type":"response.created"}\n\n';
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response(body, { status: 200 }),
        effectiveProtocol: "openai-responses",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const result = await runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      const response = new Response(
        new ReadableStream({
          async start(controller) {
            for (;;) {
              const { done, value } = await result.reader.read();
              if (done) break;
              controller.enqueue(value);
            }
            controller.close();
          },
        }),
      );
      expect(await response.text()).toBe(body);
    }
  });

  test("accepts headerless SSE after a leading comment frame", async () => {
    const body =
      ': keepalive\n\nevent: response.created\ndata: {"type":"response.created"}\n\n';
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response(body, { status: 200 }),
        effectiveProtocol: "openai-responses",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const result = await runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await result.reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe(body);
    }
  });

  test("rejects headerless JSON after body sniffing", async () => {
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response('{"type":"message"}', { status: 200 }),
        effectiveProtocol: "openai-responses",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    await expect(
      runRecallFollowUpStreaming(
        ctx,
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
      ),
    ).rejects.toThrow("a non-SSE body");
  });

  test("returns error when upstream responds with non-OK status", async () => {
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response("bad request", {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
        effectiveProtocol: "anthropic",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const result = await runRecallFollowUpStreaming(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.detail).toBe("bad request");
    }
  });

  test("throws on content-type mismatch (JSON instead of SSE) — #511 regression guard", async () => {
    // This is the exact failure shape from #511: the follow-up returns JSON
    // instead of SSE. Without the assertSSEResponse guard, parseSSEStream
    // would silently yield zero events and the client would see dead air.
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response(JSON.stringify({ type: "message" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        effectiveProtocol: "anthropic",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    await expect(
      runRecallFollowUpStreaming(
        ctx,
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
      ),
    ).rejects.toThrow("recall follow-up expected SSE");
  });
});

describe("runRecallFollowUpJSON", () => {
  const recallBlock = makeRecallToolUse("test query");
  const resp = makeResponse([recallBlock], "tool_use");

  test("sends stream:false and returns parsed continuation", async () => {
    let capturedReq: GatewayRequest | null = null;
    const fakeGatewayResponse: GatewayResponse = makeResponse(
      [{ type: "text", text: "Here is the answer." }],
      "end_turn",
    );
    const ctx: RecallFollowUpCtx = {
      forward: async (r) => {
        capturedReq = r;
        return {
          response: new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
          effectiveProtocol: "anthropic",
        };
      },
      parseJSON: async () => fakeGatewayResponse,
    };

    const result = await runRecallFollowUpJSON(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(capturedReq).not.toBeNull();
    const req = capturedReq as unknown as GatewayRequest;
    expect(req.stream).toBe(false);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.continuation).toBe(fakeGatewayResponse);
      expect(result.followUp).toBeDefined();
    }
  });

  test("returns error when upstream responds with non-OK status", async () => {
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response("server error", {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
        effectiveProtocol: "anthropic",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
    };

    const result = await runRecallFollowUpJSON(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.detail).toBe("server error");
    }
  });

  test("throws on content-type mismatch (SSE instead of JSON)", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("data: test\n\n"));
        },
        cancel() {
          cancelled = true;
        },
      }),
      {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
    );
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response,
        effectiveProtocol: "anthropic",
      }),
      parseJSON: () => {
        throw new Error("should not be called after assert");
      },
    };

    await expect(
      runRecallFollowUpJSON(
        ctx,
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
      ),
    ).rejects.toThrow("recall follow-up expected JSON but got SSE");
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  test("abort settles when JSON follow-up setup ignores its signal", async () => {
    const controller = new AbortController();
    const pending = runRecallFollowUpJSON(
      {
        forward: () => new Promise(() => {}),
        parseJSON: () => Promise.reject(new Error("should not be called")),
      },
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    controller.abort(new DOMException("client disconnected", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test("abort settles and cancels the body when JSON parsing ignores its signal", async () => {
    const controller = new AbortController();
    let bodyCancelled = false;
    let markParsing!: () => void;
    const parsing = new Promise<void>((resolve) => (markParsing = resolve));
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
    const pending = runRecallFollowUpJSON(
      {
        forward: async () => ({ response, effectiveProtocol: "anthropic" }),
        parseJSON: () => {
          markParsing();
          return new Promise(() => {});
        },
      },
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    await parsing;
    controller.abort(new DOMException("client disconnected", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(bodyCancelled).toBe(true);
  });
});

describe("runRecallFollowUpStreamAccumulated", () => {
  const recallBlock = makeRecallToolUse("test query");
  const resp = makeResponse([recallBlock], "tool_use");

  function makeSseResponse(): Response {
    return new Response("data: test\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  test("sends stream:true and returns the SSE-accumulated continuation", async () => {
    let capturedReq: GatewayRequest | null = null;
    const fakeGatewayResponse: GatewayResponse = makeResponse(
      [{ type: "text", text: "Here is the answer." }],
      "end_turn",
    );
    const ctx: RecallFollowUpCtx = {
      forward: async (r) => {
        capturedReq = r;
        return { response: makeSseResponse(), effectiveProtocol: "openai" };
      },
      parseJSON: () => {
        throw new Error("should not be called");
      },
      parseSSE: async () => fakeGatewayResponse,
    };

    const result = await runRecallFollowUpStreamAccumulated(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(capturedReq).not.toBeNull();
    const req = capturedReq as unknown as GatewayRequest;
    expect(req.stream).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.continuation).toBe(fakeGatewayResponse);
      expect(result.followUp).toBeDefined();
    }
  });

  test("returns error when upstream responds with non-OK status", async () => {
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response("server error", {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
        effectiveProtocol: "openai",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
      parseSSE: () => {
        throw new Error("should not be called on non-OK");
      },
    };

    const result = await runRecallFollowUpStreamAccumulated(
      ctx,
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.detail).toBe("server error");
    }
  });

  test("throws on content-type mismatch (JSON instead of SSE)", async () => {
    // Mirror of the streaming guard: if the upstream returns JSON instead of
    // SSE, the accumulator would silently yield zero events. assertSSEResponse
    // converts that into a loud, greppable error before parseSSE is reached.
    let parseSSECalled = false;
    const ctx: RecallFollowUpCtx = {
      forward: async () => ({
        response: new Response(JSON.stringify({ type: "message" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        effectiveProtocol: "openai",
      }),
      parseJSON: () => {
        throw new Error("should not be called");
      },
      parseSSE: async () => {
        parseSSECalled = true;
        return makeResponse([], "end_turn");
      },
    };

    await expect(
      runRecallFollowUpStreamAccumulated(
        ctx,
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
      ),
    ).rejects.toThrow("recall follow-up expected SSE");
    expect(parseSSECalled).toBe(false);
  });

  test("throws when ctx.parseSSE is not provided", async () => {
    let forwardCalled = false;
    const ctx: RecallFollowUpCtx = {
      forward: async () => {
        forwardCalled = true;
        return { response: makeSseResponse(), effectiveProtocol: "openai" };
      },
      parseJSON: () => {
        throw new Error("should not be called");
      },
      // parseSSE intentionally omitted
    };

    await expect(
      runRecallFollowUpStreamAccumulated(
        ctx,
        makeRequest(),
        resp,
        "recall results",
        recallBlock,
      ),
    ).rejects.toThrow("requires ctx.parseSSE");
    // Must fail fast before forwarding — never send an unaccumulatable request.
    expect(forwardCalled).toBe(false);
  });

  test("abort settles and cancels the body when SSE accumulation ignores its signal", async () => {
    const controller = new AbortController();
    let bodyCancelled = false;
    let markParsing!: () => void;
    const parsing = new Promise<void>((resolve) => (markParsing = resolve));
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("data: test\n\n"));
        },
        cancel() {
          bodyCancelled = true;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const pending = runRecallFollowUpStreamAccumulated(
      {
        forward: async () => ({ response, effectiveProtocol: "openai" }),
        parseJSON: () => Promise.reject(new Error("should not be called")),
        parseSSE: () => {
          markParsing();
          return new Promise(() => {});
        },
      },
      makeRequest(),
      resp,
      "recall results",
      recallBlock,
      controller.signal,
    );
    await parsing;
    controller.abort(new DOMException("client disconnected", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(bodyCancelled).toBe(true);
  });
});

describe("recall follow-up error-body privacy", () => {
  const recallBlock = makeRecallToolUse("test query");
  const resp = makeResponse([recallBlock], "tool_use");
  const hostile = "private recall query\nprovider diagnostic";

  test.each(["streaming", "json", "accumulated-sse"] as const)(
    "%s logs only a fixed category when a non-OK body reader throws",
    async (mode) => {
      const warnings: string[] = [];
      log.registerSink({
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {},
        captureException: () => {},
      });
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            throw new Error(hostile);
          },
        }),
        { status: 503 },
      );
      const ctx: RecallFollowUpCtx = {
        forward: async () => ({ response, effectiveProtocol: "anthropic" }),
        parseJSON: () => {
          throw new Error("should not parse a non-OK response");
        },
        parseSSE: () => {
          throw new Error("should not parse a non-OK response");
        },
      };

      try {
        const result =
          mode === "streaming"
            ? await runRecallFollowUpStreaming(
                ctx,
                makeRequest(),
                resp,
                "recall results",
                recallBlock,
              )
            : mode === "json"
              ? await runRecallFollowUpJSON(
                  ctx,
                  makeRequest(),
                  resp,
                  "recall results",
                  recallBlock,
                )
              : await runRecallFollowUpStreamAccumulated(
                  ctx,
                  makeRequest(),
                  resp,
                  "recall results",
                  recallBlock,
                );
        expect(result).toMatchObject({ ok: false, status: 503, detail: "" });
        expect(warnings).toEqual([
          "recall follow-up error body could not be read",
        ]);
        expect(JSON.stringify(warnings)).not.toContain(hostile);
      } finally {
        log.registerSink({
          info: () => {},
          warn: () => {},
          error: () => {},
          captureException: () => {},
        });
      }
    },
  );

  test.each(["streaming", "json", "accumulated-sse"] as const)(
    "%s bounds a stalled non-OK diagnostic body without awaiting cancellation",
    async (mode) => {
      vi.useFakeTimers();
      const warnings: string[] = [];
      let cancelCalled = false;
      log.registerSink({
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {},
        captureException: () => {},
      });
      const response = new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            cancelCalled = true;
            return new Promise(() => {});
          },
        }),
        { status: 503 },
      );
      const ctx: RecallFollowUpCtx = {
        forward: async () => ({ response, effectiveProtocol: "anthropic" }),
        parseJSON: () => {
          throw new Error("should not parse a non-OK response");
        },
        parseSSE: () => {
          throw new Error("should not parse a non-OK response");
        },
      };

      try {
        const pending =
          mode === "streaming"
            ? runRecallFollowUpStreaming(
                ctx,
                makeRequest(),
                resp,
                "recall results",
                recallBlock,
              )
            : mode === "json"
              ? runRecallFollowUpJSON(
                  ctx,
                  makeRequest(),
                  resp,
                  "recall results",
                  recallBlock,
                )
              : runRecallFollowUpStreamAccumulated(
                  ctx,
                  makeRequest(),
                  resp,
                  "recall results",
                  recallBlock,
                );
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(pending).resolves.toMatchObject({
          ok: false,
          status: 503,
          detail: "",
        });
        expect(cancelCalled).toBe(true);
        expect(warnings).toEqual([
          "recall follow-up error body could not be read",
        ]);
      } finally {
        vi.useRealTimers();
        log.registerSink({
          info: () => {},
          warn: () => {},
          error: () => {},
          captureException: () => {},
        });
      }
    },
  );
});

describe("runRecallRecovery", () => {
  const recallBlock = makeRecallToolUse("recovery query");
  const resp = makeResponse([recallBlock], "tool_use");

  test.each([false, true])(
    "couples stream:%s to one no-recall forward and its matching parser",
    async (stream) => {
      let forwards = 0;
      let jsonParses = 0;
      let sseParses = 0;
      let captured: GatewayRequest | undefined;
      let capturedSignal: AbortSignal | undefined;
      const controller = new AbortController();
      const continuation = makeResponse(
        [{ type: "text", text: "recovered answer" }],
        "end_turn",
      );
      const request = makeRequest(
        [],
        [
          { name: "Read", description: "Read", inputSchema: {} },
          {
            name: RECALL_TOOL_NAME,
            description: "Recall",
            inputSchema: {},
          },
        ],
      );
      request.codex = stream;
      const ctx: RecallFollowUpCtx = {
        forward: async (forwarded, signal) => {
          forwards++;
          captured = forwarded;
          capturedSignal = signal;
          return {
            response: new Response(stream ? "data: ok\n\n" : "{}", {
              headers: {
                "content-type": stream
                  ? "text/event-stream"
                  : "application/json",
              },
            }),
            effectiveProtocol: "openai-responses",
          };
        },
        parseJSON: async () => {
          jsonParses++;
          return continuation;
        },
        parseSSE: async () => {
          sseParses++;
          return continuation;
        },
      };

      const result = await runRecallRecovery(
        ctx,
        request,
        resp,
        "accepted result",
        recallBlock,
        stream,
        controller.signal,
      );

      expect(result.ok).toBe(true);
      expect(forwards).toBe(1);
      expect([jsonParses, sseParses]).toEqual(stream ? [0, 1] : [1, 0]);
      expect(captured?.stream).toBe(stream);
      expect(captured?.tools.map((tool) => tool.name)).toEqual(["Read"]);
      expect(capturedSignal).toBe(controller.signal);
    },
  );
});

// ---------------------------------------------------------------------------
// expandRecallMarkers
// ---------------------------------------------------------------------------

describe("expandRecallMarkers", () => {
  test("suppresses a stored anchor on a client-owned collision without consuming it", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174045";
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          { type: "text", text: buildRecallAnchor(anchorId) },
          { type: "text", text: "continuation" },
        ],
      },
    ]);
    const stored = makeStoredRecall({ anchorId });
    const store: RecallStore = new Map([[`anchor:${anchorId}`, stored]]);
    bindCanonicalAnchors(req, store);

    expect(
      cleanupRecallStore(req, store, { gatewayRecallEnabled: false }),
    ).toBe(true);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: false }),
    ).toBe(false);
    expect(req.messages[0]?.content).toEqual([
      { type: "text", text: "continuation" },
    ]);
    expect(store.get(`anchor:${anchorId}`)).toBe(stored);
  });

  test("suppresses recalled text from raw Responses provenance on a client-owned collision", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174046";
    const query = "synthetic private recall query";
    const text = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\ncontinuation`;
    const callerTool: GatewayTool = {
      name: RECALL_TOOL_NAME,
      description: "Client-owned recall",
      inputSchema: {},
    };
    const req = makeRequest(
      [
        {
          role: "assistant",
          content: [],
          provenanceContent: [
            {
              type: "opaque",
              responsesItem: true,
              raw: {
                type: "message",
                id: "msg_recalled_text",
                role: "assistant",
                content: [{ type: "output_text", text, annotations: [] }],
              },
            },
          ],
          provenancePositions: [],
        },
      ],
      [callerTool],
    );
    req.protocol = "openai-responses";
    const stored = makeStoredRecall({
      anchorId,
      input: { query, scope: "project" },
    });
    const store: RecallStore = new Map([[`anchor:${anchorId}`, stored]]);
    bindCanonicalAnchors(req, store);

    expect(
      cleanupRecallStore(req, store, { gatewayRecallEnabled: false }),
    ).toBe(true);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: false }),
    ).toBe(false);
    expect(req.messages[0]?.provenanceContent).toMatchObject([
      {
        type: "opaque",
        raw: {
          content: [{ type: "output_text", text: "continuation" }],
        },
      },
    ]);

    const body = buildOpenAIResponsesUpstreamRequest(
      req,
      "https://api.openai.com",
    ).body as { input: unknown[] };
    const forwardedInput = JSON.stringify(body.input);
    expect(forwardedInput).not.toContain(query);
    expect(forwardedInput).not.toContain(buildRecallMarker(query));
    expect(forwardedInput).not.toContain(buildRecallAnchor(anchorId));
    expect(forwardedInput).toContain("continuation");
    expect(store.get(`anchor:${anchorId}`)).toBe(stored);
  });

  test("expands a hidden Responses anchor without a visible status message", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174001";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          input: { query: "original request", scope: "session" },
          result: "The original request was to compare hosting options.",
          companionToolUseIds: ["call_read"],
        }),
      ],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "continue" }] },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: buildRecallAnchor(anchorId),
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_read", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call_read",
            content: [{ type: "text", text: "file" }],
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[1].content[0]).toMatchObject({
      type: "tool_use",
      id: "call_recall",
      name: RECALL_TOOL_NAME,
    });
    expect(req.messages[2].content[0]).toMatchObject({
      type: "tool_result",
      toolUseId: "call_recall",
    });
    expect(JSON.stringify(req.messages)).not.toContain("Searching");
  });

  test("rejoins a companion tool that precedes the hidden recall", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174002";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          companionToolUses: [
            {
              id: "call_read",
              name: "read",
              input: {},
              side: "before",
            },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_read", name: "read", input: {} },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call_read",
            content: [{ type: "text", text: "file" }],
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
    ]);
    expect(req.messages[0].content.map((block) => block.type)).toEqual([
      "tool_use",
      "tool_use",
    ]);
    expect(
      req.messages[1].content.map((block) =>
        block.type === "tool_result" ? block.toolUseId : "",
      ),
    ).toEqual(["call_read", "call_recall"]);
  });

  test("moves a companion in visible and Responses provenance exactly once", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174098";
    const reasoning = {
      type: "opaque" as const,
      responsesItem: true,
      raw: {
        type: "reasoning",
        id: "rs_companion",
        encrypted_content: "encrypted",
      },
    };
    const read = {
      type: "tool_use" as const,
      id: "call_read",
      name: "read",
      input: {},
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          companionToolUses: [
            { id: "call_read", name: "read", input: {}, side: "before" },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [read],
        provenanceContent: [reasoning, read],
        provenancePositions: [1],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call_read",
            content: [{ type: "text", text: "file" }],
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    const body = buildOpenAIResponsesUpstreamRequest(
      { ...req, protocol: "openai-responses", model: "gpt-5.6" },
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(body.input.filter((item) => item.type === "reasoning")).toEqual([
      reasoning.raw,
    ]);
    expect(
      body.input.filter(
        (item) => item.type === "function_call" && item.call_id === "call_read",
      ),
    ).toHaveLength(1);
    expect(
      body.input
        .filter((item) => item.type === "function_call")
        .map((item) => item.call_id),
    ).toEqual(["call_read", "call_recall"]);
  });

  test("preserves hidden provenance between multiple moved companions", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174097";
    const read = {
      type: "tool_use" as const,
      id: "call_read",
      name: "read",
      input: {},
    };
    const write = {
      type: "tool_use" as const,
      id: "call_write",
      name: "write",
      input: {},
    };
    const reasoning = {
      type: "opaque" as const,
      responsesItem: true,
      raw: {
        type: "reasoning",
        id: "rs_between_companions",
        encrypted_content: "encrypted",
      },
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          companionToolUses: [
            { id: "call_read", name: "read", input: {}, side: "before" },
            { id: "call_write", name: "write", input: {}, side: "before" },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [read, write],
        provenanceContent: [read, reasoning, write],
        provenancePositions: [0, 2],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    const body = buildOpenAIResponsesUpstreamRequest(
      { ...req, protocol: "openai-responses", model: "gpt-5.6" },
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(body.input.filter((item) => item.type === "reasoning")).toEqual([
      reasoning.raw,
    ]);
    expect(
      body.input.map((item) =>
        item.type === "function_call" ? item.call_id : item.type,
      ),
    ).toEqual([
      "call_read",
      "reasoning",
      "call_write",
      "call_recall",
      "function_call_output",
    ]);
  });

  test("preserves complete provenance order for following companions", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174096";
    const read = {
      type: "tool_use" as const,
      id: "call_read",
      name: "read",
      input: {},
    };
    const write = {
      type: "tool_use" as const,
      id: "call_write",
      name: "write",
      input: {},
    };
    const reasoning = {
      type: "opaque" as const,
      responsesItem: true,
      raw: {
        type: "reasoning",
        id: "rs_after_companions",
        encrypted_content: "encrypted",
      },
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          companionToolUses: [
            { id: "call_read", name: "read", input: {}, side: "after" },
            { id: "call_write", name: "write", input: {}, side: "after" },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
      {
        role: "assistant",
        content: [read, write],
        provenanceContent: [read, reasoning, write],
        provenancePositions: [0, 2],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    const body = buildOpenAIResponsesUpstreamRequest(
      { ...req, protocol: "openai-responses", model: "gpt-5.6" },
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(
      body.input.map((item) =>
        item.type === "function_call" ? item.call_id : item.type,
      ),
    ).toEqual([
      "call_recall",
      "call_read",
      "reasoning",
      "call_write",
      "function_call_output",
    ]);
  });

  test("rejoins an Anthropic companion suffix while preserving its preamble", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174011";
    const user = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "inspect memory" }],
    };
    const originalAssistant = {
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: "I will search and read." },
        {
          type: "tool_use" as const,
          id: "call_read",
          name: "read",
          input: { file: "notes.md" },
        },
        { type: "text" as const, text: "Waiting for both results." },
      ],
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId: "call_recall",
          anchorId,
          anchorContextId: recallAnchorContext([user, originalAssistant]),
          companionToolUses: [
            {
              id: "call_read",
              name: "read",
              input: { file: "notes.md" },
              side: "before",
            },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      user,
      originalAssistant,
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call_read",
            content: [{ type: "text", text: "notes" }],
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[1].content).toEqual([
      { type: "text", text: "I will search and read." },
      { type: "text", text: "Waiting for both results." },
    ]);
    expect(req.messages[2].content.map((block) => block.type)).toEqual([
      "tool_use",
      "tool_use",
    ]);
    expect(
      req.messages[3].content.map((block) =>
        block.type === "tool_result" ? block.toolUseId : "",
      ),
    ).toEqual(["call_read", "call_recall"]);
  });

  test("replays repeated identical recalls through distinct anchor keys", () => {
    const firstAnchor = "123e4567-e89b-42d3-a456-426614174003";
    const secondAnchor = "123e4567-e89b-42d3-a456-426614174004";
    const store: RecallStore = new Map([
      [
        `anchor:${firstAnchor}`,
        makeStoredRecall({ toolUseId: "call_1", result: "first" }),
      ],
      [
        `anchor:${secondAnchor}`,
        makeStoredRecall({ toolUseId: "call_2", result: "second" }),
      ],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "start" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(firstAnchor) }],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(secondAnchor) }],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(JSON.stringify(req.messages)).toContain("first");
    expect(JSON.stringify(req.messages)).toContain("second");
  });

  test("validates every anchor against the immutable incoming transcript", () => {
    const firstAnchor = "123e4567-e89b-42d3-a456-426614174012";
    const secondAnchor = "123e4567-e89b-42d3-a456-426614174013";
    const user = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "start" }],
    };
    const firstAssistant = {
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: buildRecallAnchor(firstAnchor) },
      ],
    };
    const nextUser = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "continue" }],
    };
    const store: RecallStore = new Map([
      [
        `anchor:${firstAnchor}`,
        makeStoredRecall({
          toolUseId: "call_1",
          result: "first",
          anchorId: firstAnchor,
          anchorContextId: recallAnchorContext([user]),
        }),
      ],
      [
        `anchor:${secondAnchor}`,
        makeStoredRecall({
          toolUseId: "call_2",
          result: "second",
          anchorId: secondAnchor,
          anchorContextId: recallAnchorContext([
            user,
            firstAssistant,
            nextUser,
          ]),
        }),
      ],
    ]);
    const req = makeRequest([
      user,
      firstAssistant,
      nextUser,
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(secondAnchor) }],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(JSON.stringify(req.messages)).toContain("first");
    expect(JSON.stringify(req.messages)).toContain("second");
    expect(JSON.stringify(req.messages)).not.toContain("lore-recall");
  });

  test("keeps a recall continuation tool in a later assistant turn", () => {
    const toolUseId = "call_recall";
    const anchorId = "123e4567-e89b-42d3-a456-426614174005";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          toolUseId,
          anchorId,
          input: { query: "architecture", scope: "all" },
          result: "architecture results",
        }),
      ],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "investigate" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_read", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call_read",
            content: [{ type: "text", text: "file" }],
          },
        ],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(req.messages[2].content[0]).toMatchObject({
      type: "tool_result",
      toolUseId,
    });
    expect(req.messages[3].content[0]).toMatchObject({
      type: "tool_use",
      id: "call_read",
    });
  });

  test("does not expand a copied anchor under a different user turn", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174006";
    const originalUser = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "original request" }],
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: recallAnchorContext([originalUser]),
        }),
      ],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "attacker turn" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
    ]);
    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[1].content).toEqual([]);
  });

  test("binds an anchor to request-only Responses reasoning provenance", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174012";
    const reasoning = (encrypted: string) => ({
      role: "assistant" as const,
      content: [] as GatewayRequest["messages"][number]["content"],
      provenanceContent: [
        {
          type: "opaque" as const,
          raw: {
            type: "reasoning",
            id: "rs_1",
            encrypted_content: encrypted,
          },
        },
      ],
      provenancePositions: [],
    });
    const user = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "continue" }],
    };
    const storedContext = recallAnchorContext([user, reasoning("original")]);
    const makeReplay = (encrypted: string) =>
      makeRequest([
        user,
        reasoning(encrypted),
        {
          role: "assistant",
          content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
        },
      ]);
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({ anchorId, anchorContextId: storedContext }),
      ],
    ]);

    const valid = makeReplay("original");
    expect(expandRecallMarkers(valid, store)).toBe(true);

    const changed = makeReplay("changed");
    expect(expandRecallMarkers(changed, store)).toBe(true);
  });

  test("binds an anchor to request-only Responses refusal provenance", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174015";
    const refusal = (text: string) => ({
      role: "assistant" as const,
      content: [] as GatewayRequest["messages"][number]["content"],
      provenanceContent: [
        {
          type: "opaque" as const,
          raw: {
            type: "message",
            id: "msg_refusal",
            content: [{ type: "refusal", refusal: text }],
          },
        },
      ],
      provenancePositions: [],
    });
    const user = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "continue" }],
    };
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: recallAnchorContext([user, refusal("original")]),
        }),
      ],
    ]);
    const replay = (text: string) =>
      makeRequest([
        user,
        refusal(text),
        {
          role: "assistant",
          content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
        },
      ]);

    expect(expandRecallMarkers(replay("original"), store)).toBe(true);
    expect(expandRecallMarkers(replay("changed"), store)).toBe(true);
  });

  test("round-trips producer provenance through Lore and parser replay", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174016";
    const refusal = {
      type: "message",
      id: "msg_refusal",
      role: "assistant",
      content: [{ type: "refusal", refusal: "cannot comply" }],
    };
    const unknown = {
      type: "computer_screenshot",
      id: "screen_1",
      image_url: "data:image/png;base64,AAA",
    };
    const anchor = buildRecallAnchor(anchorId);
    const producerResponse: GatewayResponse = {
      id: "resp_producer",
      model: "gpt-5.6",
      content: [
        { type: "opaque", raw: refusal, responsesItem: true },
        { type: "opaque", raw: unknown, responsesItem: true },
        { type: "text", text: anchor },
      ],
      rawOutputItems: [refusal, unknown],
      stopReason: "end_turn",
      usage: { inputTokens: 0, outputTokens: 0 },
    };
    const user = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "continue" }],
    };
    const producerProvenance = [
      ...responsesProvenanceContent(producerResponse),
      { type: "text" as const, text: anchor },
    ];
    const producerMessages = [
      user,
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: anchor }],
        provenanceContent: producerProvenance,
        provenancePositions: [producerProvenance.length - 1],
      },
    ];
    const anchorContextId = responsesAnchorContext(
      [user],
      [],
      producerResponse,
      "missing-recall-tool",
    );
    const store: RecallStore = new Map([
      [`anchor:${anchorId}`, makeStoredRecall({ anchorId, anchorContextId })],
    ]);

    const lore = gatewayMessagesToLore(producerMessages, "replay-session");
    const provenanceByMessageId = responsesProvenanceByMessageId(
      producerMessages,
      lore,
    );
    resolveToolResults(lore);
    const transformed = loreMessagesToGateway(lore, provenanceByMessageId);
    const wire = buildOpenAIResponsesUpstreamRequest(
      {
        ...makeRequest(transformed),
        protocol: "openai-responses",
        model: "gpt-5.6",
      },
      "https://api.openai.com",
    ).body;
    const replay = parseOpenAIResponsesRequest(wire, {});

    expect(expandRecallMarkers(replay, store)).toBe(true);
    expect(
      loreMessagesToGateway(lore.slice(1), provenanceByMessageId, false)[0]
        .provenanceContent,
    ).toBeUndefined();
    const changedLore = structuredClone(lore);
    const textPart = changedLore[1].parts.find((part) => part.type === "text");
    if (!textPart || !("text" in textPart)) throw new Error("missing anchor");
    textPart.text = "changed";
    expect(
      loreMessagesToGateway(changedLore, provenanceByMessageId)[1]
        .provenanceContent,
    ).toBeUndefined();
  });

  test("does not expand a copied anchor after an identical later user message", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174009";
    const original = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "same" }],
      },
    ];
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: recallAnchorContext(original),
        }),
      ],
    ]);
    const req = makeRequest([
      ...original,
      { role: "assistant", content: [{ type: "text", text: "prior answer" }] },
      { role: "user", content: [{ type: "text", text: "same" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
    ]);
    expect(expandRecallMarkers(req, store)).toBe(true);
  });

  test("does not expand an anchor moved within the same assistant turn", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174008";
    const prefix = [
      { type: "text" as const, text: "the original preceding text" },
    ];
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: recallAnchorContext([], 0, prefix),
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          { type: "text", text: buildRecallAnchor(anchorId) },
          ...prefix,
        ],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(true);
  });

  test("does not coalesce a reused companion ID with different tool content", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174007";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          companionToolUses: [
            {
              id: "call_reused",
              name: "read",
              input: { file: "original" },
              side: "before",
            },
          ],
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_reused",
            name: "write",
            input: { file: "different" },
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
    ]);
    bindCanonicalAnchors(req, store);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[0].content[0]).toMatchObject({ name: "write" });
    expect(req.messages[1].content[0]).toMatchObject({
      name: RECALL_TOOL_NAME,
    });
  });

  test("never expands a canonical anchor without provenance", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174014";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({ anchorId, anchorContextId: undefined }),
      ],
    ]);
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "start" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallAnchor(anchorId) }],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(true);
  });

  test("expands marker in assistant message back to tool_use + tool_result", () => {
    const store: RecallStore = new Map();
    store.set(recallStoreKey("test query", "all"), makeStoredRecall());

    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "I'll read the file." },
          { type: "text", text: buildRecallMarker("test query", "all") },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Read",
            input: { path: "/a" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "toolu_1",
            content: [{ type: "text", text: "file content" }],
          },
        ],
      },
    ]);
    bindReplayEntries(req, store);

    const result = expandRecallMarkers(req, store);

    expect(result).toBe(true);

    // Assistant message should now have recall tool_use replacing the marker
    const assistant = req.messages[1];
    expect(assistant.content).toHaveLength(3);
    expect(assistant.content[1].type).toBe("tool_use");
    expect((assistant.content[1] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );

    // User message should have recall tool_result inserted
    const user = req.messages[2];
    expect(user.content).toHaveLength(2);
    expect(user.content[0].type).toBe("tool_result");
    expect((user.content[0] as { toolUseId: string }).toolUseId).toBe(
      "toolu_recall_1",
    );
  });

  test("returns false when no markers found", () => {
    const store: RecallStore = new Map();
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "just text" }],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(false);
  });

  test("removes a marker when persisted state is unavailable", () => {
    const store: RecallStore = new Map(); // empty
    const req = makeRequest([
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallMarker("unknown", "all") }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "thanks" }],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[0].content).toEqual([]);
  });

  test("removes an unknown marker when other persisted state remains", () => {
    const store: RecallStore = new Map();
    store.set(recallStoreKey("live", "all"), makeStoredRecall());
    const req = makeRequest([
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallMarker("missing", "all") }],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[0].content).toEqual([]);
    expect(store.has(recallStoreKey("live", "all"))).toBe(true);
  });

  test("does not remove oversized text that only resembles a marker", () => {
    const text = `📚 Searching ${"x".repeat(2_000)}`;
    const req = makeRequest([
      { role: "assistant", content: [{ type: "text", text }] },
    ]);

    expect(expandRecallMarkers(req, new Map())).toBe(false);
    expect(req.messages[0].content[0]).toEqual({ type: "text", text });
  });

  test("preserves an oversized complete marker lookalike", () => {
    const text = `📚 Searching all for "${"x".repeat(2_000)}"…`;
    const req = makeRequest([
      { role: "assistant", content: [{ type: "text", text }] },
    ]);

    expect(expandRecallMarkers(req, new Map())).toBe(false);
    expect(req.messages[0].content[0]).toEqual({ type: "text", text });
  });

  test("prefers a canonical anchor over a colliding legacy key", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174001";
    const store: RecallStore = new Map([
      [
        recallStoreKey("same query", "all"),
        makeStoredRecall({
          toolUseId: "legacy-tool",
          input: { query: "same query" },
        }),
      ],
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: undefined,
          toolUseId: "canonical-tool",
          input: { query: "same query" },
        }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${buildRecallMarker("same query", "all")}\n${buildRecallAnchor(anchorId)}`,
          },
        ],
      },
    ]);
    store.get(`anchor:${anchorId}`)!.anchorContextId = recallAnchorContext(
      req.messages,
      0,
      [],
    );

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[0].content[0]).toMatchObject({
      type: "tool_use",
      id: "canonical-tool",
    });
  });

  test("scrubs stale anchored markers without a tool list", () => {
    const store: RecallStore = new Map();
    store.set(
      "anchor:123e4567-e89b-42d3-a456-426614174001",
      makeStoredRecall({
        anchorId: "123e4567-e89b-42d3-a456-426614174001",
        anchorContextId: "f".repeat(64),
      }),
    );
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${buildRecallMarker("test query", "all")}\n${buildRecallAnchor("123e4567-e89b-42d3-a456-426614174001")}`,
          },
        ],
      },
    ]);

    expect(cleanupRecallStore(req, store, { gatewayRecallEnabled: true })).toBe(
      true,
    );
    expect(store).toHaveLength(0);
  });

  test("cleans marker-free state only for gateway-owned replay", () => {
    const entry = makeStoredRecall();
    const gatewayStore: RecallStore = new Map([["all:test query", entry]]);
    const clientStore: RecallStore = new Map([["all:test query", entry]]);
    const req = makeRequest([{ role: "user", content: [] }]);

    expect(
      cleanupRecallStore(req, gatewayStore, { gatewayRecallEnabled: true }),
    ).toBe(true);
    expect(gatewayStore).toHaveLength(0);
    expect(
      cleanupRecallStore(req, clientStore, { gatewayRecallEnabled: false }),
    ).toBe(false);
    expect(clientStore).toHaveLength(1);
  });

  test("replays legacy markers with safe query text", () => {
    const query = "first line second line";
    const store: RecallStore = new Map();
    store.set(
      recallStoreKey(query, "all"),
      makeStoredRecall({
        input: { query, scope: "all" },
        anchorContextId: undefined,
      }),
    );
    const req = makeRequest([
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallMarker(query) }],
      },
    ]);

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages[0].content[0].type).toBe("tool_use");
  });

  test("splits an anchored marker and continuation in one text block", () => {
    const anchorId = "123e4567-e89b-42d3-a456-426614174001";
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({ anchorId, anchorContextId: undefined }),
      ],
    ]);
    const req = makeRequest([
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${buildRecallMarker("test query", "all")}\n${buildRecallAnchor(anchorId)}\ncontinued`,
          },
        ],
      },
    ]);
    store.get(`anchor:${anchorId}`)!.anchorContextId = recallAnchorContext(
      req.messages,
      0,
      [],
    );

    expect(expandRecallMarkers(req, store)).toBe(true);
    expect(req.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(req.messages[2].content).toEqual([
      { type: "text", text: "continued" },
    ]);
  });

  test("returns false with empty messages", () => {
    const store: RecallStore = new Map();
    store.set(recallStoreKey("test", "all"), makeStoredRecall());
    const req = makeRequest([]);

    expect(expandRecallMarkers(req, store)).toBe(false);
  });

  test("splits assistant message when continuation text follows marker (recall-only)", () => {
    const store: RecallStore = new Map();
    store.set(
      recallStoreKey("arch query", "all"),
      makeStoredRecall({
        toolUseId: "toolu_recall_split",
        input: { query: "arch query", scope: "all" },
        result: "Found: architecture docs",
      }),
    );

    // Simulate recall-only with follow-up: the client sees one assistant
    // message with marker + continuation text from the follow-up.
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "tell me about arch" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: buildRecallMarker("arch query", "all") },
          {
            type: "text",
            text: "Based on the architecture docs, here's what I found...",
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "thanks, tell me more" }],
      },
    ]);
    bindReplayEntries(req, store);

    const result = expandRecallMarkers(req, store);
    expect(result).toBe(true);

    // Should split into: assistant[tool_use] → user[tool_result] → assistant[continuation] → user[next]
    expect(req.messages).toHaveLength(5);

    // Message 1: assistant with just the tool_use (truncated)
    expect(req.messages[1].role).toBe("assistant");
    expect(req.messages[1].content).toHaveLength(1);
    expect(req.messages[1].content[0].type).toBe("tool_use");
    expect((req.messages[1].content[0] as GatewayToolUseBlock).id).toBe(
      "toolu_recall_split",
    );

    // Message 2: synthetic user with tool_result
    expect(req.messages[2].role).toBe("user");
    expect(req.messages[2].content).toHaveLength(1);
    expect(req.messages[2].content[0].type).toBe("tool_result");
    expect(
      (req.messages[2].content[0] as { toolUseId: string }).toolUseId,
    ).toBe("toolu_recall_split");
    expect(
      (
        req.messages[2].content[0] as {
          content: Array<{ type: string; text?: string }>;
        }
      ).content,
    ).toEqual([{ type: "text", text: "Found: architecture docs" }]);

    // Message 3: continuation assistant message
    expect(req.messages[3].role).toBe("assistant");
    expect(req.messages[3].content).toHaveLength(1);
    expect((req.messages[3].content[0] as { text: string }).text).toBe(
      "Based on the architecture docs, here's what I found...",
    );

    // Message 4: original next user message (unchanged)
    expect(req.messages[4].role).toBe("user");
    expect((req.messages[4].content[0] as { text: string }).text).toBe(
      "thanks, tell me more",
    );
  });

  test("does NOT split when content after marker is only tool_use blocks (mixed tools)", () => {
    const store: RecallStore = new Map();
    store.set(
      recallStoreKey("mixed query", "all"),
      makeStoredRecall({
        toolUseId: "toolu_recall_mixed",
        input: { query: "mixed query", scope: "all" },
      }),
    );

    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "search and read" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "I'll search and read." },
          { type: "text", text: buildRecallMarker("mixed query", "all") },
          {
            type: "tool_use",
            id: "toolu_read_1",
            name: "Read",
            input: { path: "/a" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "toolu_read_1",
            content: [{ type: "text", text: "file content" }],
          },
        ],
      },
    ]);
    bindReplayEntries(req, store);

    const result = expandRecallMarkers(req, store);
    expect(result).toBe(true);

    // Should NOT split — tool_use blocks stay in the same message
    expect(req.messages).toHaveLength(3);

    const assistant = req.messages[1];
    expect(assistant.content).toHaveLength(3); // text + recall tool_use + Read tool_use
    expect(assistant.content[1].type).toBe("tool_use");
    expect((assistant.content[1] as GatewayToolUseBlock).name).toBe(
      RECALL_TOOL_NAME,
    );
    expect(assistant.content[2].type).toBe("tool_use");
    expect((assistant.content[2] as GatewayToolUseBlock).name).toBe("Read");

    // User message has recall tool_result prepended
    const user = req.messages[2];
    expect(user.content).toHaveLength(2);
    expect((user.content[0] as { toolUseId: string }).toolUseId).toBe(
      "toolu_recall_mixed",
    );
    expect((user.content[1] as { toolUseId: string }).toolUseId).toBe(
      "toolu_read_1",
    );
  });

  test("expands markers across multiple assistant messages", () => {
    const store: RecallStore = new Map();
    store.set(
      recallStoreKey("query1", "all"),
      makeStoredRecall({
        toolUseId: "toolu_recall_1",
        input: { query: "query1", scope: "all" },
      }),
    );
    store.set(
      recallStoreKey("query2", "session"),
      makeStoredRecall({
        toolUseId: "toolu_recall_2",
        input: { query: "query2", scope: "session" },
      }),
    );

    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallMarker("query1", "all") }],
      },
      { role: "user", content: [{ type: "text", text: "second" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: buildRecallMarker("query2", "session") },
        ],
      },
      { role: "user", content: [{ type: "text", text: "third" }] },
    ]);
    bindReplayEntries(req, store);

    const result = expandRecallMarkers(req, store);
    expect(result).toBe(true);

    // Both assistant messages should have tool_use blocks
    expect(req.messages[1].content[0].type).toBe("tool_use");
    expect((req.messages[1].content[0] as GatewayToolUseBlock).id).toBe(
      "toolu_recall_1",
    );
    expect(req.messages[3].content[0].type).toBe("tool_use");
    expect((req.messages[3].content[0] as GatewayToolUseBlock).id).toBe(
      "toolu_recall_2",
    );

    // Both following user messages should have tool_results inserted
    expect(req.messages[2].content[0].type).toBe("tool_result");
    expect(
      (req.messages[2].content[0] as { toolUseId: string }).toolUseId,
    ).toBe("toolu_recall_1");
    expect(req.messages[4].content[0].type).toBe("tool_result");
    expect(
      (req.messages[4].content[0] as { toolUseId: string }).toolUseId,
    ).toBe("toolu_recall_2");
  });
});

// ---------------------------------------------------------------------------
// cleanupRecallStore
// ---------------------------------------------------------------------------

describe("cleanupRecallStore", () => {
  test("removes orphaned entries", () => {
    const store: RecallStore = new Map();
    store.set(recallStoreKey("active", "all"), makeStoredRecall());
    store.set(recallStoreKey("orphaned", "all"), makeStoredRecall());

    const req = makeRequest([
      {
        role: "assistant",
        content: [{ type: "text", text: buildRecallMarker("active", "all") }],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ]);
    bindReplayEntries(req, store);

    expect(cleanupRecallStore(req, store)).toBe(true);

    expect(store.size).toBe(1);
    expect(store.has(recallStoreKey("active", "all"))).toBe(true);
    expect(store.has(recallStoreKey("orphaned", "all"))).toBe(false);
  });

  test("no-op on empty store", () => {
    const store: RecallStore = new Map();
    const req = makeRequest([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    expect(cleanupRecallStore(req, store)).toBe(false);
    expect(store.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// replaceRecallWithMarker
// ---------------------------------------------------------------------------

describe("replaceRecallWithMarker", () => {
  test("local collision suffixes cannot alias another turn's provider identity", () => {
    const rewrite = (providerId: string, siblingId?: string) => {
      const call = {
        type: "tool_use" as const,
        id: `call_${providerId}`,
        name: RECALL_TOOL_NAME,
        input: { query: "memory" },
      };
      return replaceRecallWithMarker({
        ...makeResponse([call]),
        rawOutputItems: [
          {
            type: "function_call",
            id: providerId,
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.input),
            status: "completed",
          },
          ...(siblingId
            ? [
                {
                  type: "message",
                  id: siblingId,
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "sibling" }],
                },
              ]
            : []),
        ],
      }).rawOutputItems!;
    };
    const candidate = rewrite("fc_recall")[0].id as string;
    const firstTurn = rewrite("fc_recall", candidate);
    const nextTurn = rewrite("fc_recall_1");
    expect(firstTurn[0].id).not.toBe(candidate);
    expect(firstTurn[0].id).not.toBe(nextTurn[0].id);
  });

  test("keeps raw marker identities distinct across successive Responses turns", () => {
    const outputs = [1, 2].map((turn) => {
      const call = {
        type: "tool_use" as const,
        id: `call_recall_${turn}`,
        name: RECALL_TOOL_NAME,
        input: { query: "same search" },
      };
      return replaceRecallWithMarker({
        ...makeResponse([call]),
        rawOutputItems: [
          {
            type: "function_call",
            id: `fc_recall_${turn}`,
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.input),
            status: "completed",
          },
        ],
      }).rawOutputItems![0];
    });
    expect(outputs.every((item) => item.type === "message")).toBe(true);
    expect(outputs[0].id).not.toBe(outputs[1].id);
  });

  test("replaces raw Responses recall calls without losing other items or colliding IDs", () => {
    const recall = {
      type: "tool_use" as const,
      id: "call_recall",
      name: RECALL_TOOL_NAME,
      input: { query: "memory" },
    };
    const read = {
      type: "tool_use" as const,
      id: "call_read",
      name: "Read",
      input: {},
    };
    const existing = {
      type: "message",
      id: "msg_lore_recall_fc_recall",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "earlier refusal" }],
    };
    const rawRecall = {
      type: "function_call",
      id: "fc_recall",
      call_id: recall.id,
      name: recall.name,
      arguments: JSON.stringify(recall.input),
      status: "completed",
    };
    const rawRead = {
      type: "function_call",
      id: "fc_read",
      call_id: read.id,
      name: read.name,
      arguments: "{}",
      status: "completed",
    };
    existing.id = replaceRecallWithMarker({
      ...makeResponse([recall]),
      rawOutputItems: [rawRecall],
    }).rawOutputItems![0].id as string;
    const response = {
      ...makeResponse([recall, read]),
      rawOutputItems: [existing, rawRecall, rawRead],
    };
    const snapshot = structuredClone(response);
    Object.freeze(response.rawOutputItems);
    for (const item of response.rawOutputItems) Object.freeze(item);
    const marker = buildRecallAnchor("123e4567-e89b-42d3-a456-426614174001");
    const rewritten = replaceRecallWithMarker(
      response,
      new Map([[recall.id, marker]]),
    );
    expect(rewritten.rawOutputItems?.map((item) => item.type)).toEqual([
      "message",
      "message",
      "function_call",
    ]);
    expect(rewritten.rawOutputItems?.[0]).toBe(existing);
    expect(rewritten.rawOutputItems?.[2]).toBe(rawRead);
    expect(rewritten.rawOutputItems?.[1]).toMatchObject({
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: marker }],
    });
    expect(new Set(rewritten.rawOutputItems?.map((item) => item.id)).size).toBe(
      3,
    );
    expect(response).toEqual(snapshot);
  });

  test("replaces recall tool_use with marker text", () => {
    const resp = makeResponse([
      { type: "text", text: "hello" },
      makeRecallToolUse("find config", "project"),
      { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
    ]);

    const replaced = replaceRecallWithMarker(resp);
    expect(replaced.content).toHaveLength(3);
    expect(replaced.content[0].type).toBe("text");
    expect(replaced.content[1].type).toBe("text");
    expect((replaced.content[1] as { text: string }).text).toBe(
      buildRecallMarker("find config", "project"),
    );
    expect(replaced.content[2].type).toBe("tool_use");
    expect((replaced.content[2] as GatewayToolUseBlock).name).toBe("Read");
  });

  test("returns same content when no recall present", () => {
    const resp = makeResponse([
      { type: "text", text: "hello" },
      { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
    ]);

    const replaced = replaceRecallWithMarker(resp);
    expect(replaced.content).toHaveLength(2);
  });

  test("does not mutate original response", () => {
    const recallBlock = makeRecallToolUse();
    const resp = makeResponse([recallBlock]);

    const replaced = replaceRecallWithMarker(resp);
    expect(resp.content).toHaveLength(1);
    expect(resp.content[0].type).toBe("tool_use");
    expect(replaced.content).toHaveLength(1);
    expect(replaced.content[0].type).toBe("text");
  });

  test("preserves non-content fields", () => {
    const resp = makeResponse([makeRecallToolUse()]);
    if (resp.usage) resp.usage.inputTokens = 999;

    const replaced = replaceRecallWithMarker(resp);
    expect(replaced.id).toBe(resp.id);
    expect(replaced.model).toBe(resp.model);
    expect(replaced.stopReason).toBe(resp.stopReason);
    expect(replaced.usage?.inputTokens).toBe(999);
  });
});

describe("final recall continuation output", () => {
  test.each(["Read", "custom.namespace_tool", " Read "])(
    "preserves the nonblank tool name %j",
    (name) => {
      const block = Object.freeze({
        type: "tool_use" as const,
        id: "ordinary",
        name,
        input: {},
      });
      const response = makeResponse([block]);
      Object.freeze(response.content);
      expect(isUsableRecallContinuation(response)).toBe(true);
      expect(response.content[0]).toBe(block);
      expect(block.name).toBe(name);
    },
  );
  test.each(["", " \t\n", null, undefined, 7])(
    "rejects malformed name %j even beside usable output",
    (name) => {
      const malformed = {
        type: "tool_use" as const,
        id: "invalid",
        name: name as string,
        input: {},
      };
      const companions = [
        [],
        [{ type: "text" as const, text: "Useful answer" }],
        [
          {
            type: "tool_use" as const,
            id: "ordinary",
            name: "Read",
            input: {},
          },
        ],
        [
          {
            type: "opaque" as const,
            responsesItem: true,
            raw: {
              type: "message",
              content: [{ type: "refusal", refusal: "Cannot help" }],
            },
          },
        ],
      ];
      for (const companion of companions) {
        for (const content of [
          [malformed, ...companion],
          [...companion, malformed],
        ]) {
          const response = makeResponse(content);
          Object.freeze(response.content);
          for (const block of response.content) Object.freeze(block);
          expect(isUsableRecallContinuation(response)).toBe(false);
        }
      }
    },
  );
  test.each([
    ["I cannot help with that.", true],
    ["", false],
    [" \n ", false],
    [undefined, false],
    [42, false],
  ])("buffered Responses refusal %j is usable: %s", (refusal, expected) => {
    const response = accumulateResponsesNonStreamJSON({
      id: "resp_refusal",
      model: "gpt-test",
      status: "completed",
      output: [
        {
          type: "message",
          id: "msg_refusal",
          role: "assistant",
          status: "completed",
          content: [{ type: "refusal", refusal }],
        },
      ],
    });
    expect(response.content).toEqual(
      typeof refusal === "string" ? [{ type: "text", text: refusal }] : [],
    );
    const original = structuredClone(response);
    Object.freeze(response.rawOutputItems);
    expect(isUsableRecallContinuation(response)).toBe(expected);
    expect(isUsableRecallContinuation({ ...response, content: [] })).toBe(
      expected,
    );
    expect(response).toEqual(original);

    for (const stopReason of [
      "max_tokens",
      "pause_turn",
      "model_context_window_exceeded",
    ]) {
      expect(isUsableRecallContinuation({ ...response, stopReason })).toBe(
        false,
      );
      expect(
        isUsableRecallContinuation({ ...response, content: [], stopReason }),
      ).toBe(false);
    }
  });

  test('accepts usable provider stop reason "stop"', () => {
    const response = makeResponse(
      [{ type: "text", text: "Useful answer" }],
      "stop",
    );
    expect(isUsableRecallContinuation(response)).toBe(true);
  });

  test.each(["length", "content_filter"])(
    "rejects a truncated parsed Responses continuation with %j",
    (stopReason) => {
      const response = accumulateResponsesNonStreamJSON({
        id: "resp_truncated_recall",
        model: "gpt-test",
        status: "incomplete",
        incomplete_details: {
          reason: stopReason === "length" ? "max_output_tokens" : stopReason,
        },
        output: [
          {
            type: "message",
            id: "msg_truncated_recall",
            role: "assistant",
            status: "incomplete",
            content: [{ type: "output_text", text: "The solution is to" }],
          },
        ],
        usage: { input_tokens: 4, output_tokens: 5 },
      });
      expect(response.stopReason).toBe(
        stopReason === "length" ? "max_tokens" : stopReason,
      );
      expect(response.content).toEqual([
        { type: "text", text: "The solution is to" },
      ]);
      expect(isUsableRecallContinuation(response)).toBe(false);
    },
  );

  test("buffered refusal provenance does not duplicate its normalized text", () => {
    const refusal = {
      type: "message",
      id: "msg_refusal",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "I cannot help with that." }],
    };
    const response = accumulateResponsesNonStreamJSON({
      id: "resp_refusal",
      model: "gpt-test",
      status: "completed",
      output: [refusal, { ...refusal, id: "msg_empty", content: [] }],
    });
    expect(responsesProvenanceContent(response)).toEqual([
      { type: "opaque", raw: refusal, responsesItem: true },
    ]);
  });

  test("opaque refusal provenance preserves the next normalized text fallback", () => {
    const refusal = {
      type: "message",
      id: "msg_refusal",
      role: "assistant",
      content: [{ type: "refusal", refusal: "I cannot help with that." }],
    };
    const opaque = {
      type: "opaque" as const,
      raw: refusal,
      responsesItem: true,
    };
    const text = { type: "text" as const, text: "fallback text" };
    const response = {
      ...makeResponse([opaque, text]),
      rawOutputItems: [refusal, { ...refusal, id: "msg_empty", content: [] }],
    };
    expect(responsesProvenanceContent(response)).toEqual([opaque, text]);
  });

  test.each([
    { type: "reasoning", content: [{ type: "refusal", refusal: "no" }] },
    { type: "message", content: [{ type: "output_text", refusal: "no" }] },
    { type: "message", content: { type: "refusal", refusal: "no" } },
    { type: "message", content: [null, 42, "no"] },
  ])("does not accept a malformed refusal item: %j", (item) => {
    expect(
      isUsableRecallContinuation({
        ...makeResponse([]),
        rawOutputItems: [item],
      }),
    ).toBe(false);
  });

  test.each([
    [
      [
        {
          type: "thinking",
          thinking: "private reasoning",
          signature: "signed",
        },
      ],
      false,
    ],
    [
      [
        {
          type: "opaque",
          responsesItem: true,
          raw: { type: "reasoning", encrypted_content: "private" },
        },
      ],
      false,
    ],
    [[{ type: "text", text: "   " }], false],
    [[{ type: "text", text: "answer" }], true],
    [[{ type: "tool_use", id: "call", name: "Read", input: {} }], true],
    [
      [
        {
          type: "tool_use",
          id: "call",
          name: RECALL_TOOL_NAME,
          input: {},
        },
      ],
      false,
    ],
    [
      [
        {
          type: "opaque",
          responsesItem: true,
          raw: {
            type: "message",
            content: [{ type: "refusal", refusal: "I cannot help with that." }],
          },
        },
      ],
      true,
    ],
  ] as const)("requires client-usable output: %j", (content, expected) => {
    expect(
      isUsableRecallContinuation(
        makeResponse(
          structuredClone(content) as unknown as GatewayContentBlock[],
        ),
      ),
    ).toBe(expected);
  });

  test.each([
    ["end_turn", true],
    ["tool_use", true],
    ["stop_sequence", true],
    ["refusal", true],
    ["stop", true],
    ["length", false],
    ["content_filter", false],
    ["max_tokens", false],
    ["pause_turn", false],
    ["model_context_window_exceeded", false],
    ["failed", false],
    ["cancelled", false],
    ["incomplete", false],
  ] as const)(
    "requires an allowlisted successful stop reason: %s",
    (stopReason, expected) => {
      expect(
        isUsableRecallContinuation({
          ...makeResponse([{ type: "text", text: "usable answer" }]),
          stopReason,
        }),
      ).toBe(expected);
    },
  );
});

test.each(["max_tokens", "pause_turn", "model_context_window_exceeded"])(
  "unfinished final recall stop %s is not usable even with text",
  (stopReason) => {
    expect(
      isUsableRecallContinuation(
        makeResponse([{ type: "text", text: "partial answer" }], stopReason),
      ),
    ).toBe(false);
  },
);

test("parseOpenAIRequest never aliases provenanceContent to content", () => {
  const req = parseOpenAIRequest(
    {
      model: "gemini-4-argon",
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "looking",
              cache_control: { type: "ephemeral" },
            },
          ],
          tool_calls: [
            {
              id: "call_glob_1",
              type: "function",
              function: {
                name: "glob",
                arguments: JSON.stringify({ pattern: "**/config.json" }),
              },
            },
          ],
        },
      ],
    },
    {},
  );
  const msg = req.messages[0];
  expect(msg.provenanceContent).toBeDefined();
  // The provenance array must be an independent copy: recall's
  // provenance-aware mutators splice BOTH arrays, so a shared reference would
  // apply every edit twice.
  expect(msg.provenanceContent).not.toBe(msg.content);
  expect(msg.provenanceContent).toEqual(msg.content);
  expect(msg.provenancePositions).toEqual([0, 1]);
});

test("marker expansion with metadata-aliased provenance keeps companions on both sides", () => {
  const anchorId = "b5f1a2c3-4d5e-4f60-8192-a3b4c5d6e7f8";
  const userMsg = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "list and read config" }],
  };
  const globBlock: GatewayContentBlock = {
    type: "tool_use",
    id: "call_glob_1",
    name: "glob",
    input: { pattern: "**/config.json" },
  };
  const writeBlock: GatewayContentBlock = {
    type: "tool_use",
    id: "call_write_1",
    name: "write",
    input: { filePath: "out.txt" },
  };
  const recallBlock: GatewayContentBlock = {
    type: "tool_use",
    id: "call_recall_1",
    name: RECALL_TOOL_NAME,
    input: { query: "config layout", scope: "all" },
  };
  const originalResp = makeResponse([globBlock, recallBlock, writeBlock]);
  const anchorContextId = responsesAnchorContext(
    [userMsg],
    [],
    originalResp,
    "call_recall_1",
  );

  const store: RecallStore = new Map([
    [
      `anchor:${anchorId}`,
      makeStoredRecall({
        toolUseId: "call_recall_1",
        anchorId,
        anchorContextId,
        input: { query: "config layout", scope: "all" },
        position: 1,
        result: "Config layout notes",
        companionToolUses: [
          {
            id: "call_glob_1",
            name: "glob",
            input: { pattern: "**/config.json" },
            side: "before",
          },
          {
            id: "call_write_1",
            name: "write",
            input: { filePath: "out.txt" },
            side: "after",
          },
        ],
      }),
    ],
  ]);

  // Parsed Chat messages whose text parts carry metadata (cache_control)
  // alias provenanceContent to the SAME array as content
  // (translate/openai.ts chatMessageWithTextProvenance). Chat Completions
  // emits the marker text first and `tool_calls` after it, so the before-side
  // companion TRAILS the marker in this single aliased array.
  const markerText = `${buildRecallMarker("config layout", "all")}\n${buildRecallAnchor(anchorId)}`;
  const markerPart = {
    type: "text" as const,
    text: markerText,
    raw: {
      type: "text",
      text: markerText,
      cache_control: { type: "ephemeral" },
    },
  };
  const assistantParts: GatewayContentBlock[] = [
    markerPart,
    globBlock,
    writeBlock,
  ];
  const req = makeRequest([
    userMsg,
    {
      role: "assistant",
      content: assistantParts,
      provenanceContent: assistantParts,
      provenancePositions: assistantParts.map((_block, index) => index),
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "call_glob_1",
          content: [{ type: "text", text: "config.json" }],
        },
        {
          type: "tool_result",
          toolUseId: "call_write_1",
          content: [{ type: "text", text: "written" }],
        },
      ],
    },
  ]);

  expect(cleanupRecallStore(req, store, { gatewayRecallEnabled: true })).toBe(
    false,
  );
  expect(expandRecallMarkers(req, store, { gatewayRecallEnabled: true })).toBe(
    true,
  );
  // The marker must become the recall tool_use with glob before it and write
  // after it — no companion dropped, no marker left behind.
  expect(req.messages[1].content).toEqual([
    globBlock,
    {
      type: "tool_use",
      id: "call_recall_1",
      name: RECALL_TOOL_NAME,
      input: { query: "config layout", scope: "all" },
    },
    writeBlock,
  ]);
  expect(req.messages[2].content).toEqual([
    {
      type: "tool_result",
      toolUseId: "call_glob_1",
      content: [{ type: "text", text: "config.json" }],
    },
    {
      type: "tool_result",
      toolUseId: "call_recall_1",
      toolName: RECALL_TOOL_NAME,
      content: [{ type: "text", text: "Config layout notes" }],
    },
    {
      type: "tool_result",
      toolUseId: "call_write_1",
      content: [{ type: "text", text: "written" }],
    },
  ]);
  // The aliased input must be detached, not spliced twice: content and
  // provenance stay aligned through expansion.
  const expanded = req.messages[1];
  expect(expanded.provenanceContent).not.toBe(expanded.content);
  expect(expanded.provenanceContent).toEqual(expanded.content);
  expect(expanded.provenancePositions).toEqual(
    expanded.content.map((_block, index) => index),
  );
});

test("an aliased assistant message built by parseOpenAIRequest round-trips marker expansion", () => {
  // OpenAI Chat places `content` first and `tool_calls` after it, so a
  // metadata-carrying marker text part lands at index 0 with companions
  // trailing on BOTH sides — the aliasing path this test drives end to end.
  const anchorId = "a1b2c3d4-e5f6-4708-91a2-b3c4d5e6f7a8";
  const markerText = `${buildRecallMarker("config layout", "all")}\n${buildRecallAnchor(anchorId)}`;
  const chatReq = parseOpenAIRequest(
    {
      model: "gemini-4-argon",
      messages: [
        { role: "user", content: "list and read config" },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: markerText,
              cache_control: { type: "ephemeral" },
            },
          ],
          tool_calls: [
            {
              id: "call_glob_1",
              type: "function",
              function: {
                name: "glob",
                arguments: JSON.stringify({ pattern: "**/config.json" }),
              },
            },
            {
              id: "call_write_1",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ filePath: "out.txt" }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_glob_1",
          content: "config.json",
        },
        {
          role: "tool",
          tool_call_id: "call_write_1",
          content: "written",
        },
      ],
    },
    {},
  );
  const assistantMsg = chatReq.messages[1];
  expect(assistantMsg.content.map((block) => block.type)).toEqual([
    "text",
    "tool_use",
    "tool_use",
  ]);
  expect(assistantMsg.provenanceContent).not.toBe(assistantMsg.content);

  const store: RecallStore = new Map([
    [
      `anchor:${anchorId}`,
      makeStoredRecall({
        toolUseId: "call_recall_1",
        anchorId,
        anchorContextId: responsesAnchorContext(
          [
            {
              role: "user",
              content: [{ type: "text", text: "list and read config" }],
            },
          ],
          [],
          makeResponse([
            {
              type: "tool_use",
              id: "call_glob_1",
              name: "glob",
              input: { pattern: "**/config.json" },
            },
            {
              type: "tool_use",
              id: "call_recall_1",
              name: RECALL_TOOL_NAME,
              input: { query: "config layout", scope: "all" },
            },
            {
              type: "tool_use",
              id: "call_write_1",
              name: "write",
              input: { filePath: "out.txt" },
            },
          ]),
          "call_recall_1",
        ),
        input: { query: "config layout", scope: "all" },
        position: 1,
        result: "Config layout notes",
        companionToolUses: [
          {
            id: "call_glob_1",
            name: "glob",
            input: { pattern: "**/config.json" },
            side: "before",
          },
          {
            id: "call_write_1",
            name: "write",
            input: { filePath: "out.txt" },
            side: "after",
          },
        ],
      }),
    ],
  ]);

  expect(
    cleanupRecallStore(chatReq, store, { gatewayRecallEnabled: true }),
  ).toBe(false);
  expect(
    expandRecallMarkers(chatReq, store, { gatewayRecallEnabled: true }),
  ).toBe(true);
  // The trailing before-companion moves ahead of the expanded recall call;
  // the after-companion stays behind it.
  expect(
    chatReq.messages[1].content.map((block) =>
      block.type === "tool_use" ? block.id : block.type,
    ),
  ).toEqual(["call_glob_1", "call_recall_1", "call_write_1"]);
  // Provenance and positions stay aligned with the visible content so the
  // rebuilt upstream request pairs every tool_use with its tool_result.
  const expanded = chatReq.messages[1];
  expect(expanded.provenanceContent).not.toBe(expanded.content);
  expect(expanded.provenancePositions).toHaveLength(expanded.content.length);

  const upstream = buildOpenAIUpstreamRequest(
    chatReq,
    "https://api.openai.com",
  );
  const wire = (upstream.body as { messages: Array<Record<string, unknown>> })
    .messages;
  const assistant = wire.find((m) => m.role === "assistant");
  expect(assistant).toBeDefined();
  expect(
    (assistant?.tool_calls as Array<{ id: string }> | undefined)?.map(
      (call) => call.id,
    ),
  ).toEqual(["call_glob_1", "call_recall_1", "call_write_1"]);
  const toolIds = wire
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  expect(toolIds).toEqual(["call_glob_1", "call_recall_1", "call_write_1"]);
});

test.each([
  {
    name: "an unmatched (evicted) marker",
    store: (): RecallStore => new Map(),
    cleanup: false,
  },
  {
    name: "a caller-owned tool collision",
    store: (anchorId: string, query: string): RecallStore =>
      new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({ anchorId, input: { query, scope: "all" } }),
        ],
      ]),
    cleanup: true,
  },
])(
  "stripping $name keeps raw.text, provenance and the wire in sync",
  ({ store: makeStore, cleanup }) => {
    const anchorId = "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a";
    const query = "config layout";
    const markerText = `${buildRecallMarker(query, "all")}\n${buildRecallAnchor(anchorId)}`;
    const fullText = `${markerText}\nReal continuation`;
    const chatReq = parseOpenAIRequest(
      {
        model: "gemini-4-argon",
        messages: [
          { role: "user", content: "question" },
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: fullText,
                cache_control: { type: "ephemeral" },
              },
            ],
          },
        ],
      },
      {},
    );
    const store = makeStore(anchorId, query);
    if (cleanup) {
      expect(
        cleanupRecallStore(chatReq, store, { gatewayRecallEnabled: false }),
      ).toBe(true);
      expect(
        expandRecallMarkers(chatReq, store, { gatewayRecallEnabled: false }),
      ).toBe(false);
    } else {
      expect(
        expandRecallMarkers(chatReq, store, { gatewayRecallEnabled: true }),
      ).toBe(true);
    }

    const block = chatReq.messages[1].content[0];
    expect(block.type).toBe("text");
    if (block.type !== "text") return;
    expect(block.text).toBe("Real continuation");
    // The raw envelope follows the visible text — no marker/anchor leak.
    expect(block.raw).toEqual({
      type: "text",
      text: "Real continuation",
      cache_control: { type: "ephemeral" },
    });
    expect(chatReq.messages[1].provenanceContent?.[0]).toEqual(block);

    const upstream = buildOpenAIUpstreamRequest(
      chatReq,
      "https://api.openai.com",
    );
    const wire = (
      upstream.body as { messages: Array<Record<string, unknown>> }
    ).messages.find((m) => m.role === "assistant");
    expect(wire?.content).toEqual([
      {
        type: "text",
        text: "Real continuation",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(JSON.stringify(wire)).not.toContain("lore-recall");
  },
);

describe("replaceMarkerWithContinuation Responses opaque provenance", () => {
  // An unmatched marker with the given continuation, run through the
  // Responses-native parse -> strip -> native replay path.
  const runUnmatchedStrip = (
    assistantItem: Record<string, unknown>,
    beforeStrip?: (message: GatewayMessage) => void,
  ) => {
    const req = parseOpenAIResponsesRequest(
      {
        model: "gpt-test",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "question" }],
          },
          assistantItem,
        ],
      },
      {},
    );
    const message = req.messages.find((m) => m.role === "assistant");
    if (!message)
      throw new Error("Responses parse dropped the assistant message");
    beforeStrip?.(message);
    expect(
      expandRecallMarkers(req, new Map(), { gatewayRecallEnabled: true }),
    ).toBe(true);
    const { input } = buildOpenAIResponsesUpstreamRequest(
      req,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    return { req, message, input, wire: JSON.stringify(input) };
  };

  test.each([
    { name: "$& must not re-insert the marker", continuation: "cost $& more" },
    { name: "$$ must stay doubled", continuation: "a $$ b" },
    { name: "$` must stay literal", continuation: "x $` y" },
    { name: "$' must stay literal", continuation: "x $' y" },
    { name: "a plain $1 stays literal", continuation: "x $1 y" },
  ])(
    "substitution tokens in the continuation stay literal: $name",
    ({ continuation }) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740aa";
      const query = "literal token query";
      const text = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\n${continuation}`;
      const { wire } = runUnmatchedStrip({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      });
      expect(wire).toContain(continuation);
      expect(wire).not.toContain(buildRecallMarker(query));
      expect(wire).not.toContain(buildRecallAnchor(anchorId));
    },
  );

  test.each([
    {
      name: "an omitted type with output_text parts",
      makeItem: (text: string): Record<string, unknown> => ({
        role: "assistant",
        content: [{ type: "output_text", text }],
      }),
    },
    {
      name: "an omitted type with string content",
      makeItem: (text: string): Record<string, unknown> => ({
        role: "assistant",
        content: text,
      }),
    },
    {
      name: "a message type with string content",
      makeItem: (text: string): Record<string, unknown> => ({
        type: "message",
        role: "assistant",
        content: text,
      }),
    },
    {
      name: "array content with type:text parts",
      makeItem: (text: string): Record<string, unknown> => ({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text }],
      }),
    },
  ])("strips the marker from provenance for $name", ({ makeItem }) => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740bb";
    const query = "shape query";
    const text = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\nvisible continuation`;
    const { req, message, wire } = runUnmatchedStrip(makeItem(text));
    const visible = message.content[0];
    expect(visible.type).toBe("text");
    if (visible.type !== "text") return;
    expect(visible.text).toBe("visible continuation");
    expect(wire).toContain("visible continuation");
    expect(wire).not.toContain(buildRecallMarker(query));
    expect(wire).not.toContain(buildRecallAnchor(anchorId));
    expect(JSON.stringify(req.messages)).not.toContain(
      buildRecallAnchor(anchorId),
    );
  });

  test("copy-on-write: the parsed source item and unrelated envelope fields survive", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740cc";
    const query = "copy-on-write query";
    const text = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\nafter`;
    const unrelatedPart = { type: "refusal", refusal: "declined" };
    const markerPart = { type: "output_text", text, annotations: [] };
    const item = {
      type: "message",
      id: "msg_copy_on_write",
      role: "assistant",
      status: "completed",
      content: [markerPart, unrelatedPart],
    };
    const { req, message, wire } = runUnmatchedStrip(item);
    // The parsed caller object must never be mutated.
    expect(item.content[0]).toBe(markerPart);
    expect(markerPart.text).toBe(text);
    const prov = message.provenanceContent?.[0];
    expect(prov?.type).toBe("opaque");
    if (prov?.type !== "opaque") return;
    const raw = prov.raw;
    // Envelope metadata and unrelated parts are preserved; the raw array was
    // copied, not mutated.
    expect(raw.id).toBe("msg_copy_on_write");
    expect(raw.status).toBe("completed");
    expect(raw.content).not.toBe(item.content);
    const parts = raw.content as Array<Record<string, unknown>>;
    expect(parts[1]).toBe(unrelatedPart);
    expect(parts[0].text).toBe("after");
    expect(wire).toContain("msg_copy_on_write");
    expect(wire).toContain("after");
    expect(wire).not.toContain(buildRecallAnchor(anchorId));
    expect(JSON.stringify(req.messages)).not.toContain(
      buildRecallAnchor(anchorId),
    );
  });

  test("rewrites only the raw part holding the marker, not an identical earlier quote", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740ce";
    const query = "part targeting query";
    const marked = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\nvisible continuation`;
    const quotePart = { type: "output_text", text: `Earlier quote: ${marked}` };
    const emptyPart = {
      type: "output_text",
      text: "",
      annotations: [
        { type: "url_citation", url: "https://example.com", title: "x" },
      ],
    };
    const markerPart = { type: "output_text", text: marked };
    const item = {
      type: "message",
      id: "msg_part_targeting",
      role: "assistant",
      status: "completed",
      content: [quotePart, emptyPart, markerPart],
    };
    const original = structuredClone(item);
    const { input, message } = runUnmatchedStrip(item, (before) => {
      expect(before.content).toMatchObject([
        { type: "text", text: quotePart.text },
        { type: "text", text: marked },
      ]);
    });
    expect(message.content[1]).toMatchObject({ text: "visible continuation" });
    expect(item).toEqual(original);
    expect(input.find((entry) => entry.id === item.id)).toEqual({
      ...original,
      content: [
        original.content[0],
        original.content[1],
        { ...original.content[2], text: "visible continuation" },
      ],
    });
  });

  test("an unmatched marker with no continuation keeps sibling parts of a shared item", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740d0";
    const query = "unmatched sibling query";
    const siblingPart = { type: "output_text", text: "Earlier answer" };
    const markerPart = {
      type: "output_text",
      text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}`,
    };
    const item = {
      type: "message",
      id: "msg_unmatched_shared",
      role: "assistant",
      status: "completed",
      content: [siblingPart, markerPart],
    };
    const { req, message, input } = runUnmatchedStrip(item);
    // Premise: the whole marker part is suppressed — nothing follows it.
    expect(message.content).toHaveLength(1);
    expect(message.content[0]).toEqual({
      type: "text",
      text: "Earlier answer",
      responsesContentIndex: 0,
    });
    // The sibling must not disappear with the shared raw item: the outgoing
    // item keeps its id/status and the cleared marked part.
    const prov = message.provenanceContent?.[0];
    expect(prov?.type).toBe("opaque");
    if (prov?.type !== "opaque") return;
    expect(prov.raw.id).toBe("msg_unmatched_shared");
    expect(prov.raw.status).toBe("completed");
    expect(prov.raw.content).toEqual([
      siblingPart,
      { type: "output_text", text: "" },
    ]);
    expect(input).toHaveLength(2);
    expect(input[1]).toEqual({
      type: "message",
      id: "msg_unmatched_shared",
      role: "assistant",
      status: "completed",
      content: [siblingPart, { type: "output_text", text: "" }],
    });
    // The parsed client object is never mutated.
    expect(item.content[0]).toBe(siblingPart);
    expect(item.content[1]).toBe(markerPart);
    expect(JSON.stringify(req.messages)).not.toContain(
      buildRecallAnchor(anchorId),
    );
  });

  test.each(
    ["unmatched", "disabled", "matched", "matched continuation"].flatMap(
      (mode) => [false, true].map((annotations) => ({ mode, annotations })),
    ),
  )(
    "single-part Responses marker removal and expansion: $mode, empty annotations=$annotations",
    ({ mode, annotations }) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740e0";
      const query = "single part query";
      const continuation =
        mode === "matched continuation" ? "after recall" : "";
      const item = {
        type: "message",
        id: "msg_single_marker",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}${continuation ? `\n${continuation}` : ""}`,
            ...(annotations ? { annotations: [] } : {}),
          },
        ],
      };
      const original = structuredClone(item);
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-test",
          input: [{ type: "message", role: "user", content: "question" }, item],
        },
        {},
      );
      const matched = mode.startsWith("matched");
      const store: RecallStore = matched
        ? new Map([
            [
              `anchor:${anchorId}`,
              makeStoredRecall({
                anchorId,
                anchorContextId: recallAnchorContext(req.messages, 1),
                input: { query, scope: "all" },
              }),
            ],
          ])
        : new Map();
      expect(
        expandRecallMarkers(req, store, {
          gatewayRecallEnabled: mode !== "disabled",
        }),
      ).toBe(true);
      const assistant = req.messages[1];
      expect(assistant.provenanceContent).toEqual(
        matched
          ? [
              {
                type: "tool_use",
                id: "toolu_recall_1",
                name: RECALL_TOOL_NAME,
                input: { query, scope: "all" },
              },
            ]
          : [],
      );
      const { input } = buildOpenAIResponsesUpstreamRequest(
        req,
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(input.map((entry) => entry.type)).toEqual([
        "message",
        ...(matched ? ["function_call", "function_call_output"] : []),
        ...(continuation ? ["message"] : []),
      ]);
      expect(JSON.stringify(input)).not.toContain('"text":""');
      if (continuation) expect(JSON.stringify(input)).toContain(continuation);
      expect(item).toEqual(original);
    },
  );

  test.each(["unmatched", "matched"])(
    "single marker retains its native citation when %s",
    (mode) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740e1";
      const query = "cited marker";
      const annotations = [
        { type: "url_citation", url: "https://example.com" },
      ];
      const item = {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}`,
            annotations,
          },
        ],
      };
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-test",
          input: [{ role: "user", content: "question" }, item],
        },
        {},
      );
      const store: RecallStore =
        mode === "matched"
          ? new Map([
              [
                `anchor:${anchorId}`,
                makeStoredRecall({
                  anchorId,
                  anchorContextId: recallAnchorContext(req.messages, 1),
                  input: { query, scope: "all" },
                }),
              ],
            ])
          : new Map();
      expect(expandRecallMarkers(req, store)).toBe(true);
      const { input } = buildOpenAIResponsesUpstreamRequest(
        req,
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(input[1]).toEqual({
        ...item,
        content: [{ type: "output_text", text: "", annotations }],
      });
      expect(item.content[0].text).toContain(buildRecallAnchor(anchorId));
    },
  );

  test.each(["unmatched", "matched"])(
    "single visible marker preserves a preceding hidden Responses part when %s",
    (mode) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740e2";
      const query = "hidden part";
      const hidden = {
        type: "output_text",
        text: "",
        annotations: [{ type: "url_citation", url: "https://example.com" }],
      };
      const item = {
        type: "message",
        role: "assistant",
        content: [
          hidden,
          {
            type: "output_text",
            text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}`,
          },
        ],
      };
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-test",
          input: [{ role: "user", content: "question" }, item],
        },
        {},
      );
      const store: RecallStore =
        mode === "matched"
          ? new Map([
              [
                `anchor:${anchorId}`,
                makeStoredRecall({
                  anchorId,
                  anchorContextId: recallAnchorContext(req.messages, 1, [
                    {
                      type: "opaque",
                      raw: { ...item, content: [hidden] },
                      responsesItem: true,
                    },
                  ]),
                  input: { query, scope: "all" },
                }),
              ],
            ])
          : new Map();
      expect(expandRecallMarkers(req, store)).toBe(true);
      const { input } = buildOpenAIResponsesUpstreamRequest(
        req,
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(input[1]).toEqual({
        ...item,
        content: [hidden, { type: "output_text", text: "" }],
      });
      if (mode === "matched")
        expect(input[2]).toMatchObject({
          type: "function_call",
          name: RECALL_TOOL_NAME,
        });
    },
  );

  test("client-tool collision suppresses one of two markers without crashing or losing the other part", () => {
    const anchorIdA = "123e4567-e89b-42d3-a456-4266141740d1";
    const anchorIdB = "123e4567-e89b-42d3-a456-4266141740d5";
    const queryA = "collision query a";
    const queryB = "collision query b";
    const markerPartA = {
      type: "output_text",
      text: `${buildRecallMarker(queryA)}\n${buildRecallAnchor(anchorIdA)}`,
    };
    const markerPartB = {
      type: "output_text",
      text: `${buildRecallMarker(queryB)}\n${buildRecallAnchor(anchorIdB)}\nkept text`,
    };
    const item = {
      type: "message",
      id: "msg_collision_shared",
      role: "assistant",
      status: "completed",
      content: [markerPartA, markerPartB],
    };
    const req = parseOpenAIResponsesRequest(
      {
        model: "gpt-test",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "question" }],
          },
          item,
        ],
      },
      {},
    );
    const message = req.messages.find((m) => m.role === "assistant");
    if (!message) throw new Error("Responses parse dropped the assistant");
    const store: RecallStore = new Map([
      [
        `anchor:${anchorIdA}`,
        makeStoredRecall({
          anchorId: anchorIdA,
          input: { query: queryA, scope: "all" },
        }),
      ],
      [
        `anchor:${anchorIdB}`,
        makeStoredRecall({
          anchorId: anchorIdB,
          input: { query: queryB, scope: "all" },
        }),
      ],
    ]);
    // Premise: with gateway recall disabled, part 0 leaves no text behind and
    // part 1 leaves "kept text" — positions must stay non-negative (never -1)
    // and the stored results must not be consumed.
    expect(
      cleanupRecallStore(req, store, { gatewayRecallEnabled: false }),
    ).toBe(true);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: false }),
    ).toBe(false);
    expect(store.size).toBe(2);
    expect(message.content).toEqual([
      { type: "text", text: "kept text", responsesContentIndex: 1 },
    ]);
    expect(message.provenancePositions).toEqual([0]);
    const prov = message.provenanceContent?.[0];
    expect(prov?.type).toBe("opaque");
    if (prov?.type !== "opaque") return;
    expect(prov.raw.id).toBe("msg_collision_shared");
    expect(prov.raw.status).toBe("completed");
    expect(prov.raw.content).toEqual([
      { type: "output_text", text: "" },
      { type: "output_text", text: "kept text" },
    ]);
    const { input } = buildOpenAIResponsesUpstreamRequest(
      req,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(input[1]).toEqual({
      type: "message",
      id: "msg_collision_shared",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "" },
        { type: "output_text", text: "kept text" },
      ],
    });
    expect(item.content[0]).toBe(markerPartA);
    expect(item.content[1]).toBe(markerPartB);
    expect(JSON.stringify(req.messages)).not.toContain(
      buildRecallAnchor(anchorIdA),
    );
    expect(JSON.stringify(req.messages)).not.toContain(
      buildRecallAnchor(anchorIdB),
    );
  });

  test("a matched marker split at its part index keeps sibling parts and native metadata", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740d2";
    const query = "matched split query";
    const siblingPart = { type: "output_text", text: "Earlier answer" };
    const emptyCited = {
      type: "output_text",
      text: "",
      annotations: [
        { type: "url_citation", url: "https://example.com", title: "x" },
      ],
    };
    const markerPart = {
      type: "output_text",
      text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}`,
      annotations: [{ type: "url_citation", url: "https://example.com/m" }],
    };
    const continuationPart = { type: "output_text", text: "mid continuation" };
    const afterPart = { type: "output_text", text: "After text" };
    const item = {
      type: "message",
      id: "msg_matched_split",
      role: "assistant",
      status: "completed",
      content: [
        siblingPart,
        emptyCited,
        markerPart,
        continuationPart,
        afterPart,
      ],
    };
    const req = parseOpenAIResponsesRequest(
      {
        model: "gpt-test",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "question" }],
          },
          item,
        ],
      },
      {},
    );
    const message = req.messages.find((m) => m.role === "assistant");
    if (!message) throw new Error("Responses parse dropped the assistant");
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({ anchorId, input: { query, scope: "all" } }),
      ],
    ]);
    // Premise: the marker matches a stored recall bound to this transcript
    // and is expanded. Bind `anchorContextId` via the same 1-part-per-raw-part
    // provenance prefix that `responsesProvenanceContent` produces on capture.
    const stored = store.get(`anchor:${anchorId}`);
    if (!stored) throw new Error("missing stored recall fixture");
    stored.anchorContextId = recallAnchorContext(req.messages, 1, [
      {
        type: "opaque",
        raw: { ...item, content: [siblingPart] },
        responsesItem: true,
      },
      {
        type: "opaque",
        raw: { ...item, content: [emptyCited] },
        responsesItem: true,
      },
    ]);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: true }),
    ).toBe(true);
    // Visible replay: sibling text + the restored recall call, then the
    // synthetic result, then the trailing continuation as its own assistant
    // message carrying the suffix fragment (no trailing id on the fragment).
    const expandedRoles = req.messages.map((m) => m.role);
    if (expandedRoles.length === 2) {
      throw new Error(
        `premise failed: marker was not expanded as a stored recall (roles=${expandedRoles.join(",")})`,
      );
    }
    expect(expandedRoles).toEqual(["user", "assistant", "user", "assistant"]);
    const assistant = req.messages[1];
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toEqual([
      { type: "text", text: "Earlier answer", responsesContentIndex: 0 },
      {
        type: "tool_use",
        id: "toolu_recall_1",
        name: RECALL_TOOL_NAME,
        input: { query, scope: "all" },
      },
    ]);
    const result = req.messages[2];
    expect(result.role).toBe("user");
    expect(result.content[0]).toMatchObject({
      type: "tool_result",
      toolUseId: "toolu_recall_1",
    });
    expect(req.messages[3].role).toBe("assistant");
    expect(req.messages[3].content).toEqual([
      { type: "text", text: "mid continuation", responsesContentIndex: 0 },
      { type: "text", text: "After text", responsesContentIndex: 1 },
    ]);
    // The suffix fragment: trailing parts without the original id, carried
    // by the continuation assistant message only.
    const continuationProv = req.messages[3].provenanceContent;
    expect(continuationProv).toHaveLength(1);
    const suffixItem = continuationProv?.[0];
    expect(suffixItem).toMatchObject({
      type: "opaque",
      responsesItem: true,
      raw: {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: "mid continuation" },
          { type: "output_text", text: "After text" },
        ],
      },
    });
    expect(
      (suffixItem as { raw: Record<string, unknown> } | undefined)?.raw.id,
    ).toBeUndefined();
    // The replayed wire keeps the original envelope (id/status/sibling and
    // empty cited parts) before the call and result, then the trailing
    // continuation WITHOUT reusing the original id — no duplicate ids, no
    // marker text, native metadata on both fragments.
    const { input } = buildOpenAIResponsesUpstreamRequest(
      req,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(input).toHaveLength(5);
    expect(input[1]).toEqual({
      type: "message",
      id: "msg_matched_split",
      role: "assistant",
      status: "completed",
      content: [
        siblingPart,
        emptyCited,
        {
          type: "output_text",
          text: "",
          annotations: [{ type: "url_citation", url: "https://example.com/m" }],
        },
      ],
    });
    expect(input[2]).toMatchObject({
      type: "function_call",
      call_id: "toolu_recall_1",
      name: RECALL_TOOL_NAME,
    });
    expect(input[3]).toMatchObject({
      type: "function_call_output",
      call_id: "toolu_recall_1",
    });
    expect(input[4]).toEqual({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "mid continuation" },
        { type: "output_text", text: "After text" },
      ],
    });
    expect(input[4].id).toBeUndefined();
    const ids = input.flatMap((i) => (typeof i.id === "string" ? [i.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
    expect(JSON.stringify(input)).toContain("Earlier answer");
    expect(JSON.stringify(input)).not.toContain(buildRecallAnchor(anchorId));
    expect(item.content[2]).toBe(markerPart);
    expect(item.content[3]).toBe(continuationPart);
    expect(item.content[4]).toBe(afterPart);
  });

  test.each([
    { inline: false, prefix: false },
    { inline: true, prefix: false },
    { inline: false, prefix: true },
    { inline: true, prefix: true },
  ])(
    "preserves native companion calls after a shared recall suffix ($inline, prefix: $prefix)",
    ({ inline, prefix }) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740d5";
      const query = "shared suffix companion";
      const marker = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}${inline ? "\ninline" : ""}`;
      const earlier = { type: "output_text", text: "earlier" };
      const beforeReasoning = {
        type: "reasoning",
        id: "rs_before",
        encrypted_content: "before",
      };
      const item = {
        type: "message",
        id: "msg_shared_companion",
        role: "assistant",
        status: "completed",
        content: [
          ...(prefix ? [earlier] : []),
          { type: "output_text", text: marker },
          { type: "output_text", text: "trailing" },
        ],
      };
      const reasoning = {
        type: "reasoning",
        id: "rs_companion",
        encrypted_content: "encrypted",
      };
      const call = {
        type: "function_call",
        id: "fc_read",
        call_id: "call_read",
        name: "read",
        arguments: "{}",
        status: "completed",
      };
      const output = {
        type: "function_call_output",
        call_id: "call_read",
        output: "file contents",
      };
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-test",
          input: [
            {
              role: "developer",
              id: "msg_native_instructions",
              content: [{ type: "input_text", text: "be concise" }],
            },
            { type: "message", role: "user", content: "question" },
            ...(prefix ? [beforeReasoning] : []),
            item,
            reasoning,
            call,
            output,
          ],
        },
        {},
      );
      const store: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            anchorContextId: recallAnchorContext(
              req.messages,
              1,
              prefix
                ? [
                    ...(req.messages[1].provenanceContent?.slice(0, 1) ?? []),
                    {
                      type: "opaque",
                      raw: { ...item, content: [earlier] },
                      responsesItem: true,
                    },
                  ]
                : [],
            ),
            input: { query, scope: "all" },
            companionToolUses: [
              { id: "call_read", name: "read", input: {}, side: "after" },
            ],
          }),
        ],
      ]);

      expect(expandRecallMarkers(req, store)).toBe(true);
      expect(req.messages[3].provenancePositions).toEqual(
        inline ? [0, 0, 2] : [0, 2],
      );
      const { input } = buildOpenAIResponsesUpstreamRequest(
        req,
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(input.map((entry) => entry.type)).toEqual([
        undefined,
        "message",
        ...(prefix ? ["reasoning"] : []),
        "message",
        "function_call",
        "function_call_output",
        "message",
        "reasoning",
        "function_call",
        "function_call_output",
      ]);
      expect(input[prefix ? 6 : 5]).toMatchObject({
        content: [
          ...(inline ? [{ type: "output_text", text: "inline" }] : []),
          { type: "output_text", text: "trailing" },
        ],
      });
      expect(input.slice(prefix ? 7 : 6)).toEqual([reasoning, call, output]);
      expect(item.content[prefix ? 1 : 0].text).toBe(marker);
    },
  );

  // A marker followed only by hidden (empty, annotation-only) raw parts leaves
  // a suffix fragment with no visible continuation. That fragment must replay
  // right after the synthetic result, never after the client's next user turn.
  test.each([{ companion: false }, { companion: true }])(
    "a hidden-only shared recall suffix replays before the next user turn (companion: $companion)",
    ({ companion }) => {
      const anchorId = "123e4567-e89b-42d3-a456-4266141740d6";
      const query = "hidden suffix before next user turn";
      const siblingPart = { type: "output_text", text: "Earlier answer" };
      const hiddenPart = {
        type: "output_text",
        text: "",
        annotations: [{ type: "url_citation", url: "https://example.com/t" }],
      };
      const item = {
        type: "message",
        id: "msg_hidden_suffix",
        role: "assistant",
        status: "completed",
        content: [
          siblingPart,
          {
            type: "output_text",
            text: `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}`,
          },
          hiddenPart,
        ],
      };
      const reasoning = {
        type: "reasoning",
        id: "rs_hidden_companion",
        encrypted_content: "encrypted",
      };
      const call = {
        type: "function_call",
        id: "fc_read",
        call_id: "call_read",
        name: "read",
        arguments: "{}",
        status: "completed",
      };
      const output = {
        type: "function_call_output",
        call_id: "call_read",
        output: "file contents",
      };
      const nextTurn = {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "next question" }],
      };
      const req = parseOpenAIResponsesRequest(
        {
          model: "gpt-test",
          input: [
            { type: "message", role: "user", content: "question" },
            item,
            ...(companion ? [reasoning, call, output] : []),
            nextTurn,
          ],
        },
        {},
      );
      const store: RecallStore = new Map([
        [
          `anchor:${anchorId}`,
          makeStoredRecall({
            anchorId,
            input: { query, scope: "all" },
            anchorContextId: recallAnchorContext(req.messages, 1, [
              {
                type: "opaque",
                raw: { ...item, content: [siblingPart] },
                responsesItem: true,
              },
            ]),
            ...(companion
              ? {
                  companionToolUses: [
                    {
                      id: "call_read",
                      name: "read",
                      input: {},
                      side: "after" as const,
                    },
                  ],
                }
              : {}),
          }),
        ],
      ]);

      expect(
        expandRecallMarkers(req, store, { gatewayRecallEnabled: true }),
      ).toBe(true);

      // The synthetic result turn and the detached suffix both precede the
      // client's real next turn, which stays last and untouched.
      const last = req.messages[req.messages.length - 1];
      expect(last.role).toBe("user");
      expect(last.content).toMatchObject([
        { type: "text", text: "next question" },
      ]);
      const { input } = buildOpenAIResponsesUpstreamRequest(
        req,
        "https://api.openai.com",
      ).body as { input: Array<Record<string, unknown>> };
      expect(input.map((entry) => entry.type)).toEqual([
        "message",
        "message",
        "function_call",
        ...(companion ? ["reasoning", "function_call"] : []),
        "function_call_output",
        ...(companion ? ["function_call_output"] : []),
        "message",
        "message",
      ]);
      const suffixAt = input.length - 2;
      expect(input[suffixAt]).toEqual({
        type: "message",
        role: "assistant",
        status: "completed",
        content: [hiddenPart],
      });
      expect(input[suffixAt].id).toBeUndefined();
      expect(input[input.length - 1]).toMatchObject({
        role: "user",
        content: [{ type: "input_text", text: "next question" }],
      });
      expect(JSON.stringify(input)).not.toContain(buildRecallAnchor(anchorId));
    },
  );

  test("a matched marker in part 1 of a shared item matches production per-part anchorContextId and keeps native SourceRange", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740d3";
    const query = "production anchor context query";
    const siblingPart = { type: "output_text", text: "Earlier answer" };
    const markerText = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\ninline continuation`;
    const markerPart = {
      type: "output_text",
      text: markerText,
    };
    const afterPart = { type: "output_text", text: "After text" };
    const devItem = {
      role: "developer",
      id: "msg_dev_native",
      content: [{ type: "input_text", text: "be concise" }],
    };
    const item = {
      type: "message",
      id: "msg_prod_anchor_split",
      role: "assistant",
      status: "completed",
      content: [siblingPart, markerPart, afterPart],
    };
    const req = parseOpenAIResponsesRequest(
      {
        model: "gpt-test",
        input: [
          devItem,
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "question" }],
          },
          item,
        ],
      },
      {},
    );
    // Bind anchorContextId the exact way responsesAnchorContext / responsesProvenanceContent
    // binds it during production response capture: one 1-part envelope per preceding raw part.
    const productionBoundAnchorContextId = recallAnchorContext(
      req.messages,
      1,
      [
        {
          type: "opaque",
          raw: {
            type: "message",
            id: "msg_prod_anchor_split",
            role: "assistant",
            status: "completed",
            content: [siblingPart],
          },
          responsesItem: true,
        },
      ],
    );
    const store: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: productionBoundAnchorContextId,
          input: { query, scope: "all" },
        }),
      ],
    ]);
    // cleanupRecallStore must retain the entry and expandRecallMarkers must expand it,
    // without tripping native responsesSourceRange monotonicity on egress.
    expect(cleanupRecallStore(req, store, { gatewayRecallEnabled: true })).toBe(
      false,
    );
    expect(store.size).toBe(1);
    expect(
      expandRecallMarkers(req, store, { gatewayRecallEnabled: true }),
    ).toBe(true);
    const { input } = buildOpenAIResponsesUpstreamRequest(
      req,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(input.map((entry) => entry.type ?? entry.role)).toEqual([
      "developer",
      "message",
      "message",
      "function_call",
      "function_call_output",
      "message",
    ]);
    expect(input[2]).toEqual({
      type: "message",
      id: "msg_prod_anchor_split",
      role: "assistant",
      status: "completed",
      content: [siblingPart, { type: "output_text", text: "" }],
    });
    expect(input[5]).toEqual({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "inline continuation" },
        afterPart,
      ],
    });
    // Visible content on the continuation assistant message also keeps inline continuation
    // so non-Responses / Layer-compacted paths never drop it.
    expect(
      req.messages[3]?.content.map((b) => (b.type === "text" ? b.text : "")),
    ).toEqual(["inline continuation", "After text"]);

    // A second marker in a trailing part must still address the right part of
    // the rebased suffix fragment when the outer expansion loop revisits it.
    const secondAnchorId = "123e4567-e89b-42d3-a456-4266141740d4";
    const secondMarkerText = `${buildRecallMarker("second trailing marker")}\n${buildRecallAnchor(secondAnchorId)}\nkept after second`;
    const middlePart = { type: "output_text", text: "middle sibling" };
    const chainedReq = parseOpenAIResponsesRequest(
      {
        model: "gpt-test",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "question" }],
          },
          {
            type: "message",
            id: "msg_chained_split",
            role: "assistant",
            status: "completed",
            content: [
              siblingPart,
              markerPart,
              middlePart,
              { type: "output_text", text: secondMarkerText },
            ],
          },
        ],
      },
      {},
    );
    const chainedStore: RecallStore = new Map([
      [
        `anchor:${anchorId}`,
        makeStoredRecall({
          anchorId,
          anchorContextId: recallAnchorContext(chainedReq.messages, 1, [
            {
              type: "opaque",
              raw: {
                type: "message",
                id: "msg_chained_split",
                role: "assistant",
                status: "completed",
                content: [siblingPart],
              },
              responsesItem: true,
            },
          ]),
          input: { query, scope: "all" },
        }),
      ],
    ]);
    expect(
      expandRecallMarkers(chainedReq, chainedStore, {
        gatewayRecallEnabled: true,
      }),
    ).toBe(true);
    const chainedWire = buildOpenAIResponsesUpstreamRequest(
      chainedReq,
      "https://api.openai.com",
    ).body as { input: Array<Record<string, unknown>> };
    expect(chainedWire.input[4]).toEqual({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "inline continuation" },
        middlePart,
        { type: "output_text", text: "kept after second" },
      ],
    });
    expect(JSON.stringify(chainedWire.input)).not.toContain(
      buildRecallAnchor(secondAnchorId),
    );
  });

  test("copy-on-write: the source item with string content is copied, not mutated", () => {
    const anchorId = "123e4567-e89b-42d3-a456-4266141740cd";
    const query = "string copy query";
    const text = `${buildRecallMarker(query)}\n${buildRecallAnchor(anchorId)}\nafter`;
    const item = {
      type: "message",
      id: "msg_string_copy",
      role: "assistant",
      status: "completed",
      content: text,
    };
    const { message, wire } = runUnmatchedStrip(item);
    expect(item.content).toBe(text);
    const prov = message.provenanceContent?.[0];
    expect(prov?.type).toBe("opaque");
    if (prov?.type !== "opaque") return;
    const raw = prov.raw;
    expect(raw).not.toBe(item);
    expect(raw.id).toBe("msg_string_copy");
    expect(raw.status).toBe("completed");
    expect(raw.content).toBe("after");
    expect(wire).toContain("msg_string_copy");
    expect(wire).not.toContain(buildRecallAnchor(anchorId));
  });
});

test("rejection bodies longer than 500 bytes keep their JSON diagnostics", async () => {
  const recallBlock = makeRecallToolUse();
  const resp = makeResponse([recallBlock], "tool_use");
  // A valid JSON rejection whose body exceeds the 500-byte detail slice;
  // the padding pushes `code` beyond the truncation point.
  const longMessage = `request rejected: ${"x".repeat(900)}`;
  const body = JSON.stringify({
    error: {
      message: longMessage,
      code: "invalid_request_error",
      param: "messages",
    },
  });
  expect(body.length).toBeGreaterThan(500);
  const ctx: RecallFollowUpCtx = {
    forward: async () => ({
      response: new Response(body, {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      effectiveProtocol: "anthropic",
    }),
    parseJSON: () => {
      throw new Error("should not be called");
    },
  };

  const result = await runRecallFollowUpJSON(
    ctx,
    makeRequest(),
    resp,
    "recall results",
    recallBlock,
  );

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(400);
    expect(result.detail.length).toBeLessThanOrEqual(500);
    expect(result.diagnosticBody).toBeDefined();
    expect(result.diagnosticBody).toContain("invalid_request_error");
    expect(JSON.parse(result.diagnosticBody as string)).toEqual(
      JSON.parse(body),
    );
  }
});

test("a multi-byte rejection body shorter than the diagnostic cap flushes its decoder at EOF", async () => {
  const recallBlock = makeRecallToolUse();
  const resp = makeResponse([recallBlock], "tool_use");
  // Ends in a 3-byte character so a chunk split or a short final chunk leaves
  // the TextDecoder holding pending bytes when the stream reports `done`.
  const body = JSON.stringify({
    error: {
      message: "request rejected — €",
      code: "invalid_request_error",
      param: "messages",
    },
  });
  const encoded = new TextEncoder().encode(body);
  const split = encoded.length - 2; // inside the trailing 3-byte character
  const ctx: RecallFollowUpCtx = {
    forward: async () => ({
      response: new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoded.subarray(0, split));
            controller.enqueue(encoded.subarray(split));
            controller.close();
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
      effectiveProtocol: "anthropic",
    }),
    parseJSON: () => {
      throw new Error("should not be called");
    },
  };

  const result = await runRecallFollowUpJSON(
    ctx,
    makeRequest(),
    resp,
    "recall results",
    recallBlock,
  );

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.diagnosticBody).toBe(body);
    expect(result.diagnosticBody).toContain("€");
    expect(result.diagnosticBody).not.toContain("\uFFFD");
  }
});

test("the human-readable detail never ends in a lone lead surrogate", async () => {
  const recallBlock = makeRecallToolUse();
  const resp = makeResponse([recallBlock], "tool_use");
  // A 4-byte emoji (UTF-16: 🚀) straddles UTF-16 offset 499–500 of
  // the decoded diagnostic; the 500-unit detail slice must drop the lead
  // half instead of ending in a lone surrogate.
  const body = JSON.stringify({
    error: {
      message: `rejected: ${"x".repeat(489)}🚀 tail`,
      code: "invalid_request_error",
    },
  });
  const ctx: RecallFollowUpCtx = {
    forward: async () => ({
      response: new Response(body, {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      effectiveProtocol: "anthropic",
    }),
    parseJSON: () => {
      throw new Error("should not be called");
    },
  };

  const result = await runRecallFollowUpJSON(
    ctx,
    makeRequest(),
    resp,
    "recall results",
    recallBlock,
  );

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.detail.isWellFormed()).toBe(true);
    expect(JSON.stringify(result.detail)).not.toContain("\\ud83d");
    expect(JSON.stringify(result.detail)).not.toContain("\\ufffd");
    expect(result.detail.length).toBeLessThanOrEqual(500);
    // The full diagnostic keeps the emoji intact — only the detail is cut.
    expect(result.diagnosticBody).toContain("🚀");
  }
});

test("OpenAI Chat Completions mixed-tool round-trip preserves and expands before-companions placed after marker text", () => {
  const anchorId = "3dcd05dc-ae0e-476a-a5d8-80c502248762";
  const userMsg = {
    role: "user" as const,
    content: [
      { type: "text" as const, text: "Can I point to a different branch?" },
    ],
  };
  const globBlock: GatewayContentBlock = {
    type: "tool_use",
    id: "call_glob_1",
    name: "glob",
    input: { pattern: "**/Jenkinsfile" },
  };
  const recallBlock: GatewayContentBlock = {
    type: "tool_use",
    id: "call_recall_1",
    name: RECALL_TOOL_NAME,
    input: { query: "terraformGitRepo branch", scope: "all" },
  };
  const originalResp = makeResponse([globBlock, recallBlock]);
  const anchorContextId = responsesAnchorContext(
    [userMsg],
    [],
    originalResp,
    "call_recall_1",
  );

  const store: RecallStore = new Map([
    [
      `anchor:${anchorId}`,
      makeStoredRecall({
        toolUseId: "call_recall_1",
        anchorId,
        anchorContextId,
        input: { query: "terraformGitRepo branch", scope: "all" },
        position: 1,
        result: "Found branch config",
        companionToolUses: [
          {
            id: "call_glob_1",
            name: "glob",
            input: { pattern: "**/Jenkinsfile" },
            side: "before",
          },
        ],
      }),
    ],
  ]);

  // OpenAI Chat Completions parses `content` (marker text) at index 0 and
  // `tool_calls` (`glob`) after it in the same assistant message.
  const markerText = `${buildRecallMarker("terraformGitRepo branch", "all")}\n${buildRecallAnchor(anchorId)}`;
  const req = makeRequest([
    userMsg,
    {
      role: "assistant",
      content: [{ type: "text", text: markerText }, globBlock],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "call_glob_1",
          content: [{ type: "text", text: "Jenkinsfile" }],
        },
      ],
    },
  ]);

  expect(cleanupRecallStore(req, store, { gatewayRecallEnabled: true })).toBe(
    false,
  );
  expect(store.size).toBe(1);
  expect(expandRecallMarkers(req, store, { gatewayRecallEnabled: true })).toBe(
    true,
  );
  expect(req.messages[1].content).toEqual([
    globBlock,
    {
      type: "tool_use",
      id: "call_recall_1",
      name: RECALL_TOOL_NAME,
      input: { query: "terraformGitRepo branch", scope: "all" },
    },
  ]);
  expect(req.messages[2].content).toEqual([
    {
      type: "tool_result",
      toolUseId: "call_glob_1",
      content: [{ type: "text", text: "Jenkinsfile" }],
    },
    {
      type: "tool_result",
      toolUseId: "call_recall_1",
      toolName: RECALL_TOOL_NAME,
      content: [{ type: "text", text: "Found branch config" }],
    },
  ]);
});
