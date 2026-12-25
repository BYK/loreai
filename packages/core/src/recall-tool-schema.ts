/**
 * The recall tool as a model sees it. Kept apart from the code that runs it, so
 * that `lore mcp` can describe the tool before it has loaded the engine.
 */
import type { RecallScope } from "./recall";
import {
  MAX_RECALL_BATCH_IDS,
  MAX_RECALL_DETAIL_CHARS,
  MAX_RECALL_ID_CHARS,
  MAX_RECALL_QUERY_CHARS,
} from "./recall-limits";

/** Standard parameter descriptions reused by each host adapter. */
export const RECALL_PARAM_DESCRIPTIONS = {
  query:
    "What to search for — be specific. Include keywords, file names, or concepts.",
  scope:
    "Search scope: 'all' (default) searches everything, 'session' searches current session only, 'project' searches all sessions in this project, 'knowledge' searches only long-term knowledge.",
  id: "Fetch full content using a source-prefixed ID already visible in context or the opaque r: detail ref printed beside a truncated result. A detail ref only works in the project and session that produced it, and expires after 30 minutes or process restart. When id is provided, query is ignored.",
  ids: "Fetch details for up to 8 already-known source IDs in their listed order. Duplicate/alias sources are returned once. Mutually exclusive with id; query is ignored.",
  detailOffset:
    "For a single id detail only: the character offset reported by a truncated prior result. Starts at 0.",
  detailLimit:
    "For a single id detail only: maximum characters to return. Use the default unless a smaller range is sufficient.",
};

export const RECALL_TOOL_NAME = "lore_recall";

export const RECALL_TOOL_SCOPES = [
  "all",
  "session",
  "project",
  "knowledge",
] as const satisfies readonly RecallScope[];

/** Canonical provider-neutral input schema used by gateway and host adapters. */
export const RECALL_TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      maxLength: MAX_RECALL_QUERY_CHARS,
      description: RECALL_PARAM_DESCRIPTIONS.query,
    },
    scope: {
      type: "string",
      enum: RECALL_TOOL_SCOPES,
      description: RECALL_PARAM_DESCRIPTIONS.scope,
    },
    id: {
      type: "string",
      minLength: 1,
      maxLength: MAX_RECALL_ID_CHARS,
      description: RECALL_PARAM_DESCRIPTIONS.id,
    },
    ids: {
      type: "array",
      minItems: 1,
      maxItems: MAX_RECALL_BATCH_IDS,
      items: {
        type: "string",
        minLength: 1,
        maxLength: MAX_RECALL_ID_CHARS,
      },
      description: RECALL_PARAM_DESCRIPTIONS.ids,
    },
    detailOffset: {
      type: "integer",
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: RECALL_PARAM_DESCRIPTIONS.detailOffset,
    },
    detailLimit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_RECALL_DETAIL_CHARS,
      description: RECALL_PARAM_DESCRIPTIONS.detailLimit,
    },
  },
  anyOf: [{ required: ["query"] }, { required: ["id"] }, { required: ["ids"] }],
  additionalProperties: false,
} as const;
