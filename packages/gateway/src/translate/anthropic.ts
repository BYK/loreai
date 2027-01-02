/**
 * Anthropic ↔ Gateway translation layer.
 *
 * Converts between Anthropic's `/v1/messages` API format and the gateway's
 * internal `GatewayRequest`/`GatewayResponse` types. The parser is lenient —
 * unknown fields pass through in `metadata` rather than causing errors.
 */
import type {
  GatewayContentBlock,
  GatewayMessage,
  GatewayRequest,
  GatewayResponse,
  GatewayTool,
} from "./types";
import { forwardClientHeaders, ZERO_USAGE } from "./types";
import { asString, digestChain } from "@loreai/core";
import { extractAuth, authHeaders } from "../auth";
import {
  normalizeAnthropicStopReason,
  toAnthropicStopReason,
} from "../anthropic-protocol";
import { validateAnthropicUsage } from "../usage-validation";
import {
  parseStreamedRequest,
  type StreamedItemsBuilder,
} from "./streaming-request";
import { parseContextBoundary } from "../context-boundary";
import { isImageBlock, toAnthropicImage } from "./images";
import {
  InvalidCrossProviderRequestError,
  requireTextOnlyToolResult,
} from "./errors";

// ---------------------------------------------------------------------------
// Anthropic API version — used in all outgoing requests
// ---------------------------------------------------------------------------

const ANTHROPIC_VERSION = "2023-06-01";

// ---------------------------------------------------------------------------
// Fields the gateway reads/writes — everything else goes into `metadata`
// ---------------------------------------------------------------------------

/** Top-level body fields that are extracted into `GatewayRequest` fields. */
const KNOWN_BODY_FIELDS = new Set([
  "model",
  "system",
  "messages",
  "tools",
  "max_tokens",
  "stream",
]);

// ---------------------------------------------------------------------------
// Helpers — content block translation
// ---------------------------------------------------------------------------

/**
 * Normalize an Anthropic content block (from a message's `content` array)
 * into a `GatewayContentBlock`. Unknown block types are preserved as text
 * blocks with a JSON dump so no information is lost.
 */
function toGatewayBlock(block: Record<string, unknown>): GatewayContentBlock {
  switch (block.type) {
    case "text":
      return { type: "text", text: asString(block.text) };

    case "thinking":
      return {
        type: "thinking",
        thinking: asString(block.thinking),
        ...(block.signature != null
          ? { signature: asString(block.signature) }
          : undefined),
      };

    case "tool_use":
      return {
        type: "tool_use",
        id: asString(block.id),
        name: asString(block.name),
        input: block.input,
      };

    case "tool_result": {
      // Anthropic `tool_result` content can be a string or an array of blocks
      // (text, image, …). Normalize to a block array so non-text sub-blocks —
      // e.g. an image returned by Claude Code's `Read` tool — survive the
      // round-trip instead of being filtered out.
      let content: GatewayContentBlock[];
      if (typeof block.content === "string") {
        content = [{ type: "text", text: block.content }];
      } else if (Array.isArray(block.content)) {
        content = (block.content as Array<Record<string, unknown>>).map(
          toGatewayBlock,
        );
      } else {
        content = [];
      }
      return {
        type: "tool_result",
        toolUseId: asString(block.tool_use_id),
        content,
        ...(block.is_error ? { isError: true } : undefined),
      };
    }

    default:
      // Unknown block type (image, audio, document, …) — preserve verbatim as
      // an opaque block so it round-trips losslessly instead of being coerced
      // to a (useless) JSON-text dump.
      return { type: "opaque", raw: block };
  }
}

/**
 * Normalize Anthropic message content while keeping extended-thinking blocks
 * on the request-only provenance side of the boundary.
 *
 * Anthropic requires an assistant's thinking block (including its signature) to
 * be returned verbatim on a follow-up request. Lore must not turn that block
 * into a visible/textual part, so the visible projection omits it while the
 * provenance projection retains the original wire block at its original index.
 */
function normalizeMessageContent(content: unknown): {
  content: GatewayContentBlock[];
  provenanceContent?: GatewayContentBlock[];
  provenancePositions?: number[];
} {
  if (typeof content === "string") {
    return { content: [{ type: "text", text: content }] };
  }

  if (!Array.isArray(content)) {
    // Null / undefined / unexpected → empty
    return { content: [] };
  }

  const visible: GatewayContentBlock[] = [];
  const provenance: GatewayContentBlock[] = [];
  const provenancePositions: number[] = [];
  let hasRequestOnlyProvenance = false;

  for (const rawBlock of content as Array<Record<string, unknown>>) {
    if (rawBlock.type === "thinking" || rawBlock.type === "redacted_thinking") {
      hasRequestOnlyProvenance = true;
      provenance.push({ type: "opaque", raw: rawBlock, requestOnly: true });
      continue;
    }

    const block = toGatewayBlock(rawBlock);
    provenancePositions.push(provenance.length);
    visible.push(block);
    if (
      (rawBlock.type === "text" &&
        Object.keys(rawBlock).some(
          (key) => key !== "type" && key !== "text",
        )) ||
      (rawBlock.type === "tool_result" &&
        Array.isArray(rawBlock.content) &&
        rawBlock.content.some(
          (part: unknown) =>
            part !== null &&
            typeof part === "object" &&
            !Array.isArray(part) &&
            (part as Record<string, unknown>).type === "text" &&
            Object.keys(part).some((key) => key !== "type" && key !== "text"),
        ))
    ) {
      // Keep native citation and cache fields on the request-only side. A
      // foreign route cannot safely project them to plain visible text.
      hasRequestOnlyProvenance = true;
      provenance.push({ type: "opaque", raw: rawBlock, requestOnly: true });
    } else {
      provenance.push(block);
    }
  }

  return {
    content: visible,
    ...(hasRequestOnlyProvenance
      ? { provenanceContent: provenance, provenancePositions }
      : {}),
  };
}

/** One block in the form this parser gives it inside a request. */
export function normalizeAnthropicBlock(
  raw: Record<string, unknown>,
): GatewayContentBlock {
  const { content, provenanceContent } = normalizeMessageContent([raw]);
  return (provenanceContent ?? content)[0];
}

export function createAnthropicMessagesBuilder(): StreamedItemsBuilder<
  GatewayMessage[]
> {
  const messages: GatewayMessage[] = [];
  return {
    add(item) {
      const msg = item as Record<string, unknown>;
      messages.push({
        role: msg.role === "assistant" ? "assistant" : "user",
        ...normalizeMessageContent(msg.content),
      });
    },
    finish() {
      return messages;
    },
  };
}

/**
 * Normalize Anthropic's `system` field. Can be:
 *  - `undefined` / `null`  → `""`
 *  - a plain string         → used directly
 *  - an array of content blocks (e.g. with `cache_control`) → join text blocks
 */
function normalizeSystem(system: unknown): string {
  if (system == null) return "";
  if (typeof system === "string") return system;

  if (Array.isArray(system)) {
    return (system as Array<Record<string, unknown>>)
      .filter((block) => block.type === "text")
      .map((block) => asString(block.text))
      .join("\n");
  }

  // Unreachable for valid input (system is string | block[] | null per the
  // Anthropic API); a malformed non-string/array shape normalizes to "".
  return "";
}

// ---------------------------------------------------------------------------
// Reverse helpers — gateway blocks → Anthropic format
// ---------------------------------------------------------------------------

/** Native and foreign replay share the same Responses output-envelope checks. */
export function assertResponsesToolOutputEnvelope(
  raw: Record<string, unknown>,
): void {
  if (
    raw.type !== "function_call_output" ||
    typeof raw.call_id !== "string" ||
    !raw.call_id ||
    (raw.id !== undefined &&
      (typeof raw.id !== "string" || raw.id.length === 0)) ||
    (raw.status !== undefined && raw.status !== "completed") ||
    (typeof raw.output !== "string" && !Array.isArray(raw.output)) ||
    Object.keys(raw).some(
      (key) =>
        key !== "type" &&
        key !== "call_id" &&
        key !== "output" &&
        key !== "id" &&
        key !== "status",
    )
  ) {
    throw new InvalidCrossProviderRequestError();
  }
}

/** A foreign wire can carry only the visible text of a Responses tool output. */
export function portableResponsesToolOutput(
  raw: Record<string, unknown>,
): Array<{ type: "text"; text: string }> {
  assertResponsesToolOutputEnvelope(raw);
  if (typeof raw.output === "string") {
    return [{ type: "text", text: raw.output }];
  }
  if (!Array.isArray(raw.output)) {
    throw new InvalidCrossProviderRequestError();
  }
  return raw.output.map((part: unknown) => {
    if (
      !part ||
      typeof part !== "object" ||
      Array.isArray(part) ||
      ((part as Record<string, unknown>).type !== "output_text" &&
        (part as Record<string, unknown>).type !== "input_text") ||
      typeof (part as Record<string, unknown>).text !== "string" ||
      Object.keys(part).some(
        (key) =>
          key !== "type" &&
          key !== "text" &&
          !(
            key === "annotations" &&
            (part as Record<string, unknown>).type === "output_text" &&
            Array.isArray((part as Record<string, unknown>).annotations) &&
            ((part as Record<string, unknown>).annotations as unknown[])
              .length === 0
          ),
      )
    ) {
      throw new InvalidCrossProviderRequestError();
    }
    return { type: "text", text: (part as { text: string }).text };
  });
}

/** Only a completed Responses function call can become an Anthropic tool use. */
export function portableResponsesFunctionCall(raw: Record<string, unknown>): {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
} {
  if (
    raw.type !== "function_call" ||
    typeof raw.call_id !== "string" ||
    !raw.call_id ||
    typeof raw.name !== "string" ||
    !raw.name ||
    typeof raw.arguments !== "string" ||
    (raw.id !== undefined && (typeof raw.id !== "string" || !raw.id)) ||
    (raw.status !== undefined && raw.status !== "completed") ||
    Object.keys(raw).some(
      (key) =>
        key !== "type" &&
        key !== "call_id" &&
        key !== "name" &&
        key !== "arguments" &&
        key !== "id" &&
        key !== "status",
    )
  ) {
    throw new InvalidCrossProviderRequestError();
  }
  try {
    const input: unknown = JSON.parse(raw.arguments);
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new InvalidCrossProviderRequestError();
    }
    return {
      type: "tool_use",
      id: raw.call_id,
      name: raw.name,
      input: input as Record<string, unknown>,
    };
  } catch {
    throw new InvalidCrossProviderRequestError();
  }
}

/** Check every assistant item field before projecting its visible text. */
export function portableResponsesAssistantText(
  raw: Record<string, unknown>,
): string {
  if (
    (raw.type !== undefined && raw.type !== "message") ||
    raw.role !== "assistant" ||
    (raw.status !== undefined && raw.status !== "completed") ||
    (raw.id !== undefined &&
      (typeof raw.id !== "string" || raw.id.length === 0)) ||
    Object.keys(raw).some(
      (key) =>
        key !== "type" &&
        key !== "role" &&
        key !== "status" &&
        key !== "id" &&
        key !== "content",
    )
  ) {
    throw new InvalidCrossProviderRequestError();
  }
  if (typeof raw.content === "string") return raw.content;
  if (!Array.isArray(raw.content) || raw.content.length !== 1) {
    throw new InvalidCrossProviderRequestError();
  }
  const part = raw.content[0];
  if (
    !part ||
    typeof part !== "object" ||
    Array.isArray(part) ||
    (part as Record<string, unknown>).type !== "output_text" ||
    typeof (part as Record<string, unknown>).text !== "string" ||
    Object.keys(part).some(
      (key) =>
        key !== "type" &&
        key !== "text" &&
        !(
          key === "annotations" &&
          Array.isArray((part as Record<string, unknown>).annotations) &&
          ((part as Record<string, unknown>).annotations as unknown[])
            .length === 0
        ),
    )
  ) {
    throw new InvalidCrossProviderRequestError();
  }
  return (part as { text: string }).text;
}

/** A completed Responses user item may shed its source ID only if its parts remain portable. */
export function portableResponsesUserMessage(
  raw: Record<string, unknown>,
): void {
  if (
    (raw.type !== undefined && raw.type !== "message") ||
    raw.role !== "user" ||
    (raw.status !== undefined && raw.status !== "completed") ||
    (raw.id !== undefined && (typeof raw.id !== "string" || !raw.id)) ||
    Object.keys(raw).some(
      (key) => !["type", "role", "content", "id", "status"].includes(key),
    )
  ) {
    throw new InvalidCrossProviderRequestError();
  }
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        throw new InvalidCrossProviderRequestError();
      }
      const value = part as Record<string, unknown>;
      if (["input_text", "output_text", "text"].includes(String(value.type))) {
        if (
          typeof value.text !== "string" ||
          Object.keys(value).some(
            (key) =>
              key !== "type" &&
              key !== "text" &&
              !(
                key === "annotations" &&
                value.type === "output_text" &&
                Array.isArray(value.annotations) &&
                value.annotations.length === 0
              ),
          )
        ) {
          throw new InvalidCrossProviderRequestError();
        }
      }
    }
  }
}

/**
 * Copy of a wire block without `cache_control` (also on `tool_result` parts).
 * Returns the block itself when there is nothing to drop; never mutates, since
 * `raw` provenance is shared with the retained request.
 */
function withoutCacheControl(
  block: Record<string, unknown>,
): Record<string, unknown> {
  const { cache_control: _client, ...rest } = block;
  const parts = rest.content;
  if (Array.isArray(parts)) {
    rest.content = parts.map((p) =>
      p && typeof p === "object" && !Array.isArray(p)
        ? withoutCacheControl(p as Record<string, unknown>)
        : p,
    );
  } else if (_client === undefined) {
    return block;
  }
  return rest;
}

/** Convert a `GatewayContentBlock` back to Anthropic's wire format. */
function toAnthropicBlock(
  block: GatewayContentBlock,
  source: GatewayRequest["protocol"],
  role?: GatewayMessage["role"],
): Record<string, unknown> {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };

    case "thinking":
      return {
        type: "thinking",
        thinking: block.thinking,
        ...(block.signature != null
          ? { signature: block.signature }
          : undefined),
      };

    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.input,
      };

    case "tool_result": {
      if (source === "openai") requireTextOnlyToolResult(block);
      const result: Record<string, unknown> = {
        type: "tool_result",
        tool_use_id: block.toolUseId,
        content: block.content.map((part) =>
          toAnthropicBlock(part, source, role),
        ),
      };
      if (block.isError) result.is_error = true;
      return result;
    }

    case "opaque":
      if (source === "openai-responses") {
        if (block.responsesItem && block.raw.type === "function_call") {
          return portableResponsesFunctionCall(block.raw);
        }
        if (block.responsesItem && block.raw.type === "function_call_output") {
          return {
            type: "tool_result",
            tool_use_id: block.raw.call_id,
            content: portableResponsesToolOutput(block.raw),
          };
        }
        if (
          block.responsesItem &&
          (block.raw.type === "message" ||
            (block.raw.type === undefined && block.raw.role === "assistant"))
        ) {
          return {
            type: "text",
            text: portableResponsesAssistantText(block.raw),
          };
        }
        if (!isImageBlock(block.raw) || block.responsesItem) {
          throw new InvalidCrossProviderRequestError();
        }
      }
      if (isImageBlock(block.raw)) {
        if (source !== "anthropic" && role !== "user") {
          throw new InvalidCrossProviderRequestError();
        }
        return toAnthropicImage(block.raw, source);
      }
      if (source !== "anthropic") throw new InvalidCrossProviderRequestError();
      // Re-emit the original block verbatim.
      // Return a fresh envelope because conversation caching annotates the
      // serialized block with `cache_control`; mutating `raw` would mutate
      // request-only provenance retained on the GatewayMessage.
      return { ...block.raw };
  }
}

// ---------------------------------------------------------------------------
// parseAnthropicRequest
// ---------------------------------------------------------------------------

/**
 * Parse a raw Anthropic `/v1/messages` request body into a `GatewayRequest`.
 *
 * Lenient: unknown top-level fields are preserved in `metadata` for
 * faithful upstream forwarding. Content normalization handles both
 * string and array forms.
 */
export function parseAnthropicRequest(
  body: unknown,
  headers: Record<string, string>,
): GatewayRequest {
  const raw = (body ?? {}) as Record<string, unknown>;

  // --- Extract known fields ---
  const model = asString(raw.model);
  const system = normalizeSystem(raw.system);
  const stream = raw.stream === true;
  const maxTokens = typeof raw.max_tokens === "number" ? raw.max_tokens : 4096;

  // --- Messages ---
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const messages: GatewayMessage[] = rawMessages.map(
    (msg: Record<string, unknown>) => ({
      role: msg.role === "assistant" ? "assistant" : "user",
      ...normalizeMessageContent(msg.content),
    }),
  );

  // --- Tools ---
  const rawTools = Array.isArray(raw.tools) ? raw.tools : [];
  const tools: GatewayTool[] = rawTools.map((t: Record<string, unknown>) => ({
    name: asString(t.name),
    description: asString(t.description),
    inputSchema: (t.input_schema as Record<string, unknown>) ?? {},
  }));

  // --- Metadata: everything the gateway doesn't explicitly process ---
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_BODY_FIELDS.has(key)) {
      metadata[key] = value;
    }
  }

  return {
    protocol: "anthropic",
    model,
    system,
    messages,
    tools,
    stream,
    maxTokens,
    metadata,
    rawHeaders: headers,
    sourceInput: {
      itemCount: rawMessages.length,
      inputDigest: digestChain(rawMessages),
      boundarySafe: rawMessages.length > 0,
      retainedItems: 0,
    },
  };
}

export function parseAnthropicRequestChunks(
  chunks: AsyncIterable<Uint8Array>,
  headers: Record<string, string>,
): Promise<GatewayRequest> {
  const boundary = parseContextBoundary(headers, "anthropic");
  return parseStreamedRequest(chunks, {
    streamKey: "messages",
    captureKeys: "*",
    contextBoundary: boundary,
    describeBoundary: (messages) => ({
      boundarySafe: messages.length > 0,
      retainedItems: 0,
    }),
    createItemsBuilder: createAnthropicMessagesBuilder,
    parseSync: (raw) => parseAnthropicRequest(raw, headers),
    assemble(raw, streamed) {
      const req = parseAnthropicRequest(raw, headers);
      if (streamed !== undefined) req.messages = streamed;
      return req;
    },
  });
}

// ---------------------------------------------------------------------------
// Caching options
// ---------------------------------------------------------------------------

/**
 * Options controlling Anthropic prompt caching behavior.
 *
 * Two independent mechanisms:
 *  1. **System prompt caching**: sends `system` as a block array with an
 *     explicit `cache_control` breakpoint. This is the highest-stability
 *     cache slot — the system prompt rarely changes within a session.
 *  2. **Conversation caching**: places an explicit `cache_control` breakpoint
 *     on the last message block, enabling Anthropic to cache the conversation
 *     prefix up to that point. Between consecutive stable turns (same gradient
 *     layer, no distillation arrival, no window eviction), the prefix is
 *     byte-identical → cache reads at 0.1× base cost vs 1× uncached.
 *
 * Meta request passthrough (title gen, summaries, etc.) should NEVER enable caching — their
 * content varies every call, producing 1.25× write cost with zero reads.
 */
export type AnthropicCacheOptions = {
  /**
   * Cache the system prompt with an explicit breakpoint.
   * - `"5m"` — default 5-minute TTL (conversation turns, frequent enough
   *   for 5m refresh)
   * - `"1h"` — extended 1-hour TTL (worker calls that come in bursts
   *   separated by minutes of user thinking)
   * - `false` — no system caching
   */
  systemTTL?: "5m" | "1h" | false;

  /**
   * Stable LTM text (preference entries) to inject as system[1] with an
   * explicit 1h cache breakpoint. Pinned for ≥1h even through curation
   * changes so the Anthropic prompt cache prefix stays warm.
   *
   * When provided AND systemTTL is set, the system becomes a 2-block array:
   *   system[0]: host prompt        — no cache_control (covered by [1]'s prefix)
   *   system[1]: stable LTM (prefs) — cache_control: 1h TTL
   *
   * Context-bound LTM (gotchas, patterns, architecture) is NO LONGER
   * injected as a system[2] block — it rides the durable prompt-delta
   * channel (a user→assistant pair appended mid-session). See
   * `buildKnowledgeDeltaMessage` in pipeline.ts (issue #1502 redesign).
   */
  stableLtmSystem?: string;

  /**
   * Cache the last tool definition with an explicit 1h breakpoint.
   * Tool definitions (including our injected recall tool) are stable
   * across turns — caching them avoids re-processing on every request.
   */
  cacheTools?: boolean;

  /**
   * Place an explicit `cache_control` breakpoint on the last block of the
   * last message, enabling Anthropic to cache the conversation prefix.
   *
   * When `true`, the gateway adds `cache_control: { type: "ephemeral" }`
   * to the final content block. On the next turn, Anthropic's lookback
   * window finds the prior breakpoint, reads the cached prefix (0.1×
   * cost), and writes only the new tail (1.25×).
   */
  cacheConversation?: boolean;

  /**
   * TTL for the conversation cache breakpoint.
   * - `"5m"` (default) — standard Anthropic ephemeral (5 min eviction)
   * - `"1h"` — extended 1-hour TTL (requires Anthropic extended cache tier).
   *   Costs 2× input price per write instead of 1.25×, but dramatically
   *   reduces cold-cache frequency for users who take frequent short breaks.
   *
   * Only applies when `cacheConversation` is true.
   */
  conversationTTL?: "5m" | "1h";

  /**
   * Number of leading messages that form Lore's stable distilled prefix
   * (`buildPrefixMessages` output: a [user, assistant] pair, so 0 or 2). When
   * `> 0` AND there is a raw window beyond it, an EXTRA `cache_control`
   * breakpoint is placed on the last block of `messages[distilledPrefixLength-1]`.
   *
   * Rationale: without it the conversation has ONE breakpoint (the moving tail),
   * so ANY mid-conversation divergence (window shift, tool-result resolution,
   * post-idle re-render) collapses the whole conversation block back to the
   * system+tools head (~54K observed). The distilled prefix is Lore-generated
   * and byte-stable between meta-distillations, so a breakpoint at its boundary
   * gives a much closer fallback: a raw-window divergence keeps the prefix cached
   * instead of re-writing it. Uses the 4th (and last) Anthropic breakpoint slot
   * — the other three are system[1], tools, and the conversation tail.
   *
   * The breakpoint inherits the 1h `systemTTL` (like tools): the prefix is
   * stable, so the longer eviction window is what lets it survive an idle gap
   * and be read (not re-written) on the returning turn.
   *
   * Only applies when `cacheConversation` is true.
   */
  distilledPrefixLength?: number;
};

export type AnthropicRequestOptions = {
  /** Remove root combinators rejected by Anthropic-compatible native APIs. */
  sanitizeRootToolSchemas?: boolean;
};

const ROOT_TOOL_SCHEMA_COMBINATORS = [
  "oneOf",
  "allOf",
  "anyOf",
  "not",
  "if",
  "then",
  "else",
] as const;

/**
 * Anthropic Messages rejects combinators at the input schema root. Keep the
 * full schema internally for validation. Only the intercepted recall tool may
 * remove rejected root keywords from its wire schema; ordinary tools fail
 * closed because removing those keywords changes validation. Nested
 * combinators remain valid JSON Schema.
 */
function sanitizeAnthropicToolInputSchema(
  inputSchema: Record<string, unknown>,
  allowLossyRootCombinatorRemoval = false,
): Record<string, unknown> {
  const schema = { ...inputSchema };
  const hasRootCombinator = ROOT_TOOL_SCHEMA_COMBINATORS.some((keyword) =>
    Object.hasOwn(schema, keyword),
  );
  if (hasRootCombinator && !allowLossyRootCombinatorRemoval) {
    throw new Error(
      "Anthropic tool schema root combinators cannot be removed without changing validation",
    );
  }
  for (const keyword of ROOT_TOOL_SCHEMA_COMBINATORS) delete schema[keyword];
  if (
    hasRootCombinator &&
    allowLossyRootCombinatorRemoval &&
    schema.type !== "object"
  ) {
    throw new Error("Anthropic tool schema must retain an object root");
  }
  return schema;
}

// ---------------------------------------------------------------------------
// buildAnthropicRequest
// ---------------------------------------------------------------------------

/**
 * Convert a `GatewayRequest` back to Anthropic API format for upstream
 * forwarding.
 *
 * Returns the relative path, headers, and JSON body. The caller prepends
 * the upstream base URL.
 *
 * @param req   The normalized gateway request
 * @param cache Optional caching configuration. When omitted, no
 *              `cache_control` annotations are added (passthrough behavior).
 */
export function buildAnthropicRequest(
  req: GatewayRequest,
  cache?: AnthropicCacheOptions,
  options: AnthropicRequestOptions = {},
): {
  url: string;
  headers: Record<string, string>;
  body: unknown;
} {
  if (req.extras?.response_format !== undefined) {
    const format = req.extras.response_format;
    if (
      !format ||
      typeof format !== "object" ||
      Array.isArray(format) ||
      format.type !== "text" ||
      Object.keys(format).some((key) => key !== "type")
    ) {
      throw new InvalidCrossProviderRequestError();
    }
  }
  if (req.extras?.text !== undefined) {
    const text = req.extras.text;
    if (!text || typeof text !== "object" || Array.isArray(text)) {
      throw new InvalidCrossProviderRequestError();
    }
    const controls = text as Record<string, unknown>;
    const format = controls.format;
    if (
      Object.keys(controls).some((key) => key !== "format") ||
      (format !== undefined &&
        (!format ||
          typeof format !== "object" ||
          Array.isArray(format) ||
          (format as Record<string, unknown>).type !== "text" ||
          Object.keys(format).some((key) => key !== "type")))
    ) {
      throw new InvalidCrossProviderRequestError();
    }
  }
  // --- Headers ---
  // Forward non-managed client headers first (provider-specific headers like
  // anthropic-beta, user-agent, etc.), then overlay gateway-managed headers
  // so they always take precedence.
  const headers: Record<string, string> = {
    ...forwardClientHeaders(req.rawHeaders),
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
  };

  // Forward auth from the original request (API key or OAuth Bearer).
  // Overlays any forwarded auth headers to ensure correct scheme.
  const cred = extractAuth(req.rawHeaders);
  if (cred) {
    Object.assign(headers, authHeaders(cred));
  }

  // --- Body ---
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    stream: req.stream,
  };

  // System — only include if non-empty
  if (req.system) {
    const systemTTL = cache?.systemTTL;
    const stableLtm = cache?.stableLtmSystem;

    if (systemTTL) {
      // 2-block system prompt for cache efficiency:
      //   system[0]: Host prompt        — no cache_control (covered by prefix)
      //   system[1]: Stable LTM (prefs) — cache_control: 1h TTL
      //
      // Anthropic prefix caching means system[1]'s 1h breakpoint covers
      // system[0] too (prefix up to the breakpoint). The host prompt
      // doesn't need its own breakpoint — one on system[1] is sufficient.
      // Context-bound LTM rides the durable prompt-delta channel (no
      // system[2] block) — see pipeline.ts `buildKnowledgeDeltaMessage`.
      const blocks: Record<string, unknown>[] = [
        { type: "text", text: req.system },
      ];

      if (stableLtm) {
        // Stable LTM gets a cache breakpoint — preferences are pinned by
        // design so the prefix stays warm across turns and sessions. The
        // host prompt (system[0]) needs no cache_control — Anthropic prefix
        // caching means system[1]'s breakpoint covers everything before it.
        // Use 1h extended TTL on native Anthropic; bare ephemeral on
        // third-party endpoints that may not support the ttl extension.
        blocks.push({
          type: "text",
          text: stableLtm,
          cache_control:
            systemTTL === "1h"
              ? { type: "ephemeral", ttl: "1h" }
              : { type: "ephemeral" },
        });
      } else {
        // No stable LTM — fall back to putting the cache breakpoint on
        // the host prompt itself using the caller's requested TTL.
        const cacheControl: Record<string, string> =
          systemTTL === "1h"
            ? { type: "ephemeral", ttl: "1h" }
            : { type: "ephemeral" };
        blocks[0].cache_control = cacheControl;
      }

      body.system = blocks;
    } else {
      // No caching — concatenate stable LTM into a single string.
      body.system = stableLtm ? `${req.system}\n\n${stableLtm}` : req.system;
    }
  }

  // Messages
  const messages = req.messages.map((msg) => {
    // A completed Responses user envelope keeps its ID/status for native
    // replay. On a foreign wire, project the validated visible parts instead.
    const provenance = msg.provenanceContent;
    const userItem = provenance?.length === 1 ? provenance[0] : undefined;
    const portableUserItem =
      req.protocol === "openai-responses" &&
      msg.role === "user" &&
      userItem?.type === "opaque" &&
      userItem.responsesItem &&
      (userItem.raw.type === "message" || userItem.raw.type === undefined) &&
      userItem.raw.role === "user";
    if (portableUserItem) portableResponsesUserMessage(userItem.raw);
    return {
      role: msg.role,
      // Thinking/signature blocks live in request-only provenance. Re-emit
      // the complete native sequence only while the pipeline permits it.
      content: (portableUserItem
        ? msg.content
        : (provenance ?? msg.content)
      ).map((block) => {
        const wire = toAnthropicBlock(block, req.protocol, msg.role);
        // Anthropic allows at most 4 cache_control blocks per request. Lore's
        // own conversation breakpoints use the slots, so a client-supplied
        // marker (kept verbatim in provenance) would push the body past it.
        return cache?.cacheConversation ? withoutCacheControl(wire) : wire;
      }),
    };
  });

  // Conversation caching: place a breakpoint on the final content block of
  // the last message. Anthropic's 20-block lookback finds the prior turn's
  // breakpoint, reads the cached prefix, and writes only the new tail.
  if (cache?.cacheConversation && messages.length > 0) {
    // Interior breakpoint on the distilled-prefix boundary. The prefix is
    // Lore-generated and byte-stable between meta-distillations; a breakpoint
    // here means a mid-conversation divergence in the raw window falls back to
    // the cached prefix (~124K) instead of collapsing to the system+tools head
    // (~54K). Uses a 1h TTL (like tools) so it survives an idle gap and is read
    // — not re-written — on the returning turn. Guarded to only fire when there
    // is a raw window beyond the prefix (else the tail breakpoint below already
    // covers it, and a second breakpoint on the same block is wasted).
    const prefixLen = cache.distilledPrefixLength ?? 0;
    if (prefixLen > 0 && prefixLen < messages.length) {
      const prefixMsg = messages[prefixLen - 1];
      const prefixBlock = [...(prefixMsg?.content ?? [])]
        .reverse()
        .find(
          (block) =>
            block.type !== "thinking" && block.type !== "redacted_thinking",
        );
      if (prefixBlock) {
        prefixBlock.cache_control =
          cache.systemTTL === "1h"
            ? { type: "ephemeral", ttl: "1h" }
            : { type: "ephemeral" };
      }
    }

    const lastMsg = messages[messages.length - 1];
    const lastBlock = [...(lastMsg?.content ?? [])]
      .reverse()
      .find(
        (block) =>
          block.type !== "thinking" && block.type !== "redacted_thinking",
      );
    if (lastBlock) {
      // Use configured TTL: "1h" for extended cache tier (2× write cost but
      // 12× longer eviction window), bare ephemeral (5m) otherwise.
      lastBlock.cache_control =
        cache.conversationTTL === "1h"
          ? { type: "ephemeral", ttl: "1h" }
          : { type: "ephemeral" };
    }
  }

  body.messages = messages;

  // Tools — only include if present
  if (req.tools.length > 0) {
    const tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema:
        options.sanitizeRootToolSchemas === false
          ? { ...t.inputSchema }
          : sanitizeAnthropicToolInputSchema(
              t.inputSchema,
              t.gatewayOwned === true,
            ),
    }));

    // Tool caching: place a breakpoint on the last tool definition.
    // Tool definitions (including our recall tool) are stable across turns.
    // Use 1h extended TTL when systemTTL is "1h" (native Anthropic); bare
    // ephemeral otherwise (third-party Anthropic-compatible endpoints may
    // reject the extended ttl field).
    if (cache?.cacheTools && tools.length > 0) {
      const lastTool = tools[tools.length - 1];
      if (lastTool) {
        (lastTool as Record<string, unknown>).cache_control =
          cache.systemTTL === "1h"
            ? { type: "ephemeral", ttl: "1h" }
            : { type: "ephemeral" };
      }
    }

    body.tools = tools;
  }

  // Restore all metadata params (temperature, top_p, stop_sequences, etc.)
  for (const [key, value] of Object.entries(req.metadata)) {
    body[key] = value;
  }

  return {
    url: "/v1/messages",
    headers,
    body,
  };
}

// ---------------------------------------------------------------------------
// buildAnthropicNonStreamResponse
// ---------------------------------------------------------------------------

/**
 * Parse an Anthropic-format response JSON back into a `GatewayResponse`.
 *
 * This is the inverse of `buildAnthropicNonStreamResponse`. Used when the
 * pipeline returns Anthropic-format JSON that needs to be translated to
 * another protocol (OpenAI Chat Completions, OpenAI Responses API).
 */
export function parseAnthropicResponseJSON(
  json: Record<string, unknown>,
): GatewayResponse {
  const content: GatewayContentBlock[] = [];
  const toolIdentities = new Set<string>();
  const rawContent = json.content as Array<Record<string, unknown>> | undefined;
  if (rawContent) {
    for (const block of rawContent) {
      switch (block.type) {
        case "text":
          content.push({ type: "text", text: asString(block.text) });
          break;
        case "thinking":
          content.push({
            type: "thinking",
            thinking: asString(block.thinking),
            ...(block.signature
              ? { signature: asString(block.signature) }
              : undefined),
          });
          break;
        case "redacted_thinking":
          content.push({ type: "opaque", raw: block, requestOnly: true });
          break;
        case "tool_use": {
          const id = asString(block.id);
          if (!id || toolIdentities.has(id)) {
            throw new Error("malformed Anthropic response tool identity");
          }
          toolIdentities.add(id);
          content.push({
            type: "tool_use",
            id,
            name: asString(block.name),
            input: block.input,
          });
          break;
        }
        case "server_tool_use": {
          const id = asString(block.id);
          if (!id || toolIdentities.has(id)) {
            throw new Error("malformed Anthropic response tool identity");
          }
          toolIdentities.add(id);
          content.push({ type: "opaque", raw: block });
          break;
        }
        default:
          // Preserve unknown response block types as opaque so no data is
          // silently lost (lossless-by-default for future modalities).
          content.push({ type: "opaque", raw: block });
          break;
      }
    }
  }

  const usage = validateAnthropicUsage(json.usage, {
    message: "malformed Anthropic response usage",
    requireInput: true,
    requireOutput: true,
  });

  return {
    id: asString(json.id),
    model: asString(json.model),
    content,
    stopReason: normalizeAnthropicStopReason(
      String((json.stop_reason as string) ?? "end_turn"),
    ),
    usageComplete:
      typeof usage?.input_tokens === "number" &&
      typeof usage?.output_tokens === "number",
    usage: {
      inputTokens: (usage?.input_tokens as number | undefined) ?? 0,
      outputTokens: (usage?.output_tokens as number | undefined) ?? 0,
      cacheReadInputTokens: usage?.cache_read_input_tokens as
        | number
        | undefined,
      cacheCreationInputTokens: usage?.cache_creation_input_tokens as
        | number
        | undefined,
    },
  };
}

/**
 * Build a non-streaming Anthropic response JSON from a `GatewayResponse`.
 *
 * Produces the standard Anthropic `/v1/messages` response shape with
 * `type: "message"`, `role: "assistant"`, content blocks, and usage.
 */
export function buildAnthropicNonStreamResponse(
  resp: GatewayResponse,
): unknown {
  const u = resp.usage ?? ZERO_USAGE;
  const usage: Record<string, number> = {
    input_tokens: u.inputTokens,
    output_tokens: u.outputTokens,
  };

  if (u.cacheReadInputTokens != null) {
    usage.cache_read_input_tokens = u.cacheReadInputTokens;
  }
  if (u.cacheCreationInputTokens != null) {
    usage.cache_creation_input_tokens = u.cacheCreationInputTokens;
  }

  return {
    id: resp.id,
    type: "message",
    role: "assistant",
    model: resp.model,
    content: resp.content.map((block) => toAnthropicBlock(block, "anthropic")),
    stop_reason: toAnthropicStopReason(resp.stopReason),
    stop_sequence: null,
    usage,
  };
}
