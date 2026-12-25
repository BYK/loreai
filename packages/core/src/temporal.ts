import { createHash } from "node:crypto";
import {
  db,
  ensureProject,
  projectId,
  withSavepoint,
  withSyncApplying,
} from "./db";
import { deleteEmbeddings } from "./db/vec-store";
import { runRelaxedSearch, runRelaxedSearchAsync } from "./search";
import { offloadAllOrTimeout, isReadJobFailure } from "./read-offload";
import { sanitizeSurrogates } from "./markdown";
import * as log from "./log";
import {
  enqueueTemporalEmbedding,
  hasPendingHistoricalTemporalEmbedding,
  hasTemporalEmbedding,
  invalidateTemporalEmbedding,
} from "./temporal-embedding-admission";
import {
  classifyToolError,
  extractFilePaths,
  isVerifierCall,
  MAX_ERROR_MESSAGE_LEN,
} from "./tool-trace";
import type { LoreMessage, LorePart, LoreToolState } from "./types";
import { isTextPart, isReasoningPart, isToolPart } from "./types";
import { estimateTokens } from "./tokenize";
import { currentTenantId } from "./tenant";
import { taskHintExcerpt } from "./task-text";

/**
 * Chunk-boundary terminator inserted between chunks by `partsToText`.
 *
 * `\x1f` is ASCII Unit Separator — a non-word control char that:
 *   - cannot legitimately appear in normal chat or tool content (control
 *     chars are vanishingly rare even in binary file dumps),
 *   - is treated as a token separator by FTS5's `unicode61` tokenizer, so
 *     it has zero effect on BM25 indexing or scoring,
 *   - survives `sanitizeSurrogates()` (which only touches lone UTF-16
 *     surrogates, never ASCII control chars).
 *
 * Placed AFTER the existing `\n` so display tools that split on `\n`
 * still render correctly; the structural parser (in `distillation.ts`)
 * splits on `"\n" + CHUNK_TERMINATOR` for unambiguous chunk recovery.
 *
 * Adopted in F3b. Pre-F3b rows are rewritten in-place by a SQL migration
 * (see `db.ts`); after that migration runs, every `temporal_messages.content`
 * value uses this format consistently.
 */
export const CHUNK_TERMINATOR = "\x1f";

/**
 * Serialize a list of message parts into a single content string for the
 * `temporal_messages.content` column. Chunks are separated by
 * `"\n" + CHUNK_TERMINATOR` so the structural parser can recover chunk
 * boundaries unambiguously regardless of payload contents (including
 * payloads that contain literal `[tool:...]` substrings — e.g. when the
 * agent reads a file that documents this very format).
 *
 * Exported so tests can pin producer/consumer round-trip behavior.
 */
export function partsToText(parts: LorePart[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (isTextPart(part)) chunks.push(part.text);
    else if (isReasoningPart(part) && part.text)
      chunks.push(`[reasoning] ${part.text}`);
    else if (isToolPart(part) && part.state.status === "completed")
      chunks.push(`[tool:${part.tool}] ${part.state.output}`);
  }
  // Sanitize unpaired surrogates from tool outputs and other raw text.
  // Without this, surrogates survive into the DB and later break JSON
  // serialization when included in recall tool responses.
  return sanitizeSurrogates(chunks.join(`\n${CHUNK_TERMINATOR}`));
}

function messageMetadata(info: LoreMessage, parts: LorePart[]): string {
  const meta: Record<string, unknown> = {};
  if (info.role === "user") {
    meta.taskText = taskHintExcerpt(
      parts
        .filter(isTextPart)
        .map((part) => part.text)
        .join("\n"),
      4_096,
    );
    if (info.agent) meta.agent = info.agent;
    if (info.model) meta.model = info.model;
  } else {
    meta.modelID = info.modelID;
    meta.providerID = info.providerID;
    meta.mode = info.mode;
    if (info.gradient) {
      meta.gradient = {
        layer: info.gradient.layer,
        raw_tokens: info.gradient.rawTokens,
        total_tokens: info.gradient.totalTokens,
        distilled_tokens: info.gradient.distilledTokens,
      };
      meta.usage = {
        input: info.tokens.input,
        output: info.tokens.output,
        cache_read: info.tokens.cache.read,
        cache_write: info.tokens.cache.write,
      };
    }
  }
  const tools = parts.filter(isToolPart).map((p) => p.tool);
  if (tools.length) meta.tools = tools;
  return JSON.stringify(meta);
}

const TEMPORAL_ID_PREFIX = "lore_tm_v1_";

// Keep every dynamically-built temporal lookup comfortably below SQLite's
// historical 999-variable ceiling. The current bundled SQLite permits more,
// but the temporal API is also used with restored databases and alternate
// SQLite builds. All callers must use this budget when expanding compatibility
// identities supplied by a provider adapter.
const MAX_TEMPORAL_BIND_PARAMS = 900;
const MESSAGE_ID_LOOKUP_FIXED_PARAMS = 6;

/**
 * Derive the globally unique storage key for a caller-supplied message ID.
 *
 * `source_id` remains the caller's opaque, request-stable identity. The primary
 * key is always a domain-separated hash of its durable owner, so an input that
 * happens to look like a Lore key is still hashed as input and can never be
 * mistaken for a storage key.
 */
function derivedMessageId(
  projectId: string,
  sessionId: string,
  sourceId: string,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "lore-temporal-message-v1",
        currentTenantId(),
        projectId,
        sessionId,
        sourceId,
      ]),
    )
    .digest("base64url");
  return `${TEMPORAL_ID_PREFIX}${digest}`;
}

// Keep the scalar lookup shared with the batch ambiguity fallback. Candidate
// rank is encoded in the query so ordered compatibility IDs do not depend on
// SQLite's query plan when more than one historical row matches.
function messageIDLookup(additionalSourceCount = 0): string {
  const candidates = [
    "(?, NULL, 0, 0)",
    "(?, NULL, 1, 1)",
    "(NULL, ?, 2, 2)",
    ...Array.from(
      { length: additionalSourceCount },
      (_, index) => `(?, NULL, 3, ${index + 3})`,
    ),
  ].join(", ");
  return `WITH candidates(source_id, row_id, kind, rank) AS (VALUES ${candidates})
        SELECT t.id FROM candidates c
        JOIN temporal_messages t ON (
          (c.kind = 0 AND t.source_id = c.source_id)
          OR (c.kind = 1 AND t.source_id = t.id AND t.source_id = c.source_id)
          OR (c.kind = 2 AND t.source_id IS NULL AND t.id = c.row_id)
          OR (c.kind = 3 AND t.source_id = c.source_id)
        )
        JOIN projects p ON p.id = t.project_id
        WHERE t.project_id = ? AND p.tenant_id = ? AND t.session_id = ?
        ORDER BY c.rank, t.id
        LIMIT 1`;
}

function additionalSourceIDs(
  sourceID: string,
  legacySourceID: string | undefined,
  legacySourceIDs: readonly string[] | undefined,
): string[] {
  return [...new Set(legacySourceIDs ?? [])].filter(
    (id) => id.length > 0 && id !== sourceID && id !== legacySourceID,
  );
}

function queryExistingMessageId(
  projectId: string,
  sessionId: string,
  sourceId: string,
  legacySourceId: string | undefined,
  derivedId: string,
  additionalIDs: readonly string[],
): string | undefined {
  // A provider adapter normally contributes only a couple of historical
  // identities, but this is an exported boundary and callers can supply an
  // arbitrary list. Query compatibility IDs in bounded slices instead of
  // interpolating an unbounded number of SQLite placeholders. The slices
  // follow caller order, so the first matching historical ID wins; this makes
  // precedence explicit instead of inheriting the query-plan-dependent choice
  // of an unbounded LIMIT 1 query.
  const maxAdditionalIDs =
    MAX_TEMPORAL_BIND_PARAMS - MESSAGE_ID_LOOKUP_FIXED_PARAMS;
  for (
    let offset = 0;
    offset === 0 || offset < additionalIDs.length;
    offset += maxAdditionalIDs
  ) {
    const ids = additionalIDs.slice(offset, offset + maxAdditionalIDs);
    const existing = db()
      .query(messageIDLookup(ids.length))
      .get(
        sourceId,
        legacySourceId ?? sourceId,
        derivedId,
        ...ids,
        projectId,
        currentTenantId(),
        sessionId,
      ) as { id: string } | null;
    if (existing) return existing.id;
  }
  return undefined;
}

/** Resolve a source ID to an existing legacy/restored row or its v82 key. */
function resolveMessageId(
  projectId: string,
  sessionId: string,
  sourceId: string,
  legacySourceId?: string,
  legacySourceIds?: readonly string[],
): string {
  const derivedId = derivedMessageId(projectId, sessionId, sourceId);
  const additionalIDs = additionalSourceIDs(
    sourceId,
    legacySourceId,
    legacySourceIds,
  );
  return (
    queryExistingMessageId(
      projectId,
      sessionId,
      sourceId,
      legacySourceId,
      derivedId,
      additionalIDs,
    ) ?? derivedId
  );
}

/**
 * Return the recall/storage ID corresponding to a caller-supplied message ID.
 * Existing pre-v82 rows retain their original IDs; new rows use a namespaced ID.
 */
export function storedMessageId(input: {
  projectPath: string;
  sessionID: string;
  sourceID: string;
  /** Pre-v82 gateway source ID, used only to resolve persisted local rows. */
  legacySourceID?: string;
  /** Additional source IDs from older provenance-aware identity algorithms. */
  legacySourceIDs?: readonly string[];
}): string {
  return resolveMessageId(
    ensureProject(input.projectPath),
    input.sessionID,
    input.sourceID,
    input.legacySourceID,
    input.legacySourceIDs,
  );
}

/**
 * Batch the compatibility reads needed for recall placeholders. Source IDs
 * are unique within a request; repeated keys use the last supplied identity.
 * Every generated statement stays below the conservative SQLite bind budget,
 * including when a caller supplies a large historical-identity list. No
 * cache/marker can go stale after restore, migration or project merging.
 */
export function storedMessageIds(input: {
  projectPath: string;
  sessionID: string;
  messages: ReadonlyArray<{
    sourceID: string;
    legacySourceID?: string;
    legacySourceIDs?: readonly string[];
  }>;
  /** Never creates/backfills a project; an absent project returns an empty map. */
  readOnly?: boolean;
}): Map<string, string> {
  const result = new Map<string, string>();
  if (input.messages.length === 0) return result;
  const pid = input.readOnly
    ? projectId(input.projectPath)
    : ensureProject(input.projectPath);
  if (!pid) return result;
  const tenant = currentTenantId();
  const messages = [
    ...new Map(input.messages.map((m) => [m.sourceID, m])).values(),
  ];
  for (let offset = 0; offset < messages.length; offset += 100) {
    const chunk: Array<{
      sourceID: string;
      legacySourceID?: string;
      legacySourceIDs?: readonly string[];
      derivedID: string;
    }> = messages.slice(offset, offset + 100).map((message) => ({
      ...message,
      derivedID: derivedMessageId(pid, input.sessionID, message.sourceID),
    }));
    const sources = [
      ...new Set(
        chunk.flatMap((m) => [
          m.sourceID,
          ...(m.legacySourceID ? [m.legacySourceID] : []),
          ...(m.legacySourceIDs ?? []),
        ]),
      ),
    ];
    const bySource = new Map<string, Set<string>>();
    const legacy = new Map<string, string>();
    const restored = new Set<string>();

    // Materialize PK candidates before filtering NULL source IDs. Otherwise
    // SQLite can scan EVERY restored row in the session once per chunk through
    // idx_temporal_source_identity(project_id, session_id, source_id=NULL).
    // Split by the actual source bind count as well as message count: provider
    // compatibility metadata is normally tiny, but the exported API accepts
    // arbitrary historical identity lists.
    const sourceChunkSize = Math.max(
      1,
      MAX_TEMPORAL_BIND_PARAMS - chunk.length - MESSAGE_ID_LOOKUP_FIXED_PARAMS,
    );
    for (let sourceOffset = 0; sourceOffset < sources.length;) {
      const sourceChunk = sources.slice(
        sourceOffset,
        sourceOffset + sourceChunkSize,
      );
      sourceOffset += sourceChunk.length;
      const rows = db()
        .query(`WITH restored AS MATERIALIZED (
          SELECT id, source_id, project_id, session_id FROM temporal_messages
          WHERE id IN (${chunk.map(() => "?").join(",")})
        )
        SELECT t.id, t.source_id FROM temporal_messages t
        JOIN projects p ON p.id = t.project_id
        WHERE t.project_id = ? AND p.tenant_id = ? AND t.session_id = ?
          AND t.source_id IN (${sourceChunk.map(() => "?").join(",")})
        UNION ALL
        SELECT t.id, t.source_id FROM restored t
        JOIN projects p ON p.id = t.project_id
        WHERE t.project_id = ? AND p.tenant_id = ? AND t.session_id = ?
          AND t.source_id IS NULL`)
        .all(
          ...chunk.map((m) => m.derivedID),
          pid,
          tenant,
          input.sessionID,
          ...sourceChunk,
          pid,
          tenant,
          input.sessionID,
        ) as Array<{ id: string; source_id: string | null }>;
      for (const row of rows) {
        if (row.source_id === null) restored.add(row.id);
        else {
          let ids = bySource.get(row.source_id);
          if (!ids) bySource.set(row.source_id, (ids = new Set()));
          ids.add(row.id);
          if (row.source_id === row.id) legacy.set(row.source_id, row.id);
        }
      }
    }
    const ambiguous: typeof chunk = [];
    for (const message of chunk) {
      const ids = new Set(bySource.get(message.sourceID));
      const old = legacy.get(message.legacySourceID ?? message.sourceID);
      if (old !== undefined) ids.add(old);
      for (const sourceID of message.legacySourceIDs ?? []) {
        for (const id of bySource.get(sourceID) ?? []) ids.add(id);
      }
      if (restored.has(message.derivedID)) ids.add(message.derivedID);
      if (ids.size > 1) ambiguous.push(message);
      else
        result.set(
          message.sourceID,
          ids.values().next().value ?? message.derivedID,
        );
    }
    if (ambiguous.length > 0) {
      // A fixed modern/legacy priority would silently change existing recall
      // IDs. Only genuinely ambiguous rows use the identical scalar subquery.
      // Keep the UNION ALL fast path for ordinary inputs, but split it by its
      // actual bind count and fall back to the chunked scalar helper for a
      // single message whose compatibility list is itself oversized.
      let fallback: Array<{
        message: (typeof ambiguous)[number];
        additionalIDs: string[];
      }> = [];
      let fallbackBindCount = 0;
      const flushFallback = () => {
        if (fallback.length === 0) return;
        const matches = db()
          .query(
            fallback
              .map(
                ({ additionalIDs }) =>
                  `SELECT ? AS source_id, (${messageIDLookup(additionalIDs.length)}) AS id`,
              )
              .join(" UNION ALL "),
          )
          .all(
            ...fallback.flatMap(({ message, additionalIDs }) => [
              message.sourceID,
              message.sourceID,
              message.legacySourceID ?? message.sourceID,
              message.derivedID,
              ...additionalIDs,
              pid,
              tenant,
              input.sessionID,
            ]),
          ) as Array<{ source_id: string; id: string | null }>;
        for (const match of matches)
          result.set(
            match.source_id,
            match.id ?? derivedMessageId(pid, input.sessionID, match.source_id),
          );
        fallback = [];
        fallbackBindCount = 0;
      };

      for (const message of ambiguous) {
        const additionalIDs = additionalSourceIDs(
          message.sourceID,
          message.legacySourceID,
          message.legacySourceIDs,
        );
        // One projected source_id plus the six scalar lookup parameters.
        const bindCount =
          1 + MESSAGE_ID_LOOKUP_FIXED_PARAMS + additionalIDs.length;
        if (bindCount > MAX_TEMPORAL_BIND_PARAMS) {
          flushFallback();
          result.set(
            message.sourceID,
            queryExistingMessageId(
              pid,
              input.sessionID,
              message.sourceID,
              message.legacySourceID,
              message.derivedID,
              additionalIDs,
            ) ?? message.derivedID,
          );
          continue;
        }
        if (
          fallback.length > 0 &&
          fallbackBindCount + bindCount > MAX_TEMPORAL_BIND_PARAMS
        )
          flushFallback();
        fallback.push({ message, additionalIDs });
        fallbackBindCount += bindCount;
      }
      flushFallback();
    }
  }
  return result;
}

/** Read-only variant for no-store paths; never creates or backfills a project. */
export function storedMessageIdIfProjectExists(input: {
  projectPath: string;
  sessionID: string;
  sourceID: string;
  legacySourceID?: string;
  legacySourceIDs?: readonly string[];
}): string | undefined {
  const pid = projectId(input.projectPath);
  if (!pid) return undefined;
  return resolveMessageId(
    pid,
    input.sessionID,
    input.sourceID,
    input.legacySourceID,
    input.legacySourceIDs,
  );
}

export function store(input: {
  projectPath: string;
  info: LoreMessage;
  parts: LorePart[];
  legacySourceID?: string;
  legacySourceIDs?: readonly string[];
  /** When to embed the message, if at all. Defaults to `"live"`. */
  embedding?: "live" | "backfill" | "none";
}): string | undefined {
  const pid = ensureProject(input.projectPath);
  const content = partsToText(input.parts);
  if (!content.trim()) return;
  const enqueue = (id: string): void => {
    const priority = input.embedding ?? "live";
    if (priority !== "none") enqueueTemporalEmbedding(id, content, priority);
  };

  const storageId = resolveMessageId(
    pid,
    input.info.sessionID,
    input.info.id,
    input.legacySourceID,
    input.legacySourceIDs,
  );
  withSavepoint("store_temporal_message", () => {
    const existing = db()
      .query(
        "SELECT content FROM temporal_messages WHERE id = ? AND project_id = ? AND session_id = ?",
      )
      .get(storageId, pid, input.info.sessionID) as { content: string } | null;
    if (existing) {
      db()
        .query(
          `UPDATE temporal_messages
            SET content = ?, tokens = ?, metadata = ?,
                source_id = ?
          WHERE id = ? AND project_id = ? AND session_id = ?`,
        )
        .run(
          content,
          estimateTokens(content),
          messageMetadata(input.info, input.parts),
          input.info.id,
          storageId,
          pid,
          input.info.sessionID,
        );
      if (existing.content !== content) {
        invalidateTemporalEmbedding(storageId);
        enqueue(storageId);
        // A user-message edit can change the session's derived title — drop
        // its cached session_meta row so the next list re-derives (#1921).
        if (input.info.role === "user") {
          db()
            .query(
              "DELETE FROM session_meta WHERE project_id = ? AND session_id = ?",
            )
            .run(pid, input.info.sessionID);
        }
      } else if (
        !hasTemporalEmbedding(storageId) ||
        hasPendingHistoricalTemporalEmbedding(storageId, pid)
      ) {
        enqueue(storageId);
      }
      return;
    }

    db()
      .query(
        `INSERT INTO temporal_messages (id, source_id, project_id, session_id, role, content, tokens, distilled, created_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        storageId,
        input.info.id,
        pid,
        input.info.sessionID,
        input.info.role,
        content,
        estimateTokens(content),
        input.info.time.created,
        messageMetadata(input.info, input.parts),
      );
    enqueue(storageId);
  });
  return storageId;
}

/**
 * Record structured tool-call metadata into the `tool_calls` table.
 *
 * A tool call spans two messages in the Anthropic protocol:
 *   - the assistant's `tool_use` part carries the tool NAME (state typically
 *     `pending` at this point — the result hasn't arrived yet);
 *   - the following turn's user message carries a `tool: "result"` part
 *     (state `completed` or `error`, after the gateway adapter resolves it)
 *     with the OUTCOME, keyed by the same `callID`.
 *
 * Both phases correlate on `(project_id, session_id, call_id)`: the tool_use
 * seeds the name + `pending`; the result updates status/error/duration in place.
 * The result branch deliberately does NOT overwrite the recorded tool name with
 * the synthetic `"result"` (it preserves the seeded name).
 *
 * This is a SEPARATE function from `store()` because `store()` early-returns on
 * empty `partsToText()` content and `partsToText()` drops error-state tools —
 * so failures would otherwise be invisible.
 *
 * Idempotent on re-store (retries / stream re-delivery) via the UPSERT.
 */
export function recordToolCalls(input: {
  projectPath: string;
  info: LoreMessage;
  parts: LorePart[];
  legacySourceID?: string;
  legacySourceIDs?: readonly string[];
}): void {
  const toolParts = input.parts.filter(isToolPart);
  if (!toolParts.length) return;

  const pid = ensureProject(input.projectPath);
  const createdAt = input.info.time.created;
  const messageId = resolveMessageId(
    pid,
    input.info.sessionID,
    input.info.id,
    input.legacySourceID,
    input.legacySourceIDs,
  );

  // Split into the two phases up front so the seed (tool_use) phase can be
  // flattened into ONE multi-row upsert instead of one INSERT per part. The
  // per-part loop was flagged as an N+1 (LOREAI-GATEWAY-3G, #1178): each tool_use
  // part emitted its own db.query.run span. tool_result parts stay per-part
  // UPDATEs — each carries distinct outcome values keyed by its own call_id, so
  // batching them buys little and complicates the INSERT-vs-UPDATE branching.
  //
  // INVARIANT the phase-split relies on: a single `parts` array never contains a
  // tool_result AND the tool_use seed for the SAME call_id. tool_use blocks land
  // only on assistant messages; tool_result blocks only on user messages (see
  // contentBlockToPart), and each caller passes exactly one message's parts. So
  // reordering "all seeds, then all results" can never move a result ahead of
  // its own seed — the outcome is identical to the old in-order loop. If a future
  // caller ever passes a mixed array, restore in-order processing.
  const seeds = toolParts.filter((p) => p.tool !== "result");
  const resultParts = toolParts.filter((p) => p.tool === "result");

  // Phase A: assistant tool_use parts — seed name + status in a single
  // multi-row INSERT (chunked). May already be resolved (e.g. host delivers
  // completed state directly). On conflict, only overwrite outcome fields when
  // the existing row is still `pending` — never revert a resolved row back to
  // pending on a re-seed (retry / re-delivery). SQLite applies the VALUES rows
  // in order and fires ON CONFLICT row-by-row, so a duplicate call_id within one
  // batch resolves identically to the old sequential loop.
  if (seeds.length) {
    const COLS_PER_ROW = 12;
    // Chunk the multi-row INSERT so a pathological batch can never exceed
    // SQLite's bound-variable ceiling. We use the conservative ~900-param budget
    // from the #796 chunking convention in db.ts (portable across SQLite builds,
    // whose historical minimum ceiling is 999) — well under the ≥3.32 default of
    // 32766. 75 rows × 12 cols = 900 params. A real turn has far fewer tool_use
    // parts; this only matters for a pathological batch.
    const CHUNK = Math.floor(900 / COLS_PER_ROW); // 75
    const rowSql = `(${Array.from({ length: COLS_PER_ROW }, () => "?").join(", ")})`;
    for (let i = 0; i < seeds.length; i += CHUNK) {
      const batch = seeds.slice(i, i + CHUNK);
      const seedStmt = db().query(
        `INSERT INTO tool_calls
           (call_id, message_id, project_id, session_id, tool, status, error_type, error_message, duration_ms, created_at, verifier, input_paths_json)
         VALUES ${Array.from({ length: batch.length }, () => rowSql).join(", ")}
         ON CONFLICT(project_id, session_id, call_id) DO UPDATE SET
           status = CASE WHEN tool_calls.status = 'pending' THEN excluded.status ELSE tool_calls.status END,
           error_type = CASE WHEN tool_calls.status = 'pending' THEN excluded.error_type ELSE tool_calls.error_type END,
           error_message = CASE WHEN tool_calls.status = 'pending' THEN excluded.error_message ELSE tool_calls.error_message END,
           duration_ms = COALESCE(excluded.duration_ms, tool_calls.duration_ms),
           -- verifier is derived from the tool_use input (stable across re-seeds);
           -- keep the first non-null classification.
           verifier = COALESCE(tool_calls.verifier, excluded.verifier),
           -- input_paths_json is likewise derived from the (stable) tool_use
           -- input (file paths extracted from object/JSON/plaintext/bash shapes);
           -- keep the first non-null value so a re-seed never clobbers it. The
           -- column is a JSON-encoded string[] (see #1424 / v76) so D2c PR-2 can
           -- union the session's touched files without re-parsing.
           input_paths_json = COALESCE(tool_calls.input_paths_json, excluded.input_paths_json)`,
      );
      const params: Array<string | number | null> = [];
      for (const p of batch) {
        const outcome = toolOutcome(p.tool, p.state);
        const paths = extractFilePaths(p.state.input);
        const inputPathsJson = paths.length > 0 ? JSON.stringify(paths) : null;
        params.push(
          p.callID,
          messageId,
          pid,
          input.info.sessionID,
          p.tool,
          outcome.status,
          outcome.errorType,
          outcome.errorMessage,
          outcome.duration,
          createdAt,
          isVerifierCall(p.state.input) ? 1 : 0,
          inputPathsJson,
        );
      }
      seedStmt.run(...params);
    }
  }

  // Phase B: user tool_result parts — update only the call owned by this
  // project/session, preserving the previously-seeded tool name and message_id.
  if (resultParts.length) {
    const updateStmt = db().query(
      `UPDATE tool_calls
         SET status = ?, error_type = ?, error_message = ?, duration_ms = ?
       WHERE project_id = ? AND session_id = ? AND call_id = ?`,
    );
    for (const p of resultParts) {
      const outcome = toolOutcome(p.tool, p.state);
      updateStmt.run(
        outcome.status,
        outcome.errorType,
        outcome.errorMessage,
        outcome.duration,
        pid,
        input.info.sessionID,
        p.callID,
      );
    }
  }
}

/** Derive structured outcome fields from a tool part's state. */
function toolOutcome(
  tool: string,
  st: LoreToolState,
): {
  status: string;
  errorType: string | null;
  errorMessage: string | null;
  duration: number | null;
} {
  let errorType: string | null = null;
  let errorMessage: string | null = null;
  let duration: number | null = null;

  if (st.status === "error") {
    const raw = st.error ?? "";
    errorMessage = raw ? raw.slice(0, MAX_ERROR_MESSAGE_LEN) : null;
    errorType = classifyToolError(tool, raw);
  }
  if (
    (st.status === "completed" || st.status === "error") &&
    typeof st.time?.end === "number" &&
    st.time.end > st.time.start
  ) {
    // Only record a real duration. Some hosts (e.g. the gateway adapter) set
    // start === end as a placeholder — store NULL rather than a fake 0 so
    // aggregations aren't polluted with meaningless zeros.
    duration = st.time.end - st.time.start;
  }
  return { status: st.status, errorType, errorMessage, duration };
}

export type TemporalMessage = {
  id: string;
  source_id?: string | null;
  project_id: string;
  session_id: string;
  role: string;
  content: string;
  tokens: number;
  distilled: number;
  created_at: number;
  metadata: string;
};

export function undistilled(
  projectPath: string,
  sessionID?: string,
): TemporalMessage[] {
  const pid = ensureProject(projectPath);
  const query = sessionID
    ? "SELECT * FROM temporal_messages WHERE project_id = ? AND session_id = ? AND distilled = 0 ORDER BY created_at ASC"
    : "SELECT * FROM temporal_messages WHERE project_id = ? AND distilled = 0 ORDER BY created_at ASC";
  const params = sessionID ? [pid, sessionID] : [pid];
  return db()
    .query(query)
    .all(...params) as TemporalMessage[];
}

export function bySession(
  projectPath: string,
  sessionID: string,
): TemporalMessage[] {
  const pid = ensureProject(projectPath);
  return db()
    .query(
      "SELECT * FROM temporal_messages WHERE project_id = ? AND session_id = ? ORDER BY created_at ASC",
    )
    .all(pid, sessionID) as TemporalMessage[];
}

/** Per-session aggregate used by historical cost estimation. */
export type SessionTokenAggregate = {
  session_id: string;
  /** Sum of `tokens` across all messages in the session. */
  total_tokens: number;
  /** Metadata of the earliest assistant message (for model detection), or null. */
  first_assistant_metadata: string | null;
};

/**
 * Aggregate per-session token sums and first-assistant metadata for a project
 * in two grouped queries (instead of one `SELECT *` per session).
 *
 * Optionally restricts to sessions whose messages were created on/after
 * `sinceMs` (scope-limiting for historical cost scans). Note the token sum is
 * computed over the same window, which matches the historical scan's intent of
 * only attributing recent activity.
 */
export function aggregateTokensBySession(
  projectPath: string,
  opts?: { sinceMs?: number },
): Map<string, SessionTokenAggregate> {
  const pid = ensureProject(projectPath);
  const sinceMs = opts?.sinceMs ?? 0;

  const result = new Map<string, SessionTokenAggregate>();

  // 1. Token sums per session.
  const tokenRows = db()
    .query(
      `SELECT session_id, SUM(tokens) as total_tokens
       FROM temporal_messages
       WHERE project_id = ? AND created_at >= ?
       GROUP BY session_id`,
    )
    .all(pid, sinceMs) as Array<{ session_id: string; total_tokens: number }>;
  for (const row of tokenRows) {
    result.set(row.session_id, {
      session_id: row.session_id,
      total_tokens: row.total_tokens ?? 0,
      first_assistant_metadata: null,
    });
  }

  // 2. Earliest assistant message metadata per session (for model detection).
  //    Uses a JOIN on a pre-grouped MIN subquery instead of a correlated
  //    subquery — the correlated form is O(N²) on large tables (178K+ rows
  //    causes multi-second hangs even with a project_id filter).
  const metaRows = db()
    .query(
      `SELECT t.session_id, t.metadata
       FROM temporal_messages t
       JOIN (
         SELECT session_id, MIN(created_at) AS min_at
         FROM temporal_messages
         WHERE project_id = ? AND role = 'assistant' AND created_at >= ?
         GROUP BY session_id
       ) m ON m.session_id = t.session_id AND t.created_at = m.min_at
       WHERE t.project_id = ? AND t.role = 'assistant'
       GROUP BY t.session_id`,
    )
    .all(pid, sinceMs, pid) as Array<{
    session_id: string;
    metadata: string;
  }>;
  for (const row of metaRows) {
    const existing = result.get(row.session_id);
    if (existing) {
      existing.first_assistant_metadata = row.metadata;
    } else {
      result.set(row.session_id, {
        session_id: row.session_id,
        total_tokens: 0,
        first_assistant_metadata: row.metadata,
      });
    }
  }

  return result;
}

/**
 * Aggregate per-session token sums and first-assistant metadata across ALL
 * projects in two grouped queries (instead of P per-project calls).
 * Used by historical cost estimation to replace the per-project loop.
 *
 * INVARIANT: session_id is globally unique (generateSessionID uses 8 random
 * bytes + timestamp). If this ever changes, GROUP BY must include project_id.
 */
export function aggregateTokensBySessionAll(opts?: {
  sinceMs?: number;
}): Map<string, SessionTokenAggregate> {
  const sinceMs = opts?.sinceMs ?? 0;
  const result = new Map<string, SessionTokenAggregate>();

  // 1. Token sums per session (all projects).
  const tokenRows = db()
    .query(
      `SELECT session_id, SUM(tokens) as total_tokens
       FROM temporal_messages
       WHERE created_at >= ?
       GROUP BY session_id`,
    )
    .all(sinceMs) as Array<{ session_id: string; total_tokens: number }>;
  for (const row of tokenRows) {
    result.set(row.session_id, {
      session_id: row.session_id,
      total_tokens: row.total_tokens ?? 0,
      first_assistant_metadata: null,
    });
  }

  // 2. Earliest assistant message metadata per session (for model detection).
  //    Uses a JOIN on a pre-grouped MIN subquery instead of a correlated
  //    subquery — the correlated form is O(N²) on large tables (178K+ rows).
  const metaRows = db()
    .query(
      `SELECT t.session_id, t.metadata
       FROM temporal_messages t
       JOIN (
         SELECT session_id, MIN(created_at) AS min_at
         FROM temporal_messages
         WHERE role = 'assistant' AND created_at >= ?
         GROUP BY session_id
       ) m ON m.session_id = t.session_id AND t.created_at = m.min_at
       WHERE t.role = 'assistant'
       GROUP BY t.session_id`,
    )
    .all(sinceMs) as Array<{
    session_id: string;
    metadata: string;
  }>;
  for (const row of metaRows) {
    const existing = result.get(row.session_id);
    if (existing) {
      existing.first_assistant_metadata = row.metadata;
    } else {
      result.set(row.session_id, {
        session_id: row.session_id,
        total_tokens: 0,
        first_assistant_metadata: row.metadata,
      });
    }
  }

  return result;
}

export function markDistilled(ids: string[]) {
  if (!ids.length) return;
  const placeholders = ids.map(() => "?").join(",");
  db()
    .query(
      `UPDATE temporal_messages SET distilled = 1
        WHERE id IN (${placeholders})
          AND project_id IN (SELECT id FROM projects WHERE tenant_id = ?)`,
    )
    .run(...ids, currentTenantId());
}

// Searches all temporal messages (including distilled). Distilled messages
// are kept in BM25 search because distillation may compress away specific
// identifiers (branch names, file paths, test counts) that keyword search
// needs to find. RRF handles deduplication via separate key prefixes.
// LIKE-based fallback for when FTS5 fails unexpectedly.
function searchLike(input: {
  pid: string;
  query: string;
  sessionID?: string;
  limit: number;
}): TemporalMessage[] {
  const terms = input.query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2);
  if (!terms.length) return [];
  const conditions = terms.map(() => "LOWER(content) LIKE ?").join(" AND ");
  const likeParams = terms.map((t) => `%${t}%`);
  const query = input.sessionID
    ? `SELECT * FROM temporal_messages WHERE project_id = ? AND session_id = ? AND ${conditions} ORDER BY created_at DESC LIMIT ?`
    : `SELECT * FROM temporal_messages WHERE project_id = ? AND ${conditions} ORDER BY created_at DESC LIMIT ?`;
  const params = input.sessionID
    ? [input.pid, input.sessionID, ...likeParams, input.limit]
    : [input.pid, ...likeParams, input.limit];
  return db()
    .query(query)
    .all(...params) as TemporalMessage[];
}

export function search(input: {
  projectPath: string;
  query: string;
  sessionID?: string;
  limit?: number;
}): TemporalMessage[] {
  const pid = ensureProject(input.projectPath);
  const limit = input.limit ?? 20;

  const ftsSQL = input.sessionID
    ? `SELECT m.* FROM temporal_fts f
       CROSS JOIN temporal_messages m ON m.rowid = f.rowid
       WHERE f.content MATCH ? AND m.project_id = ? AND m.session_id = ?
       ORDER BY rank LIMIT ?`
    : `SELECT m.* FROM temporal_fts f
       CROSS JOIN temporal_messages m ON m.rowid = f.rowid
       WHERE f.content MATCH ? AND m.project_id = ?
       ORDER BY rank LIMIT ?`;

  try {
    return runRelaxedSearch(input.query, (matchExpr) => {
      const params = input.sessionID
        ? [matchExpr, pid, input.sessionID, limit]
        : [matchExpr, pid, limit];
      return db()
        .query(ftsSQL)
        .all(...params) as TemporalMessage[];
    });
  } catch {
    // FTS5 still choked (edge case) — fall back to LIKE search
    return searchLike({
      pid,
      query: input.query,
      sessionID: input.sessionID,
      limit,
    });
  }
}

/** Prefix of the `source_id` of messages that come from session files. */
export const SESSION_FILE_SOURCE = "file:";

export type ScoredTemporalMessage = TemporalMessage & { rank: number };

/**
 * Search with BM25 scores included. Returns results with raw FTS5 rank values
 * for use in cross-source score fusion (RRF).
 */
export async function searchScored(input: {
  projectPath: string;
  query: string;
  sessionID?: string;
  limit?: number;
  /** IDF weights from `termIDF()` — when provided, the relaxed cascade
   *  drops common terms first instead of short ones. */
  termWeights?: Map<string, number>;
  /** Sessions the caller already has in context. */
  excludeSessionIDs?: readonly string[];
}): Promise<ScoredTemporalMessage[]> {
  const pid = ensureProject(input.projectPath);
  const limit = input.limit ?? 20;
  // The files of resumed and forked sessions repeat what was said before.
  const candidates = limit * 3;
  const excluded = input.excludeSessionIDs ?? [];
  const notExcluded = excluded.length
    ? `AND m.session_id NOT IN (${excluded.map(() => "?").join(", ")})`
    : "";

  // Lean column list (NOT `m.*`): the `embedding` BLOB must never cross the
  // read-worker boundary (read-job contract in read-job.ts), and selecting it
  // is pure waste even in-process — `ScoredTemporalMessage` has no embedding
  // field. Mirrors the hydration SELECT in recall.ts.
  const ftsSQL = input.sessionID
    ? `SELECT m.id, m.source_id, m.project_id, m.session_id, m.role, m.content, m.tokens,
               m.distilled, m.created_at, m.metadata, rank
       FROM temporal_fts f
       CROSS JOIN temporal_messages m ON m.rowid = f.rowid
       WHERE f.content MATCH ? AND m.project_id = ? AND m.session_id = ?
       ORDER BY rank LIMIT ?`
    : `SELECT m.id, m.source_id, m.project_id, m.session_id, m.role, m.content, m.tokens,
               m.distilled, m.created_at, m.metadata, rank
       FROM temporal_fts f
       CROSS JOIN temporal_messages m ON m.rowid = f.rowid
       WHERE f.content MATCH ? AND m.project_id = ? ${notExcluded}
       ORDER BY rank LIMIT ?`;

  try {
    return await runRelaxedSearchAsync(
      input.query,
      async (matchExpr) => {
        const params = input.sessionID
          ? [matchExpr, pid, input.sessionID, candidates]
          : [matchExpr, pid, ...excluded, candidates];
        // Staleness-tolerant FTS scan over the largest table (temporal_messages)
        // — the real 3.5–7.5s main-thread blocker (#966 B). Offload it; a worker
        // timeout aborts the cascade (null) instead of re-blocking the loop.
        const rows = await offloadAllOrTimeout(ftsSQL, params);
        if (isReadJobFailure(rows)) return null;
        const seen = new Set<string>();
        return (rows as ScoredTemporalMessage[])
          .filter(
            ({ source_id, content }) =>
              !source_id?.startsWith(SESSION_FILE_SOURCE) ||
              (!seen.has(content) && seen.add(content)),
          )
          .slice(0, limit);
      },
      input.termWeights,
    );
  } catch {
    return [];
  }
}

/**
 * Normalized variance of relative-existence weights over message timestamps.
 *
 * Measures temporal attention imbalance: 0 means timestamps are evenly
 * distributed (uniform attention), 1 means a single distant timestamp
 * dominates (attention stuck in the past). Useful as a lightweight
 * signal for distillation segmentation, recall time-biasing, and
 * idle-resume awareness.
 *
 * Only meaningful for n ≥ 2. Returns 0 for 0 or 1 timestamps.
 *
 * Based on the "Temporal Clustering via Relative Existence" heuristic
 * from D7x7z49/llm-context-idea.
 */
export function temporalCnorm(
  timestamps: number[],
  now: number = Date.now(),
): number {
  const n = timestamps.length;
  if (n < 2) return 0;

  // Existence durations: how long each piece has existed
  const durations = timestamps.map((t) => now - t);
  const totalDuration = durations.reduce((a, b) => a + b, 0);
  if (totalDuration <= 0) return 0;

  // Relative existence weights (positive, sum to 1)
  const weights = durations.map((d) => d / totalDuration);

  // Normalized variance: Var(w) / Var_max
  // Var(w) = (1/n) * Σ(w_i - 1/n)²
  // Var_max = (n-1) / n²  (when one weight = 1, rest = 0)
  const uniform = 1 / n;
  const variance = weights.reduce((sum, w) => sum + (w - uniform) ** 2, 0) / n;
  const maxVariance = (n - 1) / (n * n);
  return maxVariance === 0 ? 0 : variance / maxVariance;
}

export function count(projectPath: string, sessionID?: string): number {
  const pid = ensureProject(projectPath);
  const query = sessionID
    ? "SELECT COUNT(*) as count FROM temporal_messages WHERE project_id = ? AND session_id = ?"
    : "SELECT COUNT(*) as count FROM temporal_messages WHERE project_id = ?";
  const params = sessionID ? [pid, sessionID] : [pid];
  return (
    db()
      .query(query)
      .get(...params) as { count: number }
  ).count;
}

/** Quick existence check — true if any temporal messages exist for this session. */
export function hasMessages(projectPath: string, sessionID: string): boolean {
  const pid = ensureProject(projectPath);
  return !!db()
    .query(
      "SELECT 1 FROM temporal_messages WHERE project_id = ? AND session_id = ? LIMIT 1",
    )
    .get(pid, sessionID);
}

export function undistilledCount(
  projectPath: string,
  sessionID?: string,
): number {
  const pid = ensureProject(projectPath);
  const query = sessionID
    ? "SELECT COUNT(*) as count FROM temporal_messages WHERE project_id = ? AND session_id = ? AND distilled = 0"
    : "SELECT COUNT(*) as count FROM temporal_messages WHERE project_id = ? AND distilled = 0";
  const params = sessionID ? [pid, sessionID] : [pid];
  return (
    db()
      .query(query)
      .get(...params) as { count: number }
  ).count;
}

/** Sum of estimated tokens across undistilled messages for a project/session. */
export function undistilledTokens(
  projectPath: string,
  sessionID?: string,
): number {
  const pid = ensureProject(projectPath);
  const query = sessionID
    ? "SELECT COALESCE(SUM(tokens), 0) as total FROM temporal_messages WHERE project_id = ? AND session_id = ? AND distilled = 0"
    : "SELECT COALESCE(SUM(tokens), 0) as total FROM temporal_messages WHERE project_id = ? AND distilled = 0";
  const params = sessionID ? [pid, sessionID] : [pid];
  return (
    db()
      .query(query)
      .get(...params) as { total: number }
  ).total;
}

export type PruneResult = {
  /** Rows deleted by the TTL pass (distilled=1 AND older than retention period). */
  ttlDeleted: number;
  /** Rows deleted by the size-cap pass (distilled=1, oldest-first, to get under maxStorage). */
  capDeleted: number;
};

/**
 * Prune temporal messages for a project using a two-pass Hybrid C strategy:
 *
 * Pass 1 — TTL: delete messages where distilled=1 AND created_at is older than
 * retentionDays. This covers normal operation — both distillation and curation
 * have had ample time to process anything that old.
 *
 * Pass 2 — Size cap: if total temporal storage for the project still exceeds
 * maxStorageMB, delete the oldest distilled=1 messages (regardless of age)
 * until under the cap.
 *
 * Invariant: undistilled messages (distilled=0) are NEVER deleted by either pass.
 *
 * Resilience (#1001): the active `db()` connection is reset/rebuilt several
 * times per process run (overflow-recovery / split / magnet maintenance) and an
 * idle prune can race that window, observing a connection where a table is
 * momentarily absent (`SQLiteError: no such table: distillations`). The
 * connection/project setup and each pass are therefore wrapped so a
 * *missing-object* error is a no-op for that tick (the next idle tick reruns it)
 * instead of aborting the remaining passes. Any other error still propagates to
 * the caller. A *persistent* run of such skips (>= MISSING_OBJECT_ESCALATE_TICKS
 * consecutive ticks) escalates from info to warn, since a sustained miss points
 * at a real schema problem rather than a transient swap. Root-causing/serializing
 * the swap itself and recovering missing base tables are tracked follow-ups.
 */
/**
 * Clear sync_state for locally-pruned Pro-backup rows (#826/D). The prune is
 * sync-INVISIBLE: the remote backup is bounded by the server reaper + per-scope
 * quota, NOT by local residency, so a pruned row must never tombstone the remote
 * (reconcile also skips these append-only tables). Dropping the now-dead sync_state
 * keeps it from growing unbounded as messages are pruned over a device's lifetime.
 * Harmless when sync is off (no rows) or the table is un-synced (basic tier).
 */
function clearPrunedSyncState(
  database: ReturnType<typeof db>,
  table: string,
  ids: string[],
): void {
  if (ids.length === 0) return;
  const ph = ids.map(() => "?").join(",");
  database
    .query(
      `DELETE FROM sync_state WHERE tenant_id = '' AND table_name = ? AND row_id IN (${ph})`,
    )
    .run(table, ...ids);
}

export function prune(input: {
  projectPath: string;
  retentionDays: number;
  maxStorageMB: number;
  /** Idle maintenance runs this pass only after its off-thread size probe. */
  skipSizeCap?: boolean;
  /** Idle maintenance uses this to retry a pass skipped during DB replacement. */
  onMissingObject?: () => void;
}): PruneResult {
  // Resolving the connection and project row can itself race the swap window
  // (e.g. `no such table: projects` from ensureProject's lookup); treat that the
  // same as a per-pass miss — skip this tick and let the next one retry (#1001).
  let database: ReturnType<typeof db>;
  let pid: string;
  try {
    database = db();
    pid = ensureProject(input.projectPath);
  } catch (e) {
    if (!isMissingObjectError(e)) throw e;
    input.onMissingObject?.();
    log.info(
      "temporal.prune setup (db/ensureProject) skipped — object missing during db maintenance window (transient):",
      e,
    );
    noteMissingObjectTick();
    return { ttlDeleted: 0, capDeleted: 0 };
  }
  const cutoff = Date.now() - input.retentionDays * 24 * 60 * 60 * 1000;
  // Tracks whether any pass skipped on a missing object this tick, so a sustained
  // run of skips can escalate from info to warn (see noteMissingObjectTick).
  let sawMissingObject = false;

  // Pass 1: TTL — delete distilled messages older than the retention window.
  // Note: result.changes is inflated by FTS trigger side-effects, so we count
  // eligible rows before deletion to get the accurate number deleted.
  let ttlDeleted = 0;
  try {
    // Select the ids first (instead of a bare COUNT) so we can also drop the
    // messages' vec0 chunks: in vec0 mode the vectors live in the separate
    // `temporal_vec` virtual table, so the base-row DELETE below leaves them
    // dangling. `deleteEmbeddings` is a no-op in blob mode and when the list is
    // empty. (The startup `gcVec0DanglingRows` sweep remains the catch-all
    // backstop for orphans from other paths / a crash mid-delete.)
    // COALESCE(restored_at, created_at) (#826/D): a restored/pulled message keeps its
    // origin created_at for ordering/recall but ages out on its LOCAL residency clock,
    // so it survives a full retention window instead of being evicted immediately for
    // its old origin created_at (B3). restored_at is NULL for native rows (created_at).
    const ttlIds = (
      database
        .query(
          "SELECT id FROM temporal_messages WHERE project_id = ? AND distilled = 1 AND COALESCE(restored_at, created_at) < ?",
        )
        .all(pid, cutoff) as { id: string }[]
    ).map((r) => r.id);
    if (ttlIds.length > 0) {
      // Capture-suppressed (#826/D): defense-in-depth so a future sync DELETE
      // trigger can't tombstone the remote backup; also drops the dead sync_state.
      withSyncApplying(() => {
        database
          .query(
            "DELETE FROM temporal_messages WHERE project_id = ? AND distilled = 1 AND COALESCE(restored_at, created_at) < ?",
          )
          .run(pid, cutoff);
        clearPrunedSyncState(database, "temporal_messages", ttlIds);
      });
      deleteEmbeddings(database, "temporal", ttlIds);
    }
    ttlDeleted = ttlIds.length;
  } catch (e) {
    if (!isMissingObjectError(e)) throw e;
    sawMissingObject = true;
    log.info(
      "temporal.prune Pass 1 (TTL) skipped — object missing during db maintenance window (transient):",
      e,
    );
  }

  // Pass 2: Size cap — check if total storage for this project exceeds the
  // limit and if so, evict the oldest distilled messages until under the cap.
  let capDeleted = 0;
  try {
    if (!input.skipSizeCap) {
      const maxBytes = input.maxStorageMB * 1024 * 1024;
      const totalBytes =
        (
          database
            .query(
              "SELECT SUM(LENGTH(content)) as b FROM temporal_messages WHERE project_id = ?",
            )
            .get(pid) as { b: number | null }
        ).b ?? 0;

      if (totalBytes > maxBytes) {
        // Collect oldest distilled messages until we've accounted for enough bytes
        // to drop below the cap. Delete them in a single batch.
        const candidates = database
          .query(
            // Evict by LOCAL residency (COALESCE(restored_at, created_at)) so a freshly
            // restored message isn't the first evicted for its old origin created_at (#826/D).
            "SELECT id, LENGTH(content) as size FROM temporal_messages WHERE project_id = ? AND distilled = 1 ORDER BY COALESCE(restored_at, created_at) ASC",
          )
          .all(pid) as { id: string; size: number }[];

        const toDelete: string[] = [];
        let freed = 0;
        const excess = totalBytes - maxBytes;
        for (const row of candidates) {
          if (freed >= excess) break;
          toDelete.push(row.id);
          freed += row.size;
        }

        if (toDelete.length) {
          const placeholders = toDelete.map(() => "?").join(",");
          withSyncApplying(() => {
            database
              .query(
                `DELETE FROM temporal_messages WHERE id IN (${placeholders})`,
              )
              .run(...toDelete);
            clearPrunedSyncState(database, "temporal_messages", toDelete);
          });
          // Drop the evicted messages' vec0 chunks too (see Pass 1 rationale).
          deleteEmbeddings(database, "temporal", toDelete);
          // toDelete.length is the accurate count — result.changes is inflated by FTS triggers.
          capDeleted = toDelete.length;
        }
      }
    }
  } catch (e) {
    if (!isMissingObjectError(e)) throw e;
    sawMissingObject = true;
    log.info(
      "temporal.prune Pass 2 (size cap) skipped — object missing during db maintenance window (transient):",
      e,
    );
  }

  // Pass 3: Prune archived distillations older than the retention window.
  // Archived gen-0 distillations are kept for recall search but don't need
  // to live forever — they follow the same retention policy as temporal messages.
  try {
    // Select ids first so the matching `distillation_vec` chunks can be dropped
    // alongside the base rows (same vec0-orphan reasoning as Pass 1).
    const archivedIds = (
      database
        .query(
          "SELECT id FROM distillations WHERE project_id = ? AND archived = 1 AND created_at < ?",
        )
        .all(pid, cutoff) as { id: string }[]
    ).map((r) => r.id);
    if (archivedIds.length > 0) {
      withSyncApplying(() => {
        database
          .query(
            "DELETE FROM distillations WHERE project_id = ? AND archived = 1 AND created_at < ?",
          )
          .run(pid, cutoff);
        clearPrunedSyncState(database, "distillations", archivedIds);
      });
      deleteEmbeddings(database, "distillations", archivedIds);
    }
  } catch (e) {
    if (!isMissingObjectError(e)) throw e;
    sawMissingObject = true;
    log.info(
      "temporal.prune Pass 3 (archived distillations) skipped — object missing during db maintenance window (transient):",
      e,
    );
  }

  // session_meta holds the derived-title cache (#1921): a first_message row is
  // treated as fresh forever, so after deletions it could keep serving a title
  // whose source message is gone. The cache is disposable — drop the project's
  // rows wholesale and let the next list re-derive.
  if (ttlDeleted + capDeleted > 0) {
    try {
      database.query("DELETE FROM session_meta WHERE project_id = ?").run(pid);
    } catch (e) {
      if (!isMissingObjectError(e)) throw e;
      sawMissingObject = true;
      log.info(
        "temporal.prune session_meta cache drop skipped — object missing during db maintenance window (transient):",
        e,
      );
    }
  }

  // A clean tick (no missing-object skip) clears the consecutive-skip streak so
  // only a *sustained* run of skips escalates to warn.
  if (sawMissingObject) {
    input.onMissingObject?.();
    noteMissingObjectTick();
  } else consecutiveMissingObjectSkipTicks = 0;
  return { ttlDeleted, capDeleted };
}

/** Idle pruning: keep the routine full-content size scan off the gateway
 * thread. An over-cap result is rechecked by prune() on the writer connection
 * before deleting anything, since messages may have changed while we waited.
 * A failed or pressured worker defers only size-cap eviction to the next pass.
 */
export async function pruneIdle(input: {
  projectPath: string;
  retentionDays: number;
  maxStorageMB: number;
}): Promise<PruneResult & { sizeScanComplete: boolean }> {
  const connection = db();
  let firstComplete = true;
  const first = prune({
    ...input,
    skipSizeCap: true,
    onMissingObject: () => {
      firstComplete = false;
    },
  });
  if (!firstComplete) return { ...first, sizeScanComplete: false };
  if (connection !== db()) return { ...first, sizeScanComplete: false };
  let pid: string;
  try {
    pid = ensureProject(input.projectPath);
  } catch (error) {
    if (!isMissingObjectError(error)) throw error;
    return { ...first, sizeScanComplete: false };
  }
  const rows = await offloadAllOrTimeout(
    "SELECT SUM(LENGTH(content)) as b, MAX(distilled) as has_distilled FROM temporal_messages WHERE project_id = ?",
    [pid],
    { priority: "background", telemetryKind: "temporal-prune" },
  );
  if (isReadJobFailure(rows) || connection !== db())
    return { ...first, sizeScanComplete: false };
  const probe = rows[0] as
    | { b: number | null; has_distilled: number | null }
    | undefined;
  const totalBytes = probe?.b ?? 0;
  // No eligible rows means a writer-side scan could not evict anything.
  // A newly distilled row will be picked up by the next idle pass.
  if (totalBytes <= input.maxStorageMB * 1024 * 1024 || !probe?.has_distilled)
    return { ...first, sizeScanComplete: true };
  // Rare over-cap path: run the exact size check on the writer connection so
  // an intervening delete or project move cannot evict too much. The TTL and
  // archived passes are idempotent and should now find no work.
  let finalComplete = true;
  const final = prune({
    ...input,
    onMissingObject: () => {
      finalComplete = false;
    },
  });
  return {
    ttlDeleted: first.ttlDeleted + final.ttlDeleted,
    capDeleted: first.capDeleted + final.capDeleted,
    sizeScanComplete: finalComplete,
  };
}

/**
 * True when a thrown DB error is a transient missing-object error (`no such
 * table` / `no such column`), the symptom of racing a `db()` reset/rebuild
 * maintenance window (#1001). Such errors are swallowed per-pass in `prune()`;
 * everything else propagates.
 */
function isMissingObjectError(err: unknown): boolean {
  return err instanceof Error && /no such (table|column)/i.test(err.message);
}

/**
 * Number of consecutive prune() ticks that skipped one or more passes on a
 * missing object before we escalate from info to warn. A single skip is the
 * expected, benign symptom of racing a db() maintenance swap (#1001); a sustained
 * run instead points at a persistent schema problem (a dropped/renamed object,
 * an un-run migration) that would otherwise let prune silently no-op forever
 * while temporal storage grows past its cap.
 */
const MISSING_OBJECT_ESCALATE_TICKS = 3;
let consecutiveMissingObjectSkipTicks = 0;

/**
 * Record a prune() tick that skipped at least one pass on a missing object,
 * escalating from info to warn once the skip becomes persistent rather than
 * transient. Called at most once per prune() tick.
 */
function noteMissingObjectTick(): void {
  consecutiveMissingObjectSkipTicks++;
  if (consecutiveMissingObjectSkipTicks >= MISSING_OBJECT_ESCALATE_TICKS) {
    log.warn(
      `temporal.prune has skipped passes on missing DB objects for ${consecutiveMissingObjectSkipTicks} consecutive ticks — ` +
        "expected briefly during db() maintenance swaps, but a sustained recurrence indicates a persistent schema problem (#1001).",
    );
  }
}
