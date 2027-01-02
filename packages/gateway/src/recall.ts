/**
 * Gateway recall interception — transparent memory search for any client.
 *
 * Uses a unified "Marker and Expand" strategy:
 *
 *  1. **On response (to client):** The recall `tool_use` block is replaced
 *     with a text marker. Responses clients receive an invisible unique anchor;
 *     other clients receive status text plus the same anchor. The recall result
 *     is stored in session state under that unique key.
 *
 *  2. **On request (from client):** Marker text blocks in the conversation
 *     are expanded back into the original `tool_use` + `tool_result` pairs
 *     before forwarding upstream.
 *
 *  For recall-only responses, a follow-up call is still made internally
 *  so the model can continue in the same HTTP response (seamless UX).
 *
 * All recall execution delegates to the metadata-aware core recall runner.
 */
import {
  runRecallWithMetadata,
  MAX_RECALL_BATCH_IDS,
  isRecallDetailRef,
  isValidRecallId,
  isValidRecallQuery,
  RECALL_TOOL_INPUT_SCHEMA,
  RECALL_TOOL_NAME as CORE_RECALL_TOOL_NAME,
  RECALL_TOOL_DESCRIPTION,
  parseRecallToolArguments,
  config as loreConfig,
  type RecallScope,
  type RecallCoverage,
  type LLMClient,
} from "@loreai/core";
import { createHash } from "node:crypto";

import type {
  GatewayTool,
  GatewayRequest,
  GatewayResponse,
  GatewayToolUseBlock,
  GatewayMessage,
  GatewayContentBlock,
  RecallStore,
  StoredRecall,
} from "./translate/types";
import { promiseAgainstAbort } from "./abort-race";
import { cancelAndReleaseReader } from "./stream/anthropic";
import { looksLikeSSE } from "./translate/types";
import { normalizeAnthropicBlock } from "./translate/anthropic";
import { MAX_RECALL_EXECUTIONS } from "./recall-budget";
import { reportRecallDiagnostic } from "./recall-diagnostics";

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

const GATEWAY_RECALL_TOOL_BRAND = Symbol("lore.gateway-recall-tool");

type BrandedGatewayRecallTool = GatewayTool & {
  readonly [GATEWAY_RECALL_TOOL_BRAND]: true;
};

function brandGatewayRecallTool(tool: GatewayTool): BrandedGatewayRecallTool {
  return { ...tool, [GATEWAY_RECALL_TOOL_BRAND]: true };
}

function hasGatewayRecallBrand(tool: GatewayTool): boolean {
  return (
    (tool as Partial<BrandedGatewayRecallTool>)[GATEWAY_RECALL_TOOL_BRAND] ===
    true
  );
}

function withoutGatewayRecallBrand(tool: GatewayTool): GatewayTool {
  const { [GATEWAY_RECALL_TOOL_BRAND]: _brand, ...unbranded } =
    tool as GatewayTool & {
      [GATEWAY_RECALL_TOOL_BRAND]?: true;
    };
  return unbranded;
}

// Description decoration is gateway-owned. Brand only exact contracts before
// decoration so matching names or client-supplied ownership flags never grant
// the private marker/replay path.
// Provider-facing schemas omit root combinators for compatibility; the shared
// argument parser enforces the query/id/ids requirement at execution.
const RECALL_GATEWAY_INPUT_SCHEMA = Object.fromEntries(
  Object.entries(RECALL_TOOL_INPUT_SCHEMA).filter(
    ([keyword]) =>
      keyword !== "anyOf" &&
      keyword !== "oneOf" &&
      keyword !== "allOf" &&
      keyword !== "not" &&
      keyword !== "if",
  ),
);

/** Gateway representation of the shared recall tool contract. */
export const RECALL_GATEWAY_TOOL = brandGatewayRecallTool({
  name: CORE_RECALL_TOOL_NAME,
  description: RECALL_TOOL_DESCRIPTION,
  gatewayOwned: true,
  inputSchema: RECALL_GATEWAY_INPUT_SCHEMA,
});

export const RECALL_TOOL_NAME = CORE_RECALL_TOOL_NAME;

// Durable replay needs the result and anchor, never the free-form search input.
const PERSISTED_RECALL_QUERY = "[recall query omitted from persistent state]";

/**
 * Prevent an Anthropic-compatible model from issuing parallel recall calls.
 * Explicitly disabling tools remains authoritative; malformed or missing
 * choices fall back to the valid `auto` shape.
 */
export function withParallelToolUseDisabled(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const choice = { ...(value as Record<string, unknown>) };
    if (choice.type === "none") {
      return choice;
    }
    if (
      choice.type === "auto" ||
      choice.type === "any" ||
      choice.type === "tool"
    ) {
      return { ...choice, disable_parallel_tool_use: true };
    }
  }
  return { type: "auto", disable_parallel_tool_use: true };
}

/** @deprecated Compatibility alias for the policy's emergency execution ceiling. */
export const MAX_RECALL_DEPTH = MAX_RECALL_EXECUTIONS;
export const MAX_RECALL_STORE_ENTRIES = 128;
export const MAX_RECALL_STORE_BYTES = 1024 * 1024;
const MAX_RECALL_COMPANION_TOOL_USES = 128;

// ---------------------------------------------------------------------------
// Marker utilities — human-readable text ↔ recall tool round-trip
// ---------------------------------------------------------------------------

/** Scope → human-readable label for marker text. */
const SCOPE_LABELS: Record<string, string> = {
  all: "all archives",
  session: "session history",
  project: "project archives",
  knowledge: "knowledge base",
};

/** Reverse: label → scope enum. */
const LABEL_TO_SCOPE: Record<string, RecallScope> = Object.fromEntries(
  Object.entries(SCOPE_LABELS).map(([k, v]) => [v, k as RecallScope]),
);

/** Map a recall scope to a human-readable label. */
export function scopeToLabel(scope: string = "all"): string {
  return SCOPE_LABELS[scope] ?? SCOPE_LABELS.all;
}

/** Map a human-readable label back to a scope enum value. */
export function labelToScope(label: string): RecallScope {
  return LABEL_TO_SCOPE[label] ?? "all";
}

/**
 * Build a marker text string for a recall tool call.
 *
 * Format: `📚 Searching <scope-label> for "<query>"…`
 * When `id` is provided (detail lookup), uses: `📚 Fetching detail for <id>…`
 */
export function buildRecallMarker(
  query: string,
  scope: string = "all",
  id?: string,
  ids?: readonly string[],
): string {
  if (ids && ids.length > 0)
    return `📚 Fetching details for ${ids.length} sources…`;
  if (id)
    return `📚 Fetching detail for ${
      isValidRecallId(id) || isRecallDetailRef(id) ? id : "an invalid source"
    }…`;
  return `📚 Searching ${scopeToLabel(scope)} for "${query}"…`;
}

/** Regex to parse a recall marker back into query + scope. */
const MARKER_REGEX = /^📚 Searching (.+?) for "([\s\S]+?)"…(?=\n|$)/;
const MAX_RECALL_MARKER_CHARS = 1024;

/** Regex to parse an id-based recall marker. */
const ID_MARKER_REGEX = /^📚 Fetching detail for ([\s\S]+?)…(?=\n|$)/;
const BATCH_MARKER_REGEX = /^📚 Fetching details for ([1-8]) sources…(?=\n|$)/;
const TRUNCATED_DETAIL_ID_RE =
  /^(?:(?:k|xk|d|e|r):[0-9a-f-]{1,64}|t:(?:[0-9a-f-]{1,64}|lore_tm_v1_[a-z0-9_-]{1,64}))$/i;

function isValidBatchMarker(text: string): boolean {
  const match = BATCH_MARKER_REGEX.exec(text);
  if (!match) return false;
  return Number(match[1]) <= MAX_RECALL_BATCH_IDS;
}

/** Invisible Responses transcript anchor. Markdown renderers omit comments. */
const ANCHOR_REGEX =
  /^<!-- lore-recall:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) -->$/;

export function buildRecallAnchor(toolUseId: string): string {
  return `<!-- lore-recall:${encodeURIComponent(toolUseId)} -->`;
}

/** Keep the visible status while assigning every replay a unique key. */
export function buildAnchoredRecallMarker(
  query: string,
  scope: string,
  id: string | undefined,
  ids: readonly string[] | undefined,
  anchorId: string,
): string {
  return `${buildRecallMarker(query, scope, id, ids)}\n${buildRecallAnchor(anchorId)}`;
}

export function parseRecallAnchor(text: string): string | null {
  const match = ANCHOR_REGEX.exec(text);
  return match && buildRecallAnchor(match[1]) === text ? match[1] : null;
}

export function parseRecallAnchorFromText(text: string): string | null {
  const direct = parseRecallAnchor(text);
  if (direct) return direct;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const anchor = parseRecallAnchor(line);
    if (!anchor) continue;
    const prefix = lines.slice(0, index).join("\n");
    if (
      (!prefix.endsWith("\n") &&
        !prefix.endsWith("\r") &&
        parseRecallMarker(prefix) !== null &&
        recallMarkerContinuation(prefix) === "") ||
      isValidBatchMarker(prefix)
    )
      return anchor;
  }
  return null;
}

/** Drop cache breakpoints, which clients move on every turn, at any depth. */
function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, item]) => [
        key,
        // Tool inputs and schemas are user data, not wire envelopes.
        key === "input" ? item : withoutCacheControl(item),
      ]),
  );
}

/**
 * Give one Anthropic block the same shape whether Lore captured it from a
 * response or parsed it back out of the client's next request.
 *
 * Two request-only envelopes otherwise make an unchanged transcript look
 * edited. A `thinking` block is captured as a typed block but replayed inside
 * an opaque one. A text block is opaque only while it carries a cache
 * breakpoint, which the client moves to a later message on the next turn.
 */
function canonicalAnchorBlock(block: GatewayContentBlock): GatewayContentBlock {
  if (block.type === "thinking") {
    return canonicalThinking(block.thinking, block.signature);
  }
  if (block.type !== "opaque" || block.requestOnly !== true) return block;
  const raw = withoutCacheControl(block.raw) as Record<string, unknown>;
  if (raw.type === "thinking") {
    return canonicalThinking(raw.thinking, raw.signature);
  }
  return raw.type === "text" || raw.type === "tool_result"
    ? normalizeAnthropicBlock(raw)
    : { ...block, raw };
}

function canonicalThinking(
  thinking: unknown,
  signature: unknown,
): GatewayContentBlock {
  return {
    type: "thinking",
    thinking: typeof thinking === "string" ? thinking : "",
    ...(typeof signature === "string" && signature ? { signature } : {}),
  };
}

/** Fingerprint the complete transcript prefix that precedes a replay anchor. */
export function recallAnchorContext(
  messages: GatewayMessage[],
  beforeIndex = messages.length,
  assistantPrefix: GatewayContentBlock[] = [],
): string {
  return hashAnchorContext(messages, beforeIndex, assistantPrefix, true);
}

/**
 * How a stored anchor matches this transcript prefix, if it does.
 *
 * `released` anchors come from 0.41.1 or earlier, which hashed the raw blocks.
 * They stay valid, but their follow-up request differed from what replay
 * restores. Live sessions must keep replaying them exactly as they did, or the
 * upgrade itself would invalidate the thinking that came after.
 */
function matchRecallAnchor(
  stored: string | undefined,
  messages: GatewayMessage[],
  beforeIndex: number,
  assistantPrefix: GatewayContentBlock[],
): "current" | "released" | undefined {
  if (!stored) return undefined;
  const hash = (canonical: boolean): string =>
    hashAnchorContext(messages, beforeIndex, assistantPrefix, canonical);
  if (stored === hash(true)) return "current";
  return stored === hash(false) ? "released" : undefined;
}

function hashAnchorContext(
  messages: GatewayMessage[],
  beforeIndex: number,
  assistantPrefix: GatewayContentBlock[],
  canonical: boolean,
): string {
  const normalized: GatewayMessage[] = [];
  const append = (message: GatewayMessage): void => {
    const source = message.provenanceContent ?? message.content;
    const content = canonical ? source.map(canonicalAnchorBlock) : source;
    if (content.length === 0) return;
    const previous = normalized[normalized.length - 1];
    if (previous?.role === message.role) {
      previous.content.push(...content);
    } else {
      normalized.push({ role: message.role, content: [...content] });
    }
  };
  for (const message of messages.slice(0, beforeIndex)) append(message);
  if (assistantPrefix.length > 0) {
    append({ role: "assistant", content: assistantPrefix });
  }
  const hash = createHash("sha256");
  const frame = (value: unknown): void => {
    const payload = JSON.stringify(value);
    hash.update(`${Buffer.byteLength(payload)}:`);
    hash.update(payload);
  };
  // Tells the two formats apart even when no block needed normalizing.
  if (canonical) frame("canonical");
  normalized.forEach((message, index) =>
    frame([index, message.role, message.content]),
  );
  return hash.digest("hex");
}

/** A replayed Anthropic thinking block, kept outside the visible content. */
function isAnthropicThinkingEnvelope(block: GatewayContentBlock): boolean {
  return (
    block.type === "opaque" &&
    block.requestOnly === true &&
    (block.raw.type === "thinking" || block.raw.type === "redacted_thinking")
  );
}

function recallMessagePrefix(
  message: GatewayMessage,
  visibleBlocks: number,
): GatewayContentBlock[] {
  if (!message.provenanceContent || !message.provenancePositions) {
    return message.content.slice(0, visibleBlocks);
  }
  const end =
    visibleBlocks < message.provenancePositions.length
      ? message.provenancePositions[visibleBlocks]
      : message.provenanceContent.length;
  const prefix = message.provenanceContent.slice(0, end);
  // A multi-part Responses message stores all raw parts inside one shared
  // envelope at `end`, so `slice(0, end)` omits preceding parts of that item.
  // Reconstruct the 1-part-per-envelope prefix that `responsesProvenanceContent`
  // hashed when the anchor was bound on response capture.
  const target = message.content[visibleBlocks];
  const shared =
    visibleBlocks < message.provenancePositions.length &&
    target?.responsesContentIndex !== undefined &&
    target.responsesContentIndex > 0
      ? sharedResponsesEnvelope(message, visibleBlocks)
      : undefined;
  if (shared) {
    const envelope = message.provenanceContent[shared.provenanceIndex];
    if (envelope?.type === "opaque") {
      // Response-time anchor capture (`responsesProvenanceContent`) emits one
      // `{ type: "opaque", raw: { ...raw, content: [part] }, responsesItem: true }`
      // envelope per preceding raw part without request-only ordinals.
      for (const part of (shared.raw.content as unknown[]).slice(
        0,
        target.responsesContentIndex,
      )) {
        prefix.push({
          type: "opaque",
          raw: { ...shared.raw, content: [part] },
          responsesItem: true,
        });
      }
    }
  }
  return prefix;
}

/**
 * OpenAI Chat Completions serializes assistant `content` and `tool_calls` as
 * separate fields, so `parseAssistantContent` places the text marker at index 0
 * and all `tool_use` blocks after it — even when the original response had
 * companion `tool_use` blocks before the recall block. Match those in-message
 * `before` companions by fingerprint so anchor validation and marker expansion
 * reconstruct the original prefix and tool_use order.
 */
function trailingBeforeCompanionsInMessage(
  message: GatewayMessage,
  markerIndex: number,
  stored: StoredRecall,
): GatewayToolUseBlock[] {
  if (
    message.content
      .slice(0, markerIndex)
      .some((block) => block.type === "tool_use")
  ) {
    return [];
  }
  const beforeFingerprints = companionFingerprintsFor(stored)?.filter(
    (item) => item.side === "before",
  );
  if (!beforeFingerprints || beforeFingerprints.length === 0) return [];
  const trailingToolUses = message.content
    .slice(markerIndex + 1)
    .filter((block): block is GatewayToolUseBlock => block.type === "tool_use");
  if (trailingToolUses.length < beforeFingerprints.length) return [];
  const candidate = trailingToolUses.slice(0, beforeFingerprints.length);
  for (let i = 0; i < beforeFingerprints.length; i++) {
    if (
      companionFingerprint(stored.anchorId, {
        ...candidate[i],
        side: "before",
      }) !== beforeFingerprints[i].hash
    ) {
      return [];
    }
  }
  return candidate;
}

function recallMessagePrefixForStored(
  message: GatewayMessage,
  visibleBlocks: number,
  stored: StoredRecall,
): GatewayContentBlock[] {
  const prefix = recallMessagePrefix(message, visibleBlocks);
  const trailingBefore = trailingBeforeCompanionsInMessage(
    message,
    visibleBlocks,
    stored,
  );
  return trailingBefore.length > 0 ? [...prefix, ...trailingBefore] : prefix;
}

/**
 * Provenance-aware mutations assume `provenanceContent` is an independent
 * array: splices/truncations applied to both arrays must each land exactly
 * once. A caller may hand over a message whose `provenanceContent` is the
 * SAME array reference as `content` (aliased at construction); detach it on
 * first mutation so one logical edit can never splice the shared array twice
 * — or truncate the provenance array before its length is read.
 */
function detachAliasedProvenance(message: GatewayMessage): void {
  if (
    message.provenanceContent === message.content &&
    message.provenancePositions
  ) {
    message.provenanceContent = [...message.content];
  }
}

/**
 * Copy a text block with new text, keeping the parsed caller object
 * untouched. The raw envelope (cache_control metadata) follows the visible
 * text — a stale `raw.text` would leak the pre-edit text back upstream
 * (translate/openai.ts emits `{ ...block.raw }` for native Chat messages)
 * and trip the `block.raw.text === block.text` invariant in pipeline.ts.
 */
function withReplacedText(
  block: Extract<GatewayContentBlock, { type: "text" }>,
  text: string,
): Extract<GatewayContentBlock, { type: "text" }> {
  return block.raw
    ? {
        ...block,
        text,
        raw:
          typeof block.raw.text === "string"
            ? { ...block.raw, text }
            : block.raw,
      }
    : { ...block, text };
}

/**
 * Strip a recall marker from the visible text block at `visibleIndex`,
 * replacing it with `continuation` in BOTH the visible content and the
 * provenance array. A Responses opaque message envelope keeps its
 * `id`/`role` and gets only its matching text rewritten. The Responses
 * parser also accepts items with an omitted `type`, a string `content`,
 * and `type: "text"` parts, so every accepted shape is covered here.
 */
function replaceMarkerWithContinuation(
  message: GatewayMessage,
  visibleIndex: number,
  continuation: string,
): void {
  detachAliasedProvenance(message);
  const block = message.content[visibleIndex];
  if (block.type !== "text") throw new Error("recall marker is not text");
  message.content[visibleIndex] = withReplacedText(block, continuation);
  const provenanceIndex = message.provenancePositions?.[visibleIndex];
  if (!message.provenanceContent || provenanceIndex === undefined) return;
  const provBlock = message.provenanceContent[provenanceIndex];
  if (provBlock.type === "text") {
    message.provenanceContent[provenanceIndex] = withReplacedText(
      provBlock,
      continuation,
    );
    return;
  }
  if (
    provBlock.type !== "opaque" ||
    provBlock.responsesItem !== true ||
    (provBlock.raw.type !== "message" && provBlock.raw.type !== undefined)
  ) {
    return;
  }
  if (typeof provBlock.raw.content === "string") {
    // String-content items replay verbatim; the continuation must be
    // inserted literally, never through `String.replace` substitution
    // tokens ($$, $&, $`, $').
    message.provenanceContent[provenanceIndex] = {
      ...provBlock,
      raw: {
        ...provBlock.raw,
        content: provBlock.raw.content.replace(block.text, () => continuation),
      },
    };
    return;
  }
  if (!Array.isArray(provBlock.raw.content)) {
    return;
  }
  // Rewrite only the raw part the parser projected the visible block from;
  // the opaque Responses envelope (id, role, other parts) survives. Visible
  // indices cannot address raw parts because the parser drops empty text
  // parts, and text matching rewrites identical earlier quotes instead.
  const contentIndex = block.responsesContentIndex;
  if (
    contentIndex === undefined ||
    contentIndex < 0 ||
    contentIndex >= provBlock.raw.content.length
  ) {
    return;
  }
  const part = provBlock.raw.content[contentIndex];
  if (
    !isRecord(part) ||
    (part.type !== "output_text" && part.type !== "text") ||
    typeof part.text !== "string" ||
    !part.text.includes(block.text)
  ) {
    return;
  }
  const content = provBlock.raw.content.slice();
  content[contentIndex] = {
    ...part,
    text: part.text.replace(block.text, () => continuation),
  };
  message.provenanceContent[provenanceIndex] = {
    ...provBlock,
    raw: { ...provBlock.raw, content },
  };
}

/**
 * The Responses parser projects every visible part of one raw message item
 * with provenance position 0: many visible blocks share one raw item. For
 * those, `provenancePositions` maps visible indices to per-block opaque
 * parts of the shared raw envelope instead (the parser stamps each part's
 * index into `raw.content` as `responsesContentIndex`). The envelope itself
 * may sit anywhere in the provenance array (pending reasoning/companion
 * items precede it) and the item `type` may be omitted.
 */
function sharedResponsesEnvelope(
  message: GatewayMessage,
  visibleIndex: number,
): { provenanceIndex: number; raw: Record<string, unknown> } | undefined {
  const prov = message.provenanceContent;
  const positions = message.provenancePositions;
  if (!prov || !positions) return undefined;
  // Only the envelope actually mapped to THIS visible index is shared: a
  // companion block's provenance must never be treated as the shared item.
  // The shared envelope is the unique opaque Responses message envelope in
  // the mapped provenance range — companion parts may occupy other slots.
  const index = positions[visibleIndex];
  if (index === undefined) return undefined;
  const block = prov[index];
  if (
    block?.type !== "opaque" ||
    block.responsesItem !== true ||
    !Array.isArray(block.raw.content) ||
    (block.raw.type !== "message" && block.raw.type !== undefined)
  ) {
    return undefined;
  }
  // Keep the shared path for hidden parts or other native metadata.
  const part = block.raw.content[0];
  if (
    block.raw.content.length === 1 &&
    message.content[visibleIndex]?.responsesContentIndex === 0 &&
    !positions.some(
      (position, sibling) => sibling !== visibleIndex && position === index,
    ) &&
    Object.keys(block.raw).every((key) =>
      ["type", "role", "id", "status", "content"].includes(key),
    ) &&
    isRecord(part) &&
    Object.keys(part).every(
      (key) =>
        key === "type" ||
        key === "text" ||
        (key === "annotations" &&
          Array.isArray(part.annotations) &&
          part.annotations.length === 0),
    )
  ) {
    return undefined;
  }
  return { provenanceIndex: index, raw: block.raw };
}

/**
 * Copy a shared-item provenance envelope with the part at `contentIndex`
 * replaced; the parsed client object is never mutated.
 */
function withReplacedSharedPart(
  message: GatewayMessage,
  mapping: { provenanceIndex: number; raw: Record<string, unknown> },
  contentIndex: number,
  part: unknown,
): void {
  const provenance = message.provenanceContent;
  if (!provenance) return;
  const content = (mapping.raw.content as unknown[]).slice();
  content[contentIndex] = part;
  const envelope = provenance[mapping.provenanceIndex];
  if (envelope?.type !== "opaque") return;
  provenance[mapping.provenanceIndex] = {
    ...envelope,
    raw: { ...mapping.raw, content },
  };
}

/**
 * Shared-item split result when replacing a visible block inside a multi-part
 * Responses message envelope with a non-text block (e.g. a restored `tool_use`).
 * Prefix retains the original `id`/`status` and preceding raw parts (plus the
 * cleared target part when `prefixPartCount > 0` or annotations survive);
 * suffix carries `inlineContinuation` and trailing raw parts without reusing `id`.
 */
type SharedResponsesSplitResult = {
  suffixProvenance?: GatewayContentBlock;
  inlineContinuationInSuffix: boolean;
  rebasedTrailingIndices: Array<number | undefined>;
};

function replaceVisibleContentBlockInSharedItem(
  message: GatewayMessage,
  visibleIndex: number,
  block: GatewayContentBlock,
  inlineContinuation = "",
  keepFollowingThinking = false,
): SharedResponsesSplitResult | undefined {
  const shared = sharedResponsesEnvelope(message, visibleIndex);
  const targetBlock = message.content[visibleIndex];
  if (
    !shared ||
    !message.provenanceContent ||
    !message.provenancePositions ||
    targetBlock?.responsesContentIndex === undefined
  ) {
    replaceVisibleContentBlock(
      message,
      visibleIndex,
      block,
      keepFollowingThinking,
    );
    return undefined;
  }
  detachAliasedProvenance(message);
  const original = message.provenanceContent[shared.provenanceIndex];
  if (original?.type !== "opaque") {
    replaceVisibleContentBlock(
      message,
      visibleIndex,
      block,
      keepFollowingThinking,
    );
    return undefined;
  }
  const rawIndex = targetBlock.responsesContentIndex;
  const rawContent = shared.raw.content as unknown[];
  const trailingRaw = rawContent.slice(rawIndex + 1);
  const inlineOffset = inlineContinuation ? 1 : 0;
  let suffixProvenance: GatewayContentBlock | undefined;
  if (inlineContinuation || trailingRaw.length > 0) {
    const suffixRaw: Record<string, unknown> = { ...shared.raw };
    delete suffixRaw.id;
    suffixRaw.content = [
      ...(inlineContinuation
        ? [{ type: "output_text", text: inlineContinuation }]
        : []),
      ...trailingRaw,
    ];
    // Strip `responsesSourceIndex` from the detached suffix fragment: the
    // prefix fragment keeps the original source item ordinal, and carrying the
    // same ordinal onto a post-result message breaks range monotonicity.
    const { responsesSourceIndex: _droppedIndex, ...suffixEnvelope } = original;
    suffixProvenance = { ...suffixEnvelope, raw: suffixRaw };
  }
  const prefixRaw: Record<string, unknown> = { ...shared.raw };
  prefixRaw.content = rawContent
    .slice(0, rawIndex + 1)
    .map((part, partIndex) =>
      partIndex === rawIndex &&
      isRecord(part) &&
      (part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
        ? { ...part, text: "" }
        : part,
    );
  message.provenanceContent.splice(
    shared.provenanceIndex,
    1,
    { ...original, raw: prefixRaw },
    block,
  );
  message.content[visibleIndex] = block;
  const positions = message.provenancePositions;
  positions[visibleIndex] = shared.provenanceIndex + 1;
  const rebasedTrailingIndices: Array<number | undefined> = [];
  for (let k = visibleIndex + 1; k < positions.length; k++) {
    const trailingBlock = message.content[k];
    if (
      positions[k] === shared.provenanceIndex &&
      trailingBlock?.responsesContentIndex !== undefined &&
      trailingBlock.responsesContentIndex > rawIndex
    ) {
      rebasedTrailingIndices.push(
        trailingBlock.responsesContentIndex - (rawIndex + 1) + inlineOffset,
      );
    } else {
      rebasedTrailingIndices.push(trailingBlock?.responsesContentIndex);
    }
    positions[k] += 1;
  }
  return {
    suffixProvenance,
    inlineContinuationInSuffix: Boolean(inlineContinuation && suffixProvenance),
    rebasedTrailingIndices,
  };
}

function replaceVisibleContentBlock(
  message: GatewayMessage,
  visibleIndex: number,
  block: GatewayContentBlock,
  /** Keep thinking between this block and the next visible one. Without the
   *  recall pair that thinking is invalid, so marker removal drops it. */
  keepFollowingThinking = false,
): void {
  const shared = sharedResponsesEnvelope(message, visibleIndex);
  const targetBlock = message.content[visibleIndex];
  if (
    shared &&
    block.type === "text" &&
    targetBlock?.responsesContentIndex !== undefined
  ) {
    detachAliasedProvenance(message);
    const rawContent = shared.raw.content as unknown[];
    const part = rawContent[targetBlock.responsesContentIndex];
    message.content[visibleIndex] = {
      ...block,
      responsesContentIndex: targetBlock.responsesContentIndex,
    };
    if (
      isRecord(part) &&
      (part.type === "output_text" || part.type === "text")
    ) {
      withReplacedSharedPart(
        message,
        shared,
        targetBlock.responsesContentIndex,
        { ...part, text: block.text },
      );
    }
    return;
  }
  detachAliasedProvenance(message);
  message.content[visibleIndex] = block;
  if (!message.provenanceContent || !message.provenancePositions) return;
  const provenanceIndex = message.provenancePositions[visibleIndex];
  if (provenanceIndex === undefined) return;
  const nextIndex =
    message.provenancePositions[visibleIndex + 1] ??
    message.provenanceContent.length;
  const replacement = [
    block,
    ...(keepFollowingThinking
      ? message.provenanceContent
          .slice(provenanceIndex + 1, nextIndex)
          .filter(isAnthropicThinkingEnvelope)
      : []),
  ];
  message.provenanceContent.splice(
    provenanceIndex,
    nextIndex - provenanceIndex,
    ...replacement,
  );
  const delta = replacement.length - (nextIndex - provenanceIndex);
  for (let i = visibleIndex + 1; i < message.provenancePositions.length; i++) {
    message.provenancePositions[i] += delta;
  }
}

function truncateVisibleContent(
  message: GatewayMessage,
  visibleLength: number,
): void {
  // Detach first: with an aliased array, shortening `content` would also
  // shrink `provenanceContent` before the provenance length is computed.
  detachAliasedProvenance(message);
  if (!message.provenanceContent || !message.provenancePositions) {
    message.content.length = visibleLength;
    return;
  }
  // Never truncate below a provenance slot still referenced by a retained
  // visible block (e.g. when trailing blocks shared an earlier Responses
  // envelope whose position sits before an inserted `tool_use` slot).
  let minRetainedLength = 0;
  for (
    let i = 0;
    i < visibleLength && i < message.provenancePositions.length;
    i++
  ) {
    const pos = message.provenancePositions[i];
    if (pos !== undefined && pos + 1 > minRetainedLength) {
      minRetainedLength = pos + 1;
    }
  }
  const provenanceLength =
    visibleLength < message.provenancePositions.length
      ? Math.max(minRetainedLength, message.provenancePositions[visibleLength])
      : message.provenanceContent.length;
  message.content.length = visibleLength;
  message.provenanceContent.length = provenanceLength;
  message.provenancePositions.length = visibleLength;
}

function removeVisibleContentBlock(
  message: GatewayMessage,
  visibleIndex: number,
): GatewayContentBlock {
  const shared = sharedResponsesEnvelope(message, visibleIndex);
  if (shared && message.provenancePositions) {
    detachAliasedProvenance(message);
    const [block] = message.content.splice(visibleIndex, 1);
    if (!block) throw new Error("visible content block not found");
    message.provenancePositions.splice(visibleIndex, 1);
    // Sibling parts still reference the shared raw item; clear only the
    // removed block's raw part (copy-on-write) instead of dropping the
    // envelope — its id/status/sibling parts must survive replay.
    const contentIndex = block.responsesContentIndex;
    if (contentIndex !== undefined) {
      const rawContent = shared.raw.content as unknown[];
      const part = rawContent[contentIndex];
      if (
        isRecord(part) &&
        (part.type === "output_text" || part.type === "text") &&
        typeof part.text === "string"
      ) {
        withReplacedSharedPart(message, shared, contentIndex, {
          ...part,
          text: "",
        });
      }
    }
    return block;
  }
  detachAliasedProvenance(message);
  const provenanceIndex = message.provenancePositions?.[visibleIndex];
  if (
    message.provenanceContent &&
    message.provenancePositions &&
    (provenanceIndex === undefined ||
      provenanceIndex < 0 ||
      provenanceIndex >= message.provenanceContent.length)
  ) {
    throw new Error("invalid visible content provenance");
  }
  const [block] = message.content.splice(visibleIndex, 1);
  if (!block) throw new Error("visible content block not found");
  if (!message.provenanceContent || !message.provenancePositions) return block;
  if (provenanceIndex === undefined) {
    throw new Error("invalid visible content provenance");
  }
  message.provenanceContent.splice(provenanceIndex, 1);
  message.provenancePositions.splice(visibleIndex, 1);
  for (let i = visibleIndex; i < message.provenancePositions.length; i++) {
    message.provenancePositions[i] -= 1;
  }
  return block;
}

function insertVisibleContentBlocks(
  message: GatewayMessage,
  visibleIndex: number,
  blocks: GatewayContentBlock[],
): void {
  if (blocks.length === 0) return;
  detachAliasedProvenance(message);
  message.content.splice(visibleIndex, 0, ...blocks);
  if (!message.provenanceContent || !message.provenancePositions) return;
  const provenanceIndex =
    message.provenancePositions[visibleIndex] ??
    message.provenanceContent.length;
  message.provenanceContent.splice(provenanceIndex, 0, ...blocks);
  for (let i = visibleIndex; i < message.provenancePositions.length; i++) {
    message.provenancePositions[i] += blocks.length;
  }
  message.provenancePositions.splice(
    visibleIndex,
    0,
    ...blocks.map((_block, index) => provenanceIndex + index),
  );
}

type CompanionBundle = {
  content: GatewayContentBlock[];
  provenanceContent?: GatewayContentBlock[];
  provenancePositions?: number[];
};

function insertCompanionBundle(
  message: GatewayMessage,
  visibleIndex: number,
  bundle: CompanionBundle,
): void {
  if (!bundle.provenanceContent || !bundle.provenancePositions) {
    insertVisibleContentBlocks(message, visibleIndex, bundle.content);
    return;
  }
  if (!message.provenanceContent || !message.provenancePositions) {
    message.provenanceContent = [...message.content];
    message.provenancePositions = message.content.map((_block, index) => index);
  }
  detachAliasedProvenance(message);
  message.content.splice(visibleIndex, 0, ...bundle.content);
  const provenanceIndex =
    message.provenancePositions[visibleIndex] ??
    message.provenanceContent.length;
  message.provenanceContent.splice(
    provenanceIndex,
    0,
    ...bundle.provenanceContent,
  );
  for (let i = visibleIndex; i < message.provenancePositions.length; i++) {
    message.provenancePositions[i] += bundle.provenanceContent.length;
  }
  message.provenancePositions.splice(
    visibleIndex,
    0,
    ...bundle.provenancePositions.map((position) => provenanceIndex + position),
  );
}

/** Check if a text string is a recall marker (search or detail). */
export function isRecallMarker(text: string): boolean {
  const detailProgress = ID_MARKER_REGEX.exec(text);
  const isDetailProgress =
    detailProgress !== null &&
    detailProgress[0].length <= MAX_RECALL_MARKER_CHARS &&
    (isValidRecallId(detailProgress[1]) ||
      isRecallDetailRef(detailProgress[1]) ||
      TRUNCATED_DETAIL_ID_RE.test(detailProgress[1]));
  return (
    parseRecallMarker(text) !== null ||
    isDetailProgress ||
    parseRecallAnchorFromText(text) !== null ||
    isValidBatchMarker(text)
  );
}

function storedRecallForText(
  text: string,
  store: RecallStore,
): {
  key: string;
  stored: StoredRecall;
  canonical: boolean;
  continuation: string;
} | null {
  const anchorId = parseRecallAnchorFromText(text);
  if (anchorId) {
    const key = `anchor:${anchorId}`;
    const stored = store.get(key);
    if (stored) {
      return {
        key,
        stored,
        canonical: true,
        continuation: recallAnchorContinuation(text, anchorId),
      };
    }
    return null;
  }
  const parsed = parseRecallMarker(text);
  if (parsed) {
    const key = recallStoreKey(parsed.query, parsed.scope, parsed.id);
    const stored = store.get(key);
    return stored
      ? {
          key,
          stored,
          canonical: false,
          continuation: recallMarkerContinuation(text),
        }
      : null;
  }
  return null;
}

function suppressedRecallContinuation(
  text: string,
  store: RecallStore,
): string | undefined {
  const match = storedRecallForText(text, store);
  if (match) return match.continuation;
  if (!isRecallMarker(text)) return undefined;
  const anchorId = parseRecallAnchorFromText(text);
  return anchorId
    ? recallAnchorContinuation(text, anchorId)
    : recallMarkerContinuation(text);
}

function suppressRecallProvenance(
  message: GatewayMessage,
  store: RecallStore,
): boolean {
  let changed = false;
  const provenance = message.provenanceContent ?? [];
  for (let i = 0; i < provenance.length; i++) {
    const block = provenance[i];
    if (block.type === "text") {
      const continuation = suppressedRecallContinuation(block.text, store);
      if (continuation !== undefined) {
        // Replace rather than mutate in place: the parsed caller object must
        // never be mutated, and `raw.text` must follow the visible text.
        provenance[i] = withReplacedText(block, continuation);
        changed = true;
      }
      continue;
    }
    if (
      block.type !== "opaque" ||
      block.responsesItem !== true ||
      block.raw.type !== "message" ||
      !Array.isArray(block.raw.content)
    ) {
      continue;
    }

    let itemChanged = false;
    const content = block.raw.content.map((part: unknown) => {
      if (
        !isRecord(part) ||
        part.type !== "output_text" ||
        typeof part.text !== "string"
      ) {
        return part;
      }
      const continuation = suppressedRecallContinuation(part.text, store);
      if (continuation === undefined) return part;
      itemChanged = true;
      return { ...part, text: continuation };
    });
    if (itemChanged) {
      // Retain each native item and its index: provenancePositions addresses
      // these blocks, and the envelope may carry protocol-required metadata.
      // Replace the block rather than mutating `raw` in place: the parsed
      // caller object must never be mutated.
      provenance[i] = { ...block, raw: { ...block.raw, content } };
      changed = true;
    }
  }
  return changed;
}

export function recallMarkerContinuation(text: string): string {
  const idMatch = ID_MARKER_REGEX.exec(text);
  const markerMatch = MARKER_REGEX.exec(text);
  const batchMatch = isValidBatchMarker(text)
    ? BATCH_MARKER_REGEX.exec(text)
    : null;
  const length =
    idMatch?.[0].length ?? markerMatch?.[0].length ?? batchMatch?.[0].length;
  if (length === undefined) return "";
  return text.slice(length).replace(/^\n/, "");
}

export function recallAnchorContinuation(
  text: string,
  anchorId: string,
): string {
  const anchor = buildRecallAnchor(anchorId);
  const index = text.indexOf(anchor);
  if (index < 0) return "";
  return text.slice(index + anchor.length).replace(/^\n/, "");
}

/**
 * Parse a recall marker text block, returning query and scope if valid.
 * Returns null if the text doesn't match the marker format.
 */
export function parseRecallMarker(
  text: string,
): { query: string; scope: RecallScope; id?: string } | null {
  // Try id-based marker first
  const idMatch = ID_MARKER_REGEX.exec(text);
  if (idMatch) {
    if (idMatch[0].length > MAX_RECALL_MARKER_CHARS) return null;
    if (!isValidRecallId(idMatch[1]) && !isRecallDetailRef(idMatch[1]))
      return null;
    return { query: "", scope: "all", id: idMatch[1] };
  }
  const match = MARKER_REGEX.exec(text);
  if (!match) return null;
  if (match[0].length > MAX_RECALL_MARKER_CHARS) return null;
  if (!isValidRecallQuery(match[2])) return null;
  return {
    query: match[2],
    scope: labelToScope(match[1]),
  };
}

/**
 * Serialize anchored recall results for cross-restart persistence.
 *
 * The store is in-memory per session; without persistence a gateway restart
 * loses it, so historical recall markers can no longer be expanded into their
 * tool_use + tool_result pair and instead leak upstream as raw marker TEXT —
 * rewriting that (deep) assistant message and busting the prompt cache
 * (ses_14b9bf3d… incident). Durable anchors preserve replay structure while
 * replacing the original query with a fixed placeholder and dropping selectors,
 * pagination details, and provider-chosen call IDs. Pre-anchor query-keyed
 * records are omitted because replaying them requires that query.
 */
export function serializeRecallStore(store: RecallStore): string {
  const entries: Array<[string, StoredRecall]> = [];
  for (const [key, value] of store) {
    if (
      !key.startsWith("anchor:") ||
      !isStoredRecall(value) ||
      !isValidRecallStoreEntry(key, value)
    ) {
      continue;
    }
    const companionToolUseCounts = companionCountsFor(value);
    const companionToolUseFingerprints = companionFingerprintsFor(value);
    entries.push([
      key,
      {
        toolUseId: persistedRecallToolUseId(key.slice("anchor:".length)),
        anchorId: value.anchorId,
        input: {
          query: PERSISTED_RECALL_QUERY,
          ...(value.input.scope ? { scope: value.input.scope } : {}),
        },
        position: value.position,
        result: value.result,
        anchorContextId: value.anchorContextId,
        ...(companionToolUseCounts ? { companionToolUseCounts } : {}),
        ...(companionToolUseFingerprints
          ? { companionToolUseFingerprints }
          : {}),
      },
    ]);
  }
  return JSON.stringify(entries);
}

/** Add one record without evicting a still-live replay anchor. */
export function addRecallStoreEntry(
  store: RecallStore,
  key: string,
  value: StoredRecall,
): void {
  if (!isValidRecallQuery(value.input.query)) {
    throw new Error("invalid recall store entry");
  }
  if (
    (key.startsWith("anchor:") ||
      key.startsWith("id:") ||
      /^(all|session|project|knowledge):/.test(key)) &&
    !isValidRecallStoreEntry(key, value)
  ) {
    throw new Error("invalid recall store entry");
  }
  let minimumBytes = 0;
  const countStrings = (input: unknown): void => {
    if (minimumBytes > MAX_RECALL_STORE_BYTES) return;
    if (typeof input === "string") {
      minimumBytes += Buffer.byteLength(input);
    } else if (Array.isArray(input)) {
      for (const item of input) countStrings(item);
    } else if (input && typeof input === "object") {
      for (const [name, child] of Object.entries(input)) {
        minimumBytes += Buffer.byteLength(name);
        countStrings(child);
      }
    }
  };
  countStrings(key);
  countStrings(value);
  if (minimumBytes > MAX_RECALL_STORE_BYTES) {
    throw new Error("recall store capacity exceeded");
  }
  const candidate = new Map(store);
  candidate.set(key, value);
  if (
    candidate.size > MAX_RECALL_STORE_ENTRIES ||
    Buffer.byteLength(serializeRecallStore(candidate)) > MAX_RECALL_STORE_BYTES
  ) {
    throw new Error("recall store capacity exceeded");
  }
  store.set(key, value);
}

/** Restore a recall store from its JSON form. Tolerant of corrupt/old blobs. */
export function deserializeRecallStore(json: string): RecallStore {
  const store: RecallStore = new Map();
  if (Buffer.byteLength(json) > MAX_RECALL_STORE_BYTES) return store;
  try {
    const entries = JSON.parse(json);
    if (!Array.isArray(entries)) return store;
    for (const entry of entries) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        entry[0].startsWith("anchor:") &&
        entry[1] &&
        typeof entry[1] === "object" &&
        isStoredRecall(entry[1]) &&
        isValidRecallStoreEntry(entry[0], entry[1])
      ) {
        try {
          const companionToolUseCounts = companionCountsFor(entry[1]);
          const companionToolUseFingerprints = companionFingerprintsFor(
            entry[1],
          );
          addRecallStoreEntry(store, entry[0], {
            toolUseId: persistedRecallToolUseId(
              entry[0].slice("anchor:".length),
            ),
            anchorId: entry[1].anchorId,
            anchorContextId: entry[1].anchorContextId,
            input: {
              query: PERSISTED_RECALL_QUERY,
              ...(entry[1].input.scope ? { scope: entry[1].input.scope } : {}),
            },
            position: entry[1].position,
            result: entry[1].result,
            ...(companionToolUseCounts ? { companionToolUseCounts } : {}),
            ...(companionToolUseFingerprints
              ? { companionToolUseFingerprints }
              : {}),
          });
        } catch {
          break;
        }
      }
    }
  } catch {
    // Corrupt blob — start empty; orphaned markers are removed before forwarding.
  }
  return store;
}

function persistedRecallToolUseId(anchorId: string): string {
  // Provider-generated call IDs are untrusted and may themselves contain the
  // private query. The anchor is local UUID provenance, so derive replay IDs
  // from it instead of carrying the provider value across restarts.
  return `lore-recall-${anchorId}`;
}

/** Canonical JSON keeps object key order from changing companion identity. */
function companionFingerprint(
  anchorId: string | undefined,
  item: { id: string; name: string; input: unknown; side: "before" | "after" },
): string {
  const input = JSON.stringify(item.input, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : value,
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        "lore-recall-companion-v1",
        anchorId ?? "",
        item.side,
        item.id,
        item.name,
        input,
      ]),
    )
    .digest("hex");
}

function companionFingerprintsFor(
  item: StoredRecall,
): StoredRecall["companionToolUseFingerprints"] {
  return item.companionToolUses
    ? item.companionToolUses.map((companion) => ({
        hash: companionFingerprint(item.anchorId, companion),
        side: companion.side,
      }))
    : item.companionToolUseFingerprints?.map(({ hash, side }) => ({
        hash,
        side,
      }));
}

function companionCountsFor(
  item: StoredRecall,
): { before: number; after: number } | undefined {
  if (item.companionToolUseCounts !== undefined) {
    const { before, after } = item.companionToolUseCounts;
    return { before, after };
  }
  const companions =
    item.companionToolUses ?? item.companionToolUseFingerprints;
  if (!companions || companions.length === 0) return undefined;
  let before = 0;
  let after = 0;
  for (const companion of companions) {
    if (companion.side === "before") before++;
    else after++;
  }
  return { before, after };
}

function isValidCompanionToolUseCounts(
  value: unknown,
): value is { before: number; after: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const counts = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(counts.before) &&
    Number.isSafeInteger(counts.after) &&
    (counts.before as number) >= 0 &&
    (counts.after as number) >= 0 &&
    (counts.before as number) + (counts.after as number) <=
      MAX_RECALL_COMPANION_TOOL_USES
  );
}

function isValidRecallStoreEntry(key: string, item: StoredRecall): boolean {
  if (
    !item.toolUseId ||
    !Number.isSafeInteger(item.position) ||
    item.position < 0 ||
    (item.input.scope !== undefined &&
      item.input.scope !== "all" &&
      item.input.scope !== "session" &&
      item.input.scope !== "project" &&
      item.input.scope !== "knowledge")
  ) {
    return false;
  }
  if (!key.startsWith("anchor:")) {
    return (
      key ===
        recallStoreKey(
          item.input.query,
          item.input.scope ?? "all",
          item.input.id,
        ) &&
      (item.anchorContextId === undefined ||
        /^[0-9a-f]{64}$/.test(item.anchorContextId))
    );
  }
  if (!item.anchorContextId || !/^[0-9a-f]{64}$/.test(item.anchorContextId)) {
    return false;
  }
  const anchorId = key.slice("anchor:".length);
  return (
    item.anchorId === anchorId &&
    parseRecallAnchor(buildRecallAnchor(anchorId)) === anchorId
  );
}

function isStoredRecall(value: unknown): value is StoredRecall {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const input = item.input as Record<string, unknown> | undefined;
  if (
    typeof item.toolUseId !== "string" ||
    typeof item.result !== "string" ||
    typeof item.position !== "number" ||
    !input ||
    !isValidRecallQuery(input.query) ||
    (input.scope !== undefined && typeof input.scope !== "string") ||
    ((item.input as Record<string, unknown>).id !== undefined &&
      !isValidRecallId((item.input as Record<string, unknown>).id) &&
      !isRecallDetailRef((item.input as Record<string, unknown>).id)) ||
    ((item.input as Record<string, unknown>).ids !== undefined &&
      (!Array.isArray((item.input as Record<string, unknown>).ids) ||
        !((item.input as Record<string, unknown>).ids as unknown[]).every(
          (id: unknown) => isValidRecallId(id) || isRecallDetailRef(id),
        ))) ||
    ((item.input as Record<string, unknown>).detailOffset !== undefined &&
      (!Number.isSafeInteger(
        (item.input as Record<string, unknown>).detailOffset,
      ) ||
        ((item.input as Record<string, unknown>).detailOffset as number) <
          0)) ||
    ((item.input as Record<string, unknown>).detailLimit !== undefined &&
      (!Number.isSafeInteger(
        (item.input as Record<string, unknown>).detailLimit,
      ) ||
        ((item.input as Record<string, unknown>).detailLimit as number) < 1))
  ) {
    return false;
  }
  const ids = input.ids;
  if (
    (typeof input.id === "string" &&
      !isValidRecallId(input.id) &&
      !isRecallDetailRef(input.id)) ||
    (ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > MAX_RECALL_BATCH_IDS ||
        !ids.every(
          (id): id is string => isValidRecallId(id) || isRecallDetailRef(id),
        ))) ||
    (input.id !== undefined && ids !== undefined) ||
    ((input.detailOffset !== undefined || input.detailLimit !== undefined) &&
      typeof input.id !== "string") ||
    (typeof input.detailLimit === "number" && input.detailLimit > 16_000)
  ) {
    return false;
  }
  if (
    (item.anchorId !== undefined && typeof item.anchorId !== "string") ||
    (item.anchorContextId !== undefined &&
      typeof item.anchorContextId !== "string") ||
    (item.companionToolUseIds !== undefined &&
      (!Array.isArray(item.companionToolUseIds) ||
        !item.companionToolUseIds.every((id) => typeof id === "string")))
  ) {
    return false;
  }
  if (item.companionToolUses !== undefined) {
    if (
      !Array.isArray(item.companionToolUses) ||
      item.companionToolUses.length > MAX_RECALL_COMPANION_TOOL_USES
    ) {
      return false;
    }
    for (const companion of item.companionToolUses) {
      if (!companion || typeof companion !== "object") return false;
      const record = companion as Record<string, unknown>;
      if (
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        !("input" in record) ||
        (record.side !== "before" && record.side !== "after")
      ) {
        return false;
      }
    }
  }
  if (item.companionToolUseFingerprints !== undefined) {
    if (
      !Array.isArray(item.companionToolUseFingerprints) ||
      item.companionToolUseFingerprints.length >
        MAX_RECALL_COMPANION_TOOL_USES ||
      !item.companionToolUseFingerprints.every((value: unknown) => {
        if (!value || typeof value !== "object") return false;
        const record = value as Record<string, unknown>;
        return (
          typeof record.hash === "string" &&
          /^[0-9a-f]{64}$/.test(record.hash) &&
          (record.side === "before" || record.side === "after")
        );
      })
    )
      return false;
  }
  if (
    item.companionToolUseCounts !== undefined &&
    !isValidCompanionToolUseCounts(item.companionToolUseCounts)
  ) {
    return false;
  }
  return true;
}

/** Derive a store key from query + scope, or from id for detail lookups. */
export function recallStoreKey(
  query: string,
  scope: string = "all",
  id?: string,
): string {
  if (id) return `id:${id}`;
  return `${scope}:${query}`;
}

// ---------------------------------------------------------------------------
// Marker expansion — restore tool_use + tool_result from markers on inbound
// ---------------------------------------------------------------------------

/**
 * Find recall marker text blocks in the conversation and expand them
 * back into tool_use + tool_result pairs for the upstream API.
 *
 * Scans ALL assistant messages (not just the last one) since markers
 * persist across turns until gradient evicts the message.
 *
 * Mutates the request in-place. Returns true if any expansion was performed.
 */
/**
 * Suppress (strip or empty-out) recall markers visible to the caller when
 * gateway recall is disabled (a caller-owned tool collides). Used by both
 * expandRecallMarkers and cleanupRecallStore.
 */
function suppressGatewayRecallMarkers(
  req: GatewayRequest,
  store: RecallStore,
): boolean {
  // A caller-owned colliding tool cannot receive Lore's synthetic replay,
  // but its internal anchor must not leak as ordinary provider-visible text.
  // Keep the stored result intact so a later request with the canonical
  // gateway-owned tool can still replay it.
  let suppressed = false;
  for (const message of req.messages) {
    if (message.role !== "assistant") continue;
    for (let index = 0; index < message.content.length; index++) {
      const block = message.content[index];
      if (block.type !== "text") continue;
      const continuation = suppressedRecallContinuation(block.text, store);
      if (continuation === undefined) continue;
      if (continuation)
        replaceMarkerWithContinuation(message, index, continuation);
      else removeVisibleContentBlock(message, index--);
      suppressed = true;
    }
    suppressed = suppressRecallProvenance(message, store) || suppressed;
  }
  return suppressed;
}

export function expandRecallMarkers(
  req: GatewayRequest,
  store: RecallStore,
  options: {
    gatewayRecallEnabled?: boolean;
    /** Receives the call IDs whose replay must equal the follow-up request. */
    exactRecallIds?: Set<string>;
  } = {},
): boolean {
  if (options.gatewayRecallEnabled === false) {
    return suppressGatewayRecallMarkers(req, store);
  }
  let expanded = false;
  const anchorValidity = new Map<
    string,
    Array<{ valid: boolean; exact: boolean; before: string[] }>
  >();
  const incomingMessages = structuredClone(req.messages);
  for (let i = 0; i < incomingMessages.length; i++) {
    const message = incomingMessages[i];
    if (message.role !== "assistant") continue;
    for (let j = 0; j < message.content.length; j++) {
      const block = message.content[j];
      if (block.type !== "text") continue;
      const candidate = storedRecallForText(block.text, store);
      if (!candidate) continue;
      const anchorMatch = matchRecallAnchor(
        candidate.stored.anchorContextId,
        incomingMessages,
        i,
        recallMessagePrefixForStored(message, j, candidate.stored),
      );
      const valid =
        anchorMatch !== undefined ||
        (!candidate.key.startsWith("anchor:") &&
          candidate.stored.anchorContextId === undefined);
      const occurrences = anchorValidity.get(candidate.key) ?? [];
      const previous = incomingMessages[i - 1];
      occurrences.push({
        valid,
        exact: anchorMatch === "current",
        before:
          valid &&
          candidate.key.startsWith("anchor:") &&
          candidate.stored.companionToolUses === undefined &&
          candidate.stored.companionToolUseFingerprints === undefined &&
          !message.content
            .slice(0, j)
            .some((block) => block.type === "tool_use") &&
          previous?.role === "assistant"
            ? previous.content.flatMap((block) =>
                block.type === "tool_use"
                  ? [
                      companionFingerprint(candidate.stored.anchorId, {
                        ...block,
                        side: "before",
                      }),
                    ]
                  : [],
              )
            : [],
      });
      anchorValidity.set(candidate.key, occurrences);
    }
  }

  // Iterate forward; when we splice messages the index is adjusted.
  for (let i = 0; i < req.messages.length; i++) {
    const msg = req.messages[i];
    if (msg.role !== "assistant") continue;

    // Find the first (should be only) recall marker in this message.
    // We process one marker per assistant message per pass; the outer
    // loop will revisit if there's more than one (rare).
    let markerIdx = -1;
    let match: ReturnType<typeof storedRecallForText> = null;
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (block.type !== "text") continue;
      match = storedRecallForText(block.text, store);
      if (match) {
        markerIdx = j;
        break;
      }
      if (isRecallMarker(block.text)) {
        markerIdx = j;
        break;
      }
    }

    if (markerIdx < 0) continue;
    if (!match) {
      const block = msg.content[markerIdx];
      if (block.type !== "text") throw new Error("recall marker is not text");
      const anchorId = parseRecallAnchorFromText(block.text);
      const continuation = anchorId
        ? recallAnchorContinuation(block.text, anchorId)
        : recallMarkerContinuation(block.text);
      if (continuation) {
        replaceMarkerWithContinuation(msg, markerIdx, continuation);
      } else {
        removeVisibleContentBlock(msg, markerIdx);
      }
      expanded = true;
      // Revisit `msg` in case a later part in the same message holds another marker.
      i -= 1;
      continue;
    }
    const { stored, key: matchedKey } = match;
    const validatedAnchor = anchorValidity.get(match.key)?.shift();
    if (!validatedAnchor?.valid) {
      const block = msg.content[markerIdx];
      if (block.type !== "text") throw new Error("recall marker is not text");
      const continuation = match.key.startsWith("anchor:")
        ? recallAnchorContinuation(
            block.text,
            parseRecallAnchorFromText(block.text) ?? "",
          )
        : recallMarkerContinuation(block.text);
      if (continuation) {
        replaceMarkerWithContinuation(msg, markerIdx, continuation);
      } else {
        removeVisibleContentBlock(msg, markerIdx);
      }
      expanded = true;
      // Revisit `msg` in case a later part in the same message holds another marker.
      i -= 1;
      continue;
    }

    // Responses emits output text and function calls as separate input items,
    // which parse into adjacent assistant messages. Rejoin only tool calls that
    // were companions of the original recall. Continuation tool calls are not
    // companions and must stay after the synthetic recall result turn.
    const companions = companionFingerprintsFor(stored);
    const counts = companionCountsFor(stored);
    const beforeCompanions = companions
      ? companions.filter((item) => item.side === "before")
      : (counts?.before ?? 0);
    const afterCompanions = companions
      ? companions.filter((item) => item.side === "after")
      : (counts?.after ?? 0);
    const matchesCompanions = (
      content: GatewayContentBlock[],
      expected: typeof beforeCompanions,
      side: "before" | "after",
    ): boolean => {
      const toolUses = content.filter(
        (block): block is GatewayToolUseBlock => block.type === "tool_use",
      );
      // Legacy counts do not prove identity. The validated canonical anchor
      // context above hashes the complete preceding transcript, including this
      // adjacent group's exact IDs, names and inputs. That independent proof
      // permits restoring a preceding legacy group only. Following groups are
      // outside the context hash and always require companion fingerprints.
      if (typeof expected === "number") {
        return (
          side === "before" &&
          matchedKey.startsWith("anchor:") &&
          stored.anchorContextId !== undefined &&
          toolUses.length === expected &&
          validatedAnchor.before.length === expected &&
          toolUses.every(
            (block, index) =>
              companionFingerprint(stored.anchorId, {
                ...block,
                side: "before",
              }) === validatedAnchor.before[index],
          )
        );
      }
      return (
        toolUses.length === expected.length &&
        toolUses.every((block, index) => {
          const item = expected[index];
          return (
            companionFingerprint(stored.anchorId, {
              ...block,
              side: item.side,
            }) === item.hash
          );
        })
      );
    };
    const takeCompanions = (message: GatewayMessage): CompanionBundle => {
      if (
        message.content.every((block) => block.type === "tool_use") &&
        message.provenanceContent &&
        message.provenancePositions
      ) {
        const provenanceContent = message.provenanceContent;
        const provenancePositions = message.provenancePositions;
        if (
          provenancePositions.length !== message.content.length ||
          provenancePositions.some(
            (position, index) =>
              !Number.isSafeInteger(position) ||
              position < 0 ||
              position >= provenanceContent.length ||
              (index > 0 && position <= provenancePositions[index - 1]),
          )
        ) {
          throw new Error("invalid companion provenance");
        }
        const bundle: CompanionBundle = {
          content: [...message.content],
          provenanceContent: [...provenanceContent],
          provenancePositions: [...provenancePositions],
        };
        message.content.length = 0;
        provenanceContent.length = 0;
        provenancePositions.length = 0;
        return bundle;
      }
      const moved: GatewayContentBlock[] = [];
      for (let index = message.content.length - 1; index >= 0; index--) {
        if (message.content[index].type === "tool_use") {
          moved.unshift(removeVisibleContentBlock(message, index));
        }
      }
      return { content: moved };
    };
    const beforeCompanionCount =
      typeof beforeCompanions === "number"
        ? beforeCompanions
        : (beforeCompanions?.length ?? 0);
    if (beforeCompanionCount > 0 && i > 0) {
      const previous = req.messages[i - 1];
      if (
        previous.role === "assistant" &&
        matchesCompanions(previous.content, beforeCompanions, "before")
      ) {
        const moved = takeCompanions(previous);
        insertCompanionBundle(msg, 0, moved);
        markerIdx += moved.content.length;
        if (
          previous.content.length === 0 &&
          (previous.provenanceContent?.length ?? 0) === 0
        ) {
          req.messages.splice(i - 1, 1);
          i -= 1;
        }
      }
    }
    const afterCompanionCount =
      typeof afterCompanions === "number"
        ? afterCompanions
        : (afterCompanions?.length ?? 0);
    if (afterCompanionCount > 0) {
      const next = req.messages[i + 1];
      if (
        next &&
        next.role === "assistant" &&
        matchesCompanions(next.content, afterCompanions, "after")
      ) {
        insertCompanionBundle(msg, msg.content.length, takeCompanions(next));
        if (
          next.content.length === 0 &&
          (next.provenanceContent?.length ?? 0) === 0
        ) {
          req.messages.splice(i + 1, 1);
        }
      }
    }

    const trailingBefore = trailingBeforeCompanionsInMessage(
      msg,
      markerIdx,
      stored,
    );
    if (trailingBefore.length > 0) {
      const moved: GatewayContentBlock[] = [];
      let remaining = trailingBefore.length;
      for (
        let index = markerIdx + 1;
        index < msg.content.length && remaining > 0;
        index++
      ) {
        if (msg.content[index].type === "tool_use") {
          moved.push(removeVisibleContentBlock(msg, index));
          index--;
          remaining--;
        }
      }
      insertVisibleContentBlocks(msg, markerIdx, moved);
      markerIdx += moved.length;
    }

    // Replace marker with tool_use. On a shared Responses item (several
    // visible parts mapped to one raw envelope), split the envelope at the
    // marker's recorded part index via `replaceVisibleContentBlockInSharedItem`:
    // prefix keeps the original id/status, the restored call sits in its own
    // slot, and the suffix fragment carries `match.continuation` + trailing raw
    // parts without reusing the original id or `responsesSourceIndex`.
    //
    // Persisted records no longer hold the query, so after a restart the
    // follow-up's thinking can't be matched and is left out.
    const exactReplay =
      validatedAnchor.exact && stored.input.query !== PERSISTED_RECALL_QUERY;
    if (validatedAnchor.exact) options.exactRecallIds?.add(stored.toolUseId);
    const replacedBlock: GatewayContentBlock = {
      type: "tool_use",
      id: stored.toolUseId,
      name: RECALL_TOOL_NAME,
      input: stored.input,
    };
    const sharedSplit = replaceVisibleContentBlockInSharedItem(
      msg,
      markerIdx,
      replacedBlock,
      match.continuation,
      exactReplay,
    );
    const suffixProvenance = sharedSplit?.suffixProvenance
      ? [sharedSplit.suffixProvenance]
      : [];
    if (sharedSplit) {
      // Rebase trailing visible blocks' raw-part indices onto the suffix
      // fragment before inserting any visible inline-continuation block.
      for (let k = 0; k < sharedSplit.rebasedTrailingIndices.length; k++) {
        const rebased = sharedSplit.rebasedTrailingIndices[k];
        const trailing = msg.content[markerIdx + 1 + k];
        if (trailing && rebased !== undefined) {
          msg.content[markerIdx + 1 + k] = {
            ...trailing,
            responsesContentIndex: rebased,
          };
        }
      }
    }
    if (match.continuation) {
      msg.content.splice(markerIdx + 1, 0, {
        type: "text",
        text: match.continuation,
        ...(sharedSplit?.inlineContinuationInSuffix
          ? { responsesContentIndex: 0 }
          : {}),
      });
      if (sharedSplit?.inlineContinuationInSuffix && msg.provenancePositions) {
        msg.provenancePositions.splice(
          markerIdx + 1,
          0,
          msg.provenancePositions[markerIdx],
        );
      }
    }

    // Check if there's non-tool content AFTER the marker in this message.
    // This happens when recall-only follow-up piped continuation content
    // (text blocks) into the same assistant message. Tool_use blocks after
    // the marker are from the same turn (mixed tools) and stay together.
    const afterMarker = msg.content.slice(markerIdx + 1);
    const markerProvenanceIndex = msg.provenancePositions?.[markerIdx];
    // Anthropic responses place the marker after every block they produced, so
    // a thinking block behind it can only come from the follow-up. It belongs
    // to the continuation, even when nothing but a tool call follows it.
    const thinkingAfterMarker =
      exactReplay &&
      markerProvenanceIndex !== undefined &&
      (msg.provenanceContent ?? [])
        .slice(markerProvenanceIndex + 1)
        .some(isAnthropicThinkingEnvelope);
    const hasContinuationAfter =
      thinkingAfterMarker || afterMarker.some((b) => b.type !== "tool_use");
    const continuationProvenance =
      thinkingAfterMarker && suffixProvenance.length === 0
        ? {
            provenanceContent: msg.provenanceContent?.slice(
              markerProvenanceIndex + 1,
            ),
            provenancePositions: msg.provenancePositions
              ?.slice(markerIdx + 1)
              .map((position) => position - markerProvenanceIndex - 1),
          }
        : suffixProvenance.length > 0 && markerProvenanceIndex !== undefined
          ? {
              provenanceContent: [
                ...suffixProvenance,
                ...(msg.provenanceContent?.slice(markerProvenanceIndex + 1) ??
                  []),
              ],
              provenancePositions: msg.provenancePositions
                ?.slice(markerIdx + 1)
                .map((position) => position - markerProvenanceIndex),
            }
          : undefined;

    // Truncate assistant message at the tool_use (remove continuation)
    if (hasContinuationAfter) {
      truncateVisibleContent(msg, markerIdx + 1);
      if (thinkingAfterMarker && msg.provenanceContent) {
        // Invisible blocks between the marker and the next visible block are
        // not covered by the visible length.
        msg.provenanceContent.length = Math.min(
          msg.provenanceContent.length,
          markerProvenanceIndex + 1,
        );
      }
    }
    // Build synthetic tool_result user message
    const toolResultMsg: GatewayMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: stored.toolUseId,
          toolName: RECALL_TOOL_NAME,
          content: [{ type: "text", text: stored.result }],
        },
      ],
    };

    if (
      hasContinuationAfter ||
      suffixProvenance.length > 0 ||
      req.messages[i + 1]?.role !== "user"
    ) {
      // A legacy following group stays independent. Its shared result turn may
      // also contain outputs for calls now preceding Lore's synthetic result.
      // Move those real outputs with their exact native envelopes; resolving
      // only their semantic parts later would strand or discard provenance.
      let resultSourceIndex = i + 1;
      while (req.messages[resultSourceIndex]?.role === "assistant")
        resultSourceIndex++;
      const resultSource = req.messages[resultSourceIndex];
      if (resultSource?.role === "user") {
        let resultIndex = 0;
        for (const call of msg.content) {
          if (call.type !== "tool_use") continue;
          if (call.id === stored.toolUseId) {
            resultIndex++;
            continue;
          }
          const sourceIndex = resultSource.content.findIndex(
            (block) =>
              block.type === "tool_result" && block.toolUseId === call.id,
          );
          if (sourceIndex < 0) continue;
          const provenanceIndex =
            resultSource.provenancePositions?.[sourceIndex];
          const provenance =
            provenanceIndex === undefined
              ? undefined
              : resultSource.provenanceContent?.[provenanceIndex];
          const block = removeVisibleContentBlock(resultSource, sourceIndex);
          insertCompanionBundle(toolResultMsg, resultIndex++, {
            content: [block],
            ...(provenance
              ? { provenanceContent: [provenance], provenancePositions: [0] }
              : {}),
          });
        }
        if (
          resultSource.content.length === 0 &&
          (resultSource.provenanceContent?.length ?? 0) === 0
        ) {
          req.messages.splice(resultSourceIndex, 1);
        }
      }
    }

    if (hasContinuationAfter) {
      // Split: insert tool_result user message + continuation assistant
      // message after the current assistant message. The continuation keeps
      // the suffix fragment captured before the split, rebased onto its own
      // visible indices.
      const continuationMsg: GatewayMessage = {
        role: "assistant",
        content: afterMarker,
      };
      if (continuationProvenance) {
        Object.assign(continuationMsg, continuationProvenance);
      }
      req.messages.splice(i + 1, 0, toolResultMsg, continuationMsg);
      // Advance to `toolResultMsg` (`i + 1`) so the next `i++` inspects
      // `continuationMsg` (`i + 2`) in case it carries another recall marker.
      i += 1;
    } else if (suffixProvenance.length > 0) {
      // The suffix fragment still carries raw parts (the marker continuation
      // and/or empty cited parts), so it must replay as its own message
      // directly after the synthetic result and before whatever the client
      // sent next — never merged into, or placed after, the following turn.
      const continuationMsg: GatewayMessage = {
        role: "assistant",
        content: [],
        provenanceContent: suffixProvenance,
        provenancePositions: [],
      };
      req.messages.splice(i + 1, 0, toolResultMsg, continuationMsg);
      i += 2;
    } else {
      // No split needed — insert tool_result into the following user message.
      // Prepend (unshift) so the recall result appears before existing
      // tool_results — matching the tool_use order in the assistant message.
      const nextMsg = req.messages[i + 1];
      if (nextMsg?.role === "user") {
        const resultIndex = msg.content
          .slice(0, markerIdx)
          .filter((block) => block.type === "tool_use").length;
        insertVisibleContentBlocks(nextMsg, resultIndex, toolResultMsg.content);
      } else {
        // No following user message — insert a synthetic one
        req.messages.splice(i + 1, 0, toolResultMsg);
      }
      // Revisit `msg` in case a trailing `tool_use` turn also holds a marker;
      // if none remains, `msg` is skipped and the loop advances cleanly.
      i -= 1;
    }

    expanded = true;
  }

  return expanded;
}

/**
 * Clean up orphaned recall store entries whose markers no longer
 * appear in the conversation (e.g. gradient evicted the turn).
 */
export function cleanupRecallStore(
  req: GatewayRequest,
  store: RecallStore,
  options: { gatewayRecallEnabled?: boolean } = {},
): boolean {
  if (options.gatewayRecallEnabled === false) {
    return suppressGatewayRecallMarkers(req, store);
  }
  if (store.size === 0) return false;

  // Collect all marker keys still present in assistant messages
  const activeKeys = new Set<string>();
  for (const msg of req.messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type !== "text") continue;
      const match = storedRecallForText(block.text, store);
      if (
        match &&
        (!match.stored.anchorContextId ||
          matchRecallAnchor(
            match.stored.anchorContextId,
            req.messages,
            req.messages.indexOf(msg),
            recallMessagePrefixForStored(
              msg,
              msg.content.indexOf(block),
              match.stored,
            ),
          ))
      ) {
        activeKeys.add(match.key);
      }
    }
  }

  // Remove entries not referenced by any current marker
  let changed = false;
  for (const key of store.keys()) {
    if (!activeKeys.has(key)) {
      store.delete(key);
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------

/** Find the recall tool_use block in a GatewayResponse, if any. */
export function findRecallToolUse(
  resp: GatewayResponse,
): GatewayToolUseBlock | undefined {
  return resp.content.find(
    (b): b is GatewayToolUseBlock =>
      b.type === "tool_use" && b.name === RECALL_TOOL_NAME,
  );
}

/** Check whether a response contains a recall tool_use. */
export function hasRecallToolUse(resp: GatewayResponse): boolean {
  return findRecallToolUse(resp) !== undefined;
}

/** Check whether the response contains non-recall tool_use blocks. */
export function hasOtherToolUse(resp: GatewayResponse): boolean {
  return resp.content.some(
    (b) => b.type === "tool_use" && b.name !== RECALL_TOOL_NAME,
  );
}

/** Check whether the client's tools list already includes a recall tool. */
export function clientHasRecallTool(tools: GatewayTool[]): boolean {
  return tools.some((t) => t.name === RECALL_TOOL_NAME);
}

function schemaEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => schemaEquals(value, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] && schemaEquals(left[key], right[key]),
    )
  );
}

function normalizeRecallScopeSchema(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.anyOf)) return value;
  const values = value.anyOf.map((member) => {
    if (!isRecord(member)) return null;
    const keys = Object.keys(member).sort();
    if (
      keys.some((key) => key !== "const" && key !== "type") ||
      member.type !== "string" ||
      typeof member.const !== "string"
    ) {
      return null;
    }
    return member.const;
  });
  const expected = ["all", "session", "project", "knowledge"];
  if (
    values.some((scope) => scope === null) ||
    values.length !== expected.length ||
    new Set(values).size !== expected.length ||
    expected.some((scope) => !values.includes(scope))
  ) {
    return value;
  }
  const scopeKeys = Object.keys(value).sort();
  if (
    scopeKeys.some((key) => key !== "anyOf" && key !== "description") ||
    value.description !== RECALL_TOOL_INPUT_SCHEMA.properties.scope.description
  ) {
    return value;
  }
  return RECALL_TOOL_INPUT_SCHEMA.properties.scope;
}

function hasCanonicalRecallInputSchema(tool: GatewayTool): boolean {
  if (!isRecord(tool.inputSchema) || !isRecord(tool.inputSchema.properties)) {
    return false;
  }
  const hasRootAnyOf = Object.hasOwn(tool.inputSchema, "anyOf");
  const expected: Record<string, unknown> = {
    type: RECALL_TOOL_INPUT_SCHEMA.type,
    properties: RECALL_TOOL_INPUT_SCHEMA.properties,
    additionalProperties: RECALL_TOOL_INPUT_SCHEMA.additionalProperties,
  };
  if (hasRootAnyOf) expected.anyOf = RECALL_TOOL_INPUT_SCHEMA.anyOf;
  const actual = {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      scope: normalizeRecallScopeSchema(tool.inputSchema.properties.scope),
    },
  };
  return schemaEquals(actual, expected);
}

/**
 * Only tools created inside this gateway module can own gateway marker replay.
 * A wire definition is caller-controlled, even when its public contract is an
 * exact copy of the shared host tool; JSON cannot carry this private brand.
 */
export function markNativeRecallTool(tools: GatewayTool[]): GatewayTool[] {
  return tools.map((tool) => {
    if (tool.name !== RECALL_TOOL_NAME) return tool;
    if (
      hasGatewayRecallBrand(tool) &&
      tool.strict !== true &&
      tool.responsesBuiltin === undefined &&
      hasCanonicalRecallInputSchema(tool)
    ) {
      // The private brand proves gateway ownership; normalize its public flag
      // on trusted clones instead of treating that caller-visible flag as proof.
      return tool.gatewayOwned === true
        ? tool
        : { ...tool, gatewayOwned: true };
    }
    return tool.gatewayOwned === true || hasGatewayRecallBrand(tool)
      ? { ...withoutGatewayRecallBrand(tool), gatewayOwned: false }
      : tool;
  });
}

/** Add the knowledge-file reminder without granting gateway tool ownership. */
export function appendNativeRecallToolReminder(
  tools: GatewayTool[],
  reminder: string,
): GatewayTool[] {
  if (!reminder.trim()) return tools;
  const suffix = `\n\n${reminder}`;
  return tools.map((tool) => {
    const description = tool.description;
    if (
      tool.name !== RECALL_TOOL_NAME ||
      typeof description !== "string" ||
      (description !== RECALL_TOOL_DESCRIPTION &&
        description !== `${RECALL_TOOL_DESCRIPTION}${suffix}`)
    ) {
      return tool;
    }
    if (description.endsWith(suffix)) return tool;
    return { ...tool, description: `${description}${suffix}` };
  });
}

/** Check whether the gateway injected and owns the recall tool. */
export function hasGatewayRecallTool(tools: GatewayTool[]): boolean {
  return tools.some(
    (tool) =>
      tool.gatewayOwned === true &&
      hasGatewayRecallBrand(tool) &&
      tool.name === RECALL_TOOL_NAME &&
      tool.strict !== true &&
      tool.responsesBuiltin === undefined &&
      hasCanonicalRecallInputSchema(tool),
  );
}

/** Replay Lore anchors unless the current request owns a colliding tool. */
export function shouldEnableRecallMarkerReplay(tools: GatewayTool[]): boolean {
  return hasGatewayRecallTool(tools) || !clientHasRecallTool(tools);
}

// ---------------------------------------------------------------------------
// Recall execution
// ---------------------------------------------------------------------------

/** Parse recall input from the tool_use block. */
function parseRecallInput(block: GatewayToolUseBlock): {
  query: string;
  scope?: RecallScope;
  id?: string;
  ids?: string[];
  detailOffset?: number;
  detailLimit?: number;
} {
  const parsed = parseRecallToolArguments(block.input);
  if (!parsed.valid) throw new Error(parsed.error);
  return {
    query: parsed.value.query ?? "",
    // Opaque detail refs carry their bound scope, including in mixed batches;
    // raw IDs and searches still default to all in the core recall runner.
    scope:
      parsed.value.scope ??
      (isRecallDetailRef(parsed.value.id) ||
      parsed.value.ids?.some(isRecallDetailRef)
        ? undefined
        : "all"),
    ...(parsed.value.id ? { id: parsed.value.id } : {}),
    ...(parsed.value.ids ? { ids: [...parsed.value.ids] } : {}),
    ...(parsed.value.detailOffset !== undefined
      ? { detailOffset: parsed.value.detailOffset }
      : {}),
    ...(parsed.value.detailLimit !== undefined
      ? { detailLimit: parsed.value.detailLimit }
      : {}),
  };
}

/**
 * Execute the recall tool and return formatted results.
 *
 * Wraps `runRecall()` with error handling — on failure returns a
 * user-friendly error string rather than throwing.
 *
 * `alreadyInLtmIds` is forwarded to `runRecall` to surface a hint when the
 * model's recall hits overlap with entries already in its LTM context (system
 * catalog + knowledge-delta pair). Prevents silent 3-token agent loop exits
 * when a query's hits are entirely redundant.
 */
function reportRecallExecutionFailure(): void {
  const diagnostic = new Error("gateway recall execution failed");
  diagnostic.name = "RecallExecutionError";
  reportRecallDiagnostic(
    "gateway recall execution failed",
    "error",
    diagnostic,
  );
}

export async function executeRecall(
  block: GatewayToolUseBlock,
  projectPath: string,
  sessionID: string,
  llm?: LLMClient,
  alreadyInLtmIds?: ReadonlySet<string>,
  signal?: AbortSignal,
  deferTransferRecording?: (record: () => void) => void,
): Promise<{
  result: string;
  input: {
    query: string;
    scope?: RecallScope;
    id?: string;
    ids?: string[];
    detailOffset?: number;
    detailLimit?: number;
  };
  valid: boolean;
  coverage?: RecallCoverage[];
}> {
  let query = "";
  let scope: RecallScope | undefined;
  let id: string | undefined;
  let ids: string[] | undefined;
  let detailOffset: number | undefined;
  let detailLimit: number | undefined;

  try {
    ({ query, scope, id, ids, detailOffset, detailLimit } =
      parseRecallInput(block));
  } catch {
    if (signal?.aborted) throw signal.reason;
    reportRecallExecutionFailure();
    return {
      result: "Recall search failed. The memory system encountered an error.",
      input: { query, scope, id, ids, detailOffset, detailLimit },
      valid: false,
      coverage: [],
    };
  }

  try {
    const cfg = loreConfig();
    signal?.throwIfAborted();
    const recall = await runRecallWithMetadata({
      query,
      scope,
      id,
      ids,
      detailOffset,
      detailLimit,
      projectPath,
      sessionID,
      knowledgeEnabled: cfg.knowledge?.enabled ?? true,
      detailRefs: true,
      llm,
      signal,
      searchConfig: cfg.search,
      // Genuine agent recall — record cross-project transfer metrics (#506).
      recordTransfers: true,
      deferTransferRecording,
      ...(alreadyInLtmIds ? { alreadyInLtmIds } : {}),
    });
    signal?.throwIfAborted();

    return {
      result: recall.result,
      input: { query, scope, id, ids, detailOffset, detailLimit },
      valid: true,
      coverage: recall.coverage,
    };
  } catch {
    if (signal?.aborted) throw signal.reason;
    reportRecallExecutionFailure();
    return {
      result: "Recall search failed. The memory system encountered an error.",
      input: { query, scope, id, ids, detailOffset, detailLimit },
      valid: false,
      coverage: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Follow-up request builder (Case 1: recall-only)
// ---------------------------------------------------------------------------

/** Wire protocol used for a recall follow-up upstream response. */
export type RecallProtocol =
  | "anthropic"
  | "openai"
  | "openai-responses"
  | "vertex"
  | "gemini";

/**
 * Injected upstream dependencies for recall follow-up execution.
 *
 * Passed by the pipeline so `recall.ts` never imports `pipeline.ts`
 * (avoids a circular dependency). `forward` wraps `forwardToUpstream`
 * — callers should disable conversation caching on the follow-up;
 * `parseJSON` wraps `accumulateNonStreamResponse`.
 */
export interface RecallFollowUpCtx {
  /** Forward a follow-up request upstream and return the raw response. */
  forward: (
    req: GatewayRequest,
    signal?: AbortSignal,
  ) => Promise<{ response: Response; effectiveProtocol: RecallProtocol }>;
  /** Parse a non-streaming (JSON) upstream response into a GatewayResponse. */
  parseJSON: (
    response: Response,
    protocol: RecallProtocol,
    signal?: AbortSignal,
  ) => Promise<GatewayResponse>;
  /**
   * Accumulate a streaming (SSE) upstream response into a GatewayResponse.
   * Required only by `runRecallFollowUpStreamAccumulated` (the `openai-codex`
   * path, whose ChatGPT backend mandates streaming).
   */
  parseSSE?: (
    response: Response,
    signal?: AbortSignal,
  ) => Promise<GatewayResponse>;
}

function hasResponsesRefusal(item: Record<string, unknown>): boolean {
  return (
    item.type === "message" &&
    Array.isArray(item.content) &&
    item.content.some((part: unknown) => {
      if (!part || typeof part !== "object") return false;
      const refusal = part as Record<string, unknown>;
      return (
        refusal.type === "refusal" &&
        typeof refusal.refusal === "string" &&
        refusal.refusal.trim().length > 0
      );
    })
  );
}

/** A final recall continuation must give the client an answer, refusal, or tool handoff. */
export function isUsableRecallContinuation(resp: GatewayResponse): boolean {
  if (
    !["end_turn", "tool_use", "stop_sequence", "refusal", "stop"].includes(
      resp.stopReason,
    )
  )
    return false;
  // A usable sibling must not hide an undispatchable tool call. Validate every
  // name without changing the provider's tool names or cached tool definitions.
  if (
    resp.content.some(
      (block) =>
        block.type === "tool_use" &&
        (typeof block.name !== "string" || block.name.trim().length === 0),
    )
  )
    return false;
  if (
    resp.rawOutputItems?.some(
      (item) =>
        item.type === "function_call" &&
        item.status !== undefined &&
        item.status !== "completed",
    )
  ) {
    return false;
  }
  return (
    resp.content.some((block) => {
      if (block.type === "text") return block.text.trim().length > 0;
      if (block.type === "tool_use") return block.name !== RECALL_TOOL_NAME;
      return (
        block.type === "opaque" &&
        block.responsesItem === true &&
        hasResponsesRefusal(block.raw)
      );
    }) ||
    // Buffered Responses refusals live only in the lossless raw output items.
    (resp.rawOutputItems?.some(hasResponsesRefusal) ?? false)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function cloneJSONValue(value: unknown): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return undefined;
    return JSON.parse(serialized) as unknown;
  } catch {
    return undefined;
  }
}

/** Build the only response shape allowed to leave failure synthesis. */
export function projectRecallRecoveryResponse(
  resp: GatewayResponse,
): GatewayResponse | undefined {
  const content: GatewayContentBlock[] = [];
  for (const block of resp.content) {
    if (block.type === "text") {
      content.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "thinking") {
      content.push({
        type: "thinking",
        thinking: block.thinking,
        ...(block.signature ? { signature: block.signature } : {}),
      });
      continue;
    }
    if (
      block.type === "tool_use" &&
      block.name !== RECALL_TOOL_NAME &&
      block.name.trim().length > 0
    ) {
      const input = cloneJSONValue(block.input);
      if (input === undefined) return undefined;
      content.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input,
      });
      continue;
    }
    if (block.type !== "opaque" || block.responsesItem !== true) {
      return undefined;
    }
    return undefined;
  }

  let rawOutputItems: Array<Record<string, unknown>> | undefined;
  const rawContent: GatewayContentBlock[] = [];
  if (resp.rawOutputItems) {
    rawOutputItems = [];
    for (const rawItem of resp.rawOutputItems) {
      if (
        !isRecord(rawItem) ||
        (rawItem.status !== undefined && rawItem.status !== "completed")
      )
        return undefined;
      if (
        rawItem.type === "message" &&
        typeof rawItem.id === "string" &&
        rawItem.id &&
        rawItem.role === "assistant" &&
        Array.isArray(rawItem.content) &&
        hasOnlyKeys(rawItem, ["type", "id", "role", "status", "content"])
      ) {
        const projectedParts: Array<Record<string, unknown>> = [];
        for (const rawPart of rawItem.content) {
          if (!isRecord(rawPart)) return undefined;
          if (
            rawPart.type === "output_text" &&
            typeof rawPart.text === "string" &&
            hasOnlyKeys(rawPart, ["type", "text", "annotations"])
          ) {
            if (
              rawPart.annotations !== undefined &&
              !Array.isArray(rawPart.annotations)
            ) {
              return undefined;
            }
            projectedParts.push({
              type: "output_text",
              text: rawPart.text,
              ...(Array.isArray(rawPart.annotations)
                ? { annotations: [] }
                : {}),
            });
            continue;
          }
          if (
            rawPart.type === "refusal" &&
            typeof rawPart.refusal === "string" &&
            hasOnlyKeys(rawPart, ["type", "refusal"])
          ) {
            projectedParts.push({ type: "refusal", refusal: rawPart.refusal });
            continue;
          }
          return undefined;
        }
        rawOutputItems.push({
          type: "message",
          id: rawItem.id,
          role: "assistant",
          status: "completed",
          content: projectedParts,
        });
        for (const projectedPart of projectedParts) {
          if (
            projectedPart.type === "output_text" &&
            typeof projectedPart.text === "string"
          ) {
            rawContent.push({ type: "text", text: projectedPart.text });
          } else if (
            projectedPart.type === "refusal" &&
            typeof projectedPart.refusal === "string"
          ) {
            rawContent.push({ type: "text", text: projectedPart.refusal });
          }
        }
        continue;
      }
      if (
        rawItem.type === "function_call" &&
        typeof rawItem.id === "string" &&
        rawItem.id &&
        typeof rawItem.call_id === "string" &&
        rawItem.call_id &&
        typeof rawItem.name === "string" &&
        rawItem.name &&
        rawItem.name !== RECALL_TOOL_NAME &&
        typeof rawItem.arguments === "string" &&
        hasOnlyKeys(rawItem, [
          "type",
          "id",
          "call_id",
          "name",
          "arguments",
          "status",
        ])
      ) {
        rawOutputItems.push({
          type: "function_call",
          id: rawItem.id,
          call_id: rawItem.call_id,
          name: rawItem.name,
          arguments: rawItem.arguments,
          status: "completed",
        });
        let input: unknown;
        try {
          input = JSON.parse(rawItem.arguments);
        } catch {
          input = rawItem.arguments;
        }
        rawContent.push({
          type: "tool_use",
          id: rawItem.call_id,
          name: rawItem.name,
          input,
        });
        continue;
      }
      if (
        rawItem.type === "reasoning" &&
        typeof rawItem.id === "string" &&
        rawItem.id &&
        hasOnlyKeys(rawItem, [
          "type",
          "id",
          "status",
          "summary",
          "content",
          "encrypted_content",
        ])
      ) {
        const projectParts = (
          rawParts: unknown,
          partType: "summary_text" | "reasoning_text",
        ): Array<Record<string, unknown>> | undefined => {
          if (rawParts === undefined) return [];
          if (!Array.isArray(rawParts)) return undefined;
          const parts: Array<Record<string, unknown>> = [];
          for (const rawPart of rawParts) {
            if (
              !isRecord(rawPart) ||
              rawPart.type !== partType ||
              typeof rawPart.text !== "string" ||
              !hasOnlyKeys(rawPart, ["type", "text"])
            ) {
              return undefined;
            }
            parts.push({ type: partType, text: rawPart.text });
          }
          return parts;
        };
        const summary = projectParts(rawItem.summary, "summary_text");
        const reasoningContent = projectParts(
          rawItem.content,
          "reasoning_text",
        );
        if (
          !summary ||
          !reasoningContent ||
          (rawItem.encrypted_content !== undefined &&
            rawItem.encrypted_content !== null &&
            typeof rawItem.encrypted_content !== "string")
        ) {
          return undefined;
        }
        rawOutputItems.push({
          type: "reasoning",
          id: rawItem.id,
          status: "completed",
          ...(rawItem.summary !== undefined ? { summary } : {}),
          ...(rawItem.content !== undefined
            ? { content: reasoningContent }
            : {}),
          ...(typeof rawItem.encrypted_content === "string"
            ? { encrypted_content: rawItem.encrypted_content }
            : {}),
        });
        continue;
      }
      return undefined;
    }
  }

  return {
    id: resp.id,
    model: resp.model,
    content: rawOutputItems?.length ? rawContent : content,
    ...(rawOutputItems ? { rawOutputItems } : {}),
    ...(resp.codexRateLimits
      ? { codexRateLimits: resp.codexRateLimits.map((event) => ({ ...event })) }
      : {}),
    stopReason: resp.stopReason,
    ...(resp.usage ? { usage: { ...resp.usage } } : {}),
    ...(resp.usageComplete !== undefined
      ? { usageComplete: resp.usageComplete }
      : {}),
  };
}

/**
 * The exact tool result a follow-up request carries. Replay on later turns has
 * to repeat this text, not the bare result: Claude binds the follow-up's
 * thinking to it.
 */
export function recallFollowUpText(
  recallResult: string,
  finalRecallRound: boolean,
): string {
  const result = recallResult || "[No results found.]";
  return finalRecallRound
    ? `${result}\n\nThe recall budget for this turn has been used. Continue the user's task using the results already available. Give your best supported answer, state any remaining uncertainty, or use an available non-recall tool. Do not request recall again.`
    : result;
}

/**
 * Build a follow-up request after recall execution.
 *
 * The follow-up includes:
 *  - All original messages
 *  - A synthetic assistant message with thinking blocks + recall tool_use
 *  - A user message with recall results as a tool_result
 *  - Full tools list on every round, preserving the cached tool prefix
 *
 * The model continues from where it left off, now with recall results
 * in context. On the final round, it must finish using the available results.
 *
 * `stream` is REQUIRED (no default) and MUST match how the caller consumes
 * the upstream response: `false` → JSON via `accumulateNonStreamResponse()`,
 * `true` → SSE via `parseSSEStream()`. A mismatch produces a silent empty
 * stream ("conversation stops after recall"). Callers should NOT use this
 * builder directly — use `runRecallFollowUpStreaming()` /
 * `runRecallFollowUpJSON()`, which couple the flag to its consumer so the two
 * can never diverge. Exported only for unit-testing the message structure.
 */
export function buildRecallFollowUpRequest(
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  stream: boolean,
  finalRecallRound = false,
): GatewayRequest {
  if (finalRecallRound)
    reportRecallDiagnostic("recall final continuation: budget exhausted");
  // Build the follow-up using proper tool_use/tool_result pairs.
  //
  // Why: sending recall results as plain user text causes the LLM to treat
  // them as conversational input — during streaming, the model may echo raw
  // recall formatting (knowledge entries, internal IDs, score tiers) before
  // settling into a natural response. Using tool_result tells the LLM these
  // are tool outputs to synthesize, not user speech to parrot.
  //
  // This also matches the shape that expandRecallMarkers() reconstructs on
  // subsequent turns, so the model sees a consistent message structure.
  //
  // Thinking blocks MUST be preserved: the Anthropic API requires thinking
  // blocks (with their cryptographic signatures) to precede content blocks
  // in assistant messages when extended thinking is enabled.
  // Using a deny-list (exclude text/tool_use/tool_result) rather than an
  // allow-list so future block types (e.g. redacted_thinking) are preserved
  // by default.
  //
  // Text stays too. Claude binds the next thinking block to this exact
  // message, and expandRecallMarkers() replays it with its text on later turns.
  // Responses items already carry their text in rawOutputItems.
  const hasRawItems = (resp.rawOutputItems?.length ?? 0) > 0;
  const prefixBlocks = resp.content.filter(
    (b) =>
      (b.type !== "text" || (!hasRawItems && b.text.trim().length > 0)) &&
      b.type !== "tool_use" &&
      b.type !== "tool_result" &&
      !(b.type === "opaque" && b.responsesItem),
  );
  const rawPrefixBlocks: GatewayContentBlock[] = (resp.rawOutputItems ?? [])
    .filter(
      (item) =>
        item.type !== "function_call" &&
        item.type !== "function_call_output" &&
        item.type !== "item_reference",
    )
    .map((raw) => ({ type: "opaque", raw, responsesItem: true }));

  const assistantMessage: GatewayMessage = {
    role: "assistant",
    content: [
      ...rawPrefixBlocks,
      ...prefixBlocks,
      {
        type: "tool_use",
        id: recallToolUseBlock.id,
        name: recallToolUseBlock.name,
        input: recallToolUseBlock.input,
      },
    ],
  };

  const resultMessage: GatewayMessage = {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: recallToolUseBlock.id,
        toolName: recallToolUseBlock.name,
        content: [
          {
            type: "text",
            text: recallFollowUpText(recallResult, finalRecallRound),
          },
        ],
      },
    ],
  };

  return {
    ...originalReq,
    // The stream flag is set by the caller-specific helper to match its
    // consumer (JSON vs SSE) — see buildRecallFollowUpRequest's doc comment.
    stream,
    messages: [...originalReq.messages, assistantMessage, resultMessage],
  };
}

const RECALL_RECOVERY_INSTRUCTION =
  "Continue the user's task using the accepted recall results and the context already available. Give your best supported answer or use an available non-recall tool. Do not request recall and do not mention recovery or provider failures.";

const MAX_RECOVERY_DELIVERED_CONTEXT_CHARS = 8 * 1024;

function recoveryDeliveredContext(resp: GatewayResponse): string | undefined {
  const delivered: string[] = [];
  for (const block of resp.content) {
    if (block.type === "text" && block.text.trim()) {
      delivered.push(`text:\n${block.text}`);
    } else if (block.type === "tool_use" && block.name !== RECALL_TOOL_NAME) {
      let input: string;
      try {
        input = JSON.stringify(block.input);
      } catch {
        input = "[unserializable input]";
      }
      delivered.push(`tool ${block.name}: ${input}`);
    }
  }
  if (delivered.length === 0) return undefined;
  const summary = delivered.join("\n\n");
  return [
    "The following output was already delivered to the client before synthesis. Continue after it. Never repeat this text and never repeat these tool calls:",
    summary.slice(0, MAX_RECOVERY_DELIVERED_CONTEXT_CHARS),
  ].join("\n\n");
}

/** Build the single request-local synthesis attempt after recall continuation failure. */
export function buildRecallRecoveryRequest(
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  stream: boolean,
): GatewayRequest {
  const followUp = buildRecallFollowUpRequest(
    originalReq,
    resp,
    recallResult,
    recallToolUseBlock,
    stream,
  );
  const messages = [...followUp.messages];
  const resultMessage = messages.at(-1);
  if (!resultMessage) throw new Error("recall recovery result message missing");
  const deliveredContext = recoveryDeliveredContext(resp);
  messages[messages.length - 1] = {
    ...resultMessage,
    content: resultMessage.content.map((block) =>
      block.type === "tool_result" && block.toolUseId === recallToolUseBlock.id
        ? {
            ...block,
            content: [
              ...block.content,
              ...(deliveredContext
                ? [{ type: "text" as const, text: deliveredContext }]
                : []),
              { type: "text", text: RECALL_RECOVERY_INSTRUCTION },
            ],
          }
        : block,
    ),
  };

  const metadata = { ...followUp.metadata };
  delete metadata.tool_choice;
  delete metadata.toolConfig;
  delete metadata.cachedContent;
  const extras = followUp.extras ? { ...followUp.extras } : undefined;
  if (extras) {
    delete extras.tool_choice;
    delete extras.prompt_cache_key;
  }

  return {
    ...followUp,
    messages,
    tools: followUp.tools.filter((tool) => tool.name !== RECALL_TOOL_NAME),
    metadata,
    ...(extras ? { extras } : { extras: undefined }),
  };
}

// ---------------------------------------------------------------------------
// Content-type guards — fail loud on a stream-flag / consumer mismatch
// ---------------------------------------------------------------------------

/**
 * Assert an upstream recall follow-up response is SSE (`text/event-stream`).
 *
 * The streaming follow-up path consumes the body via `parseSSEStream()`. If
 * the follow-up's `stream` flag is ever wrong, the upstream returns JSON and
 * the SSE parser silently yields zero events — the client gets the recall
 * marker then dead air. Throwing here converts that silent failure into a
 * loud, greppable error (caught by the recall try/catch → marker fallback +
 * Sentry via log.error).
 */
async function ensureSSEResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<Response> {
  const ct = response.headers.get("content-type") ?? "";
  if (!response.body) {
    throw new Error("recall follow-up (streaming) response has no body");
  }
  if (ct.includes("text/event-stream")) return response;

  // ChatGPT/Codex sometimes omits Content-Type on valid SSE responses. Sniff a
  // tee of the body, preserving the other branch for the real stream parser.
  const [probe, replay] = response.body.tee();
  const reader = probe.getReader();
  const decoder = new TextDecoder();
  let prefix = "";
  let probedBytes = 0;
  const maxProbeBytes = 4096;
  const maxProbeChunks = 64;
  const probeSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000);
  let chunks = 0;
  let preserveReplay = false;
  try {
    while (probedBytes < maxProbeBytes && chunks < maxProbeChunks) {
      const { done, value } = await promiseAgainstAbort(
        () => reader.read(),
        probeSignal,
      );
      if (done) break;
      chunks++;
      if (value) {
        const remaining = maxProbeBytes - probedBytes;
        const chunk = value.subarray(0, remaining);
        probedBytes += chunk.byteLength;
        prefix += decoder.decode(chunk, { stream: true });
      }
      let head = prefix.replace(/^\uFEFF/, "").trimStart();
      while (head.startsWith(":")) {
        const newline = head.indexOf("\n");
        if (newline < 0) {
          head = "";
          break;
        }
        head = head.slice(newline + 1).trimStart();
      }
      if (looksLikeSSE(ct, head)) {
        const replayResponse = new Response(replay, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        preserveReplay = true;
        return replayResponse;
      }
      if (head && !"data:".startsWith(head) && !"event:".startsWith(head)) {
        break;
      }
    }
  } finally {
    cancelAndReleaseReader(reader, probeSignal.reason);
    if (!preserveReplay) {
      try {
        void replay.cancel(probeSignal.reason).catch(() => {});
      } catch {
        // Both tee branches are best-effort and must never delay the caller.
      }
    }
  }
  throw new Error(
    `recall follow-up expected SSE but got "${ct}" and a non-SSE body`,
  );
}

/**
 * Read a rejected follow-up's body in two bounded slices: a larger prefix kept
 * intact for structured JSON diagnostics (truncating mid-JSON would turn a
 * valid rejection into `body=json_invalid`), and a smaller, human-readable
 * detail for capture/log paths.
 */
/**
 * Slice a string to at most `maxUnits` UTF-16 code units without leaving a
 * lone lead surrogate at the cut point (the continuation would be a lone
 * trail surrogate in the discarded remainder).
 */
function sliceValidUtf16Prefix(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (value.length <= maxUnits) return value;
  const code = value.charCodeAt(maxUnits - 1);
  return code >= 0xd800 && code <= 0xdbff
    ? value.slice(0, maxUnits - 1)
    : value.slice(0, maxUnits);
}

async function readRecallErrorBody(
  response: Response,
  detailBytes = 500,
  diagnosticBytes = 8_192,
  signal?: AbortSignal,
): Promise<{ detail: string; diagnostic: string }> {
  const diagnosticSignal = AbortSignal.any(
    [signal, AbortSignal.timeout(1_000)].filter(
      (value): value is AbortSignal => value !== undefined,
    ),
  );
  const reader = response.body?.getReader();
  if (!reader) return { detail: "", diagnostic: "" };
  const decoder = new TextDecoder();
  let diagnostic = "";
  let readBytes = 0;
  try {
    while (readBytes < diagnosticBytes) {
      diagnosticSignal.throwIfAborted();
      const { done, value } = await promiseAgainstAbort(
        () => reader.read(),
        diagnosticSignal,
      );
      diagnosticSignal.throwIfAborted();
      if (done) break;
      if (!value) continue;
      const chunk = value.subarray(0, diagnosticBytes - readBytes);
      readBytes += chunk.byteLength;
      diagnostic += decoder.decode(chunk, {
        stream: readBytes < diagnosticBytes,
      });
    }
    // The loop exits on `done` before `diagnosticBytes` is reached with the
    // decoder still in streaming mode; flush so a multi-byte sequence split
    // across the final chunk boundary is finalized instead of dropped.
    if (readBytes < diagnosticBytes) {
      diagnostic += decoder.decode();
    }
  } finally {
    cancelAndReleaseReader(reader, diagnosticSignal.reason);
  }
  return { detail: sliceValidUtf16Prefix(diagnostic, detailBytes), diagnostic };
}

/**
 * Assert an upstream recall follow-up response is NOT SSE (JSON expected).
 *
 * The non-streaming follow-up path parses the body as JSON. An SSE body would
 * crash `response.json()`; throwing here gives a clear diagnostic instead.
 */
function assertJSONResponse(response: Response): void {
  const ct = response.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    try {
      void response.body?.cancel().catch(() => {});
    } catch {
      // Mismatch cleanup is best-effort and must never delay the caller.
    }
    throw new Error(
      `recall follow-up expected JSON but got SSE — stream flag/consumer mismatch`,
    );
  }
}

async function parseFollowUpAgainstAbort<T>(
  response: Response,
  parse: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const onAbort = (): void => {
    try {
      void response.body?.cancel(signal?.reason).catch(() => {});
    } catch {
      // A parser may already own the body reader; it receives the same signal.
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await promiseAgainstAbort(parse, signal);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// Coupled build + consume — the ONLY entry points the pipeline should use
// ---------------------------------------------------------------------------

/** Result of a streaming recall follow-up: the SSE reader + the request sent. */
export interface RecallFollowUpStreaming {
  ok: true;
  /** SSE reader for the continuation stream — pipe through parseSSEStream(). */
  reader: ReadableStreamDefaultReader<Uint8Array>;
  /** The follow-up request that was sent (for the next loop iteration). */
  followUp: GatewayRequest;
}

/** Result of a non-streaming recall follow-up: the parsed continuation. */
export interface RecallFollowUpJSON {
  ok: true;
  /** Parsed continuation response. */
  continuation: GatewayResponse;
  /** The follow-up request that was sent (for the next loop iteration). */
  followUp: GatewayRequest;
}

/** Failure result shared by both follow-up modes. */
export interface RecallFollowUpError {
  ok: false;
  /** HTTP status when the upstream responded with a non-OK status. */
  status?: number;
  /** Human-readable error detail for logging (bounded to ~500 bytes). */
  detail: string;
  /**
   * Bounded (8 KiB) complete prefix of the rejection body for structured
   * diagnostics; never truncated mid-JSON the way `detail` can be.
   */
  diagnosticBody?: string;
}

/**
 * Build a `stream: true` follow-up, forward it, and return the SSE reader.
 *
 * Couples the stream flag to its consumer: the body is asserted to be SSE and
 * returned as a reader, so a flag/consumer mismatch is structurally impossible
 * and any divergence fails loud (see assertSSEResponse).
 */
export async function runRecallFollowUpStreaming(
  ctx: RecallFollowUpCtx,
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  signal?: AbortSignal,
  finalRecallRound = false,
): Promise<RecallFollowUpStreaming | RecallFollowUpError> {
  const followUp = buildRecallFollowUpRequest(
    originalReq,
    resp,
    recallResult,
    recallToolUseBlock,
    /* stream */ true,
    finalRecallRound,
  );
  const { response } = await promiseAgainstAbort(
    () => ctx.forward(followUp, signal),
    signal,
    ({ response: lateResponse }) => {
      try {
        void lateResponse.body?.cancel(signal?.reason).catch(() => {});
      } catch {
        // Late follow-up cleanup is best-effort.
      }
    },
  );
  if (!response.ok) {
    let detail = "";
    let diagnosticBody: string | undefined;
    try {
      ({ detail, diagnostic: diagnosticBody } = await readRecallErrorBody(
        response,
        500,
        8_192,
        signal,
      ));
    } catch {
      if (signal?.aborted) throw signal.reason;
      reportRecallDiagnostic(
        "recall follow-up error body could not be read",
        "warn",
      );
    }
    return { ok: false, status: response.status, detail, diagnosticBody };
  }
  const sseResponse = await ensureSSEResponse(response, signal);
  const body = sseResponse.body;
  if (!body) {
    throw new Error("recall follow-up (streaming) response has no body");
  }
  return { ok: true, reader: body.getReader(), followUp };
}

/**
 * Build a `stream: false` follow-up, forward it, and parse the JSON response.
 *
 * Couples the stream flag to its consumer: the body is asserted to be JSON and
 * parsed via the injected `parseJSON`, so a flag/consumer mismatch is
 * structurally impossible and any divergence fails loud (see assertJSONResponse).
 */
export async function runRecallFollowUpJSON(
  ctx: RecallFollowUpCtx,
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  signal?: AbortSignal,
  finalRecallRound = false,
): Promise<RecallFollowUpJSON | RecallFollowUpError> {
  const followUp = buildRecallFollowUpRequest(
    originalReq,
    resp,
    recallResult,
    recallToolUseBlock,
    /* stream */ false,
    finalRecallRound,
  );
  return runRecallJSONRequest(ctx, followUp, signal);
}

async function runRecallJSONRequest(
  ctx: RecallFollowUpCtx,
  followUp: GatewayRequest,
  signal?: AbortSignal,
): Promise<RecallFollowUpJSON | RecallFollowUpError> {
  const { response, effectiveProtocol } = await promiseAgainstAbort(
    () => ctx.forward(followUp, signal),
    signal,
    ({ response: lateResponse }) => {
      try {
        void lateResponse.body?.cancel(signal?.reason).catch(() => {});
      } catch {
        // Late body may already be locked by the abandoned operation.
      }
    },
  );
  if (!response.ok) {
    let detail = "";
    let diagnosticBody: string | undefined;
    try {
      ({ detail, diagnostic: diagnosticBody } = await readRecallErrorBody(
        response,
        500,
        8_192,
        signal,
      ));
    } catch {
      if (signal?.aborted) throw signal.reason;
      reportRecallDiagnostic(
        "recall follow-up error body could not be read",
        "warn",
      );
    }
    return { ok: false, status: response.status, detail, diagnosticBody };
  }
  assertJSONResponse(response);
  const continuation = await parseFollowUpAgainstAbort(
    response,
    () => ctx.parseJSON(response, effectiveProtocol, signal),
    signal,
  );
  return { ok: true, continuation, followUp };
}

/**
 * Build a `stream: true` follow-up, forward it, accumulate the SSE body into a
 * non-streaming continuation, and return it in the same shape as
 * `runRecallFollowUpJSON`.
 *
 * This is the follow-up path for backends that MANDATE streaming and reject a
 * non-streaming request — specifically Pi's `openai-codex` provider, whose
 * ChatGPT backend (`/backend-api/codex/responses`) returns
 * `400 {"detail":"Stream must be set to true"}` for `stream: false`. The plain
 * `runRecallFollowUpJSON` path (`stream: false`) therefore always 400s on
 * Codex, breaking every recall continuation. Here the follow-up is forced to
 * stream and its SSE body is accumulated (via the injected `ctx.parseSSE`,
 * which the pipeline wires to `accumulateResponsesSSEStream`) back into a
 * non-streaming `GatewayResponse`, so the shared recall loop continues
 * unchanged. The stream flag is coupled to its consumer — the body is asserted
 * to be SSE — so a flag/consumer mismatch fails loud (see assertSSEResponse).
 */
export async function runRecallFollowUpStreamAccumulated(
  ctx: RecallFollowUpCtx,
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  signal?: AbortSignal,
  finalRecallRound = false,
): Promise<RecallFollowUpJSON | RecallFollowUpError> {
  const followUp = buildRecallFollowUpRequest(
    originalReq,
    resp,
    recallResult,
    recallToolUseBlock,
    /* stream */ true,
    finalRecallRound,
  );
  return runRecallStreamAccumulatedRequest(ctx, followUp, signal);
}

async function runRecallStreamAccumulatedRequest(
  ctx: RecallFollowUpCtx,
  followUp: GatewayRequest,
  signal?: AbortSignal,
): Promise<RecallFollowUpJSON | RecallFollowUpError> {
  const parseSSE = ctx.parseSSE;
  if (!parseSSE) {
    throw new Error(
      "runRecallFollowUpStreamAccumulated requires ctx.parseSSE to accumulate the streamed continuation",
    );
  }
  const { response } = await promiseAgainstAbort(
    () => ctx.forward(followUp, signal),
    signal,
    ({ response: lateResponse }) => {
      try {
        void lateResponse.body?.cancel(signal?.reason).catch(() => {});
      } catch {
        // Late body may already be locked by the abandoned operation.
      }
    },
  );
  if (!response.ok) {
    let detail = "";
    let diagnosticBody: string | undefined;
    try {
      ({ detail, diagnostic: diagnosticBody } = await readRecallErrorBody(
        response,
        500,
        8_192,
        signal,
      ));
    } catch {
      if (signal?.aborted) throw signal.reason;
      reportRecallDiagnostic(
        "recall follow-up error body could not be read",
        "warn",
      );
    }
    return { ok: false, status: response.status, detail, diagnosticBody };
  }
  const sseResponse = await ensureSSEResponse(response, signal);
  const continuation = await parseFollowUpAgainstAbort(
    sseResponse,
    () => parseSSE(sseResponse, signal),
    signal,
  );
  return { ok: true, continuation, followUp };
}

/** Execute the one no-recall synthesis request after an accepted recall fails. */
export function runRecallRecovery(
  ctx: RecallFollowUpCtx,
  originalReq: GatewayRequest,
  resp: GatewayResponse,
  recallResult: string,
  recallToolUseBlock: GatewayToolUseBlock,
  stream: boolean,
  signal?: AbortSignal,
): Promise<RecallFollowUpJSON | RecallFollowUpError> {
  const recovery = buildRecallRecoveryRequest(
    originalReq,
    resp,
    recallResult,
    recallToolUseBlock,
    stream,
  );
  return stream
    ? runRecallStreamAccumulatedRequest(ctx, recovery, signal)
    : runRecallJSONRequest(ctx, recovery, signal);
}

// ---------------------------------------------------------------------------
// Response content rewriting — replace recall tool_use with marker text
// ---------------------------------------------------------------------------

/**
 * Build a GatewayResponse with recall tool_use blocks replaced by marker text.
 *
 * Used for both recall-only and mixed-tools cases to produce a response
 * where the client sees human-readable markers instead of tool call mechanics.
 */
export function replaceRecallWithMarker(
  resp: GatewayResponse,
  markers?: ReadonlyMap<string, string>,
): GatewayResponse {
  const replaced = new Map<string, string>();
  const content = resp.content.map((b) => {
    if (b.type !== "tool_use" || b.name !== RECALL_TOOL_NAME) return b;
    const input = b.input as Record<string, unknown>;
    const query = typeof input.query === "string" ? input.query : "";
    const scope = (input.scope as string) ?? "all";
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    const ids = Array.isArray(input.ids)
      ? input.ids.filter((value): value is string => typeof value === "string")
      : undefined;
    const text = markers?.get(b.id) ?? buildRecallMarker(query, scope, id, ids);
    replaced.set(b.id, text);
    return { type: "text" as const, text };
  });
  // Native Responses delivery uses the raw items. Rewrite only the calls we
  // replaced above, preserving sibling items and provider-owned objects.
  const usedIds = new Set<string>();
  for (const item of resp.rawOutputItems ?? []) {
    if (typeof item.id === "string") usedIds.add(item.id);
    if (typeof item.call_id === "string") usedIds.add(item.call_id);
  }
  const rawOutputItems = resp.rawOutputItems?.map((item) => {
    const callId = typeof item.call_id === "string" ? item.call_id : item.id;
    if (
      item.type !== "function_call" ||
      item.name !== RECALL_TOOL_NAME ||
      typeof callId !== "string" ||
      !replaced.has(callId)
    )
      return item;
    // Provider identities distinguish successive turns too: an array index
    // would reuse the same message ID when clients replay multiple markers.
    // Fixed-length hex keeps a local collision suffix from aliasing a
    // different provider identity on a later turn (e.g. fc_a vs fc_a_1).
    const identity = createHash("sha256")
      .update(typeof item.id === "string" ? item.id : callId)
      .digest("hex")
      .slice(0, 32);
    const baseId = `msg_lore_recall_${identity}`;
    let id = baseId;
    for (let suffix = 1; usedIds.has(id); suffix++) id = `${baseId}_${suffix}`;
    usedIds.add(id);
    return {
      type: "message",
      id,
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: replaced.get(callId)!, annotations: [] },
      ],
    };
  });
  return {
    ...resp,
    content,
    ...(rawOutputItems ? { rawOutputItems } : {}),
  };
}
