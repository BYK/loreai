// @loreai/core — shared memory engine for Lore.
//
// This barrel re-exports every core module so hosts (the OpenCode plugin, the
// Pi extension, or any future adapter) can import from a single entry:
//
//   import { ltm, temporal, gradient, ... } from "@loreai/core"
//
// Modules that are intentionally not re-exported:
// - `db.ts` internals are exposed via specific functions (db(), ensureProject(), etc.)
// - No Plugin/Hooks surface — those live in host-specific packages.

export * as temporal from "./temporal";
export * as ltm from "./ltm";
export * as knowledgeEdit from "./knowledge-edit";
// Client-side encryption primitives (C, #825). Namespaced `crypto` — consumers that
// also need the WebCrypto/Node global should import that from `node:crypto` to avoid
// shadowing this named import.
export * as crypto from "./crypto";
// Stateful, db-backed key store (C-2, #825): account identity, per-scope DEKs, escrow.
export * as keystore from "./crypto/keystore";
export * as references from "./references";
export { isRemoteGatewayTarget } from "./remote-gateway";
export {
  createGatewayRecallClient,
  NATIVE_RECALL_TURN_HEADER,
} from "./recall-gateway-client";
export {
  DirectFsResolver,
  NoopResolver,
  SyntheticProbeResolver,
  extractReferences,
  buildRefcheckProbeScript,
  parseProbeSnapshot,
  resolveRefAgainstView,
  type Reference,
  type ReferenceResolver,
  type RefStatus,
  type RepoView,
} from "./references";
export * as syncData from "./sync-data";
export * as data from "./data";
export * as sql from "./sql";
export * as dedupApply from "./dedup-apply";
export * as listQuery from "./list-query";
export type {
  KnowledgeKeyset,
  KnowledgeListOptions,
  CrossProjectKnowledgeEntry,
  KnowledgeSort,
  KnowledgeSortField,
  KnowledgeSortKey,
  KnowledgeScope,
  KnowledgeCategory,
  KnowledgePage,
  SessionKeyset,
  MessageKeyset,
  SessionPage,
  SessionSearchHit,
  SessionSearchMode,
  SessionSearchPage,
  KnowledgeVersionDetail,
  KnowledgeVersionHistory,
} from "./list-query";
export * as sessionMeta from "./session-meta";
export {
  SESSION_TITLE_MAX,
  deriveSessionTitle,
  normalizeTitle,
  titleFromMessageContent,
  titleFromNarrative,
  truncateTitle,
  type SessionTitleSource,
} from "./session-title";
export * as distillation from "./distillation";
export {
  sessionContext,
  knowledgeTitlesFor,
  type SessionContext,
  type SessionContextTurn,
} from "./session-context";
export * as contradiction from "./contradiction";
export * as semanticLint from "./semantic-lint";
/** @deprecated Use semanticLint; retained for host compatibility. */
export * as invariantCheck from "./semantic-lint";
export {
  anthropicThinkingBudget,
  openAIReasoningEffort,
  parseReasoningEffort,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "./effort";
export * as curator from "./curator";
export type { ChangedEntry } from "./curator";
export * as embedding from "./embedding";
export * as temporalEmbeddingQueue from "./temporal-embedding-queue";
export * as embeddingVendor from "./embedding-vendor";
export * as latReader from "./lat-reader";
export * as entities from "./entities";
export * as entityRebuild from "./entity-rebuild";
export * as patternExtract from "./pattern-extract";
export * as degradationSignals from "./degradation-signals";
export * as instructionDetect from "./instruction-detect";
export * as log from "./log";
export * as conversationImport from "./import";
export * as modelUsage from "./model-usage";

export {
  runRecall,
  runRecallWithMetadata,
  searchRecall,
  recallById,
  recallByIdWithMetadata,
  MAX_RECALL_BATCH_IDS,
  MAX_RECALL_QUERY_CHARS,
  isValidRecallQuery,
  assertValidRecallQuery,
  isRecallDetailRef,
  isValidRecallId,
  MAX_RECALL_ID_CHARS,
  MAX_RECALL_DETAIL_CHARS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_PARAM_DESCRIPTIONS,
  type RecallInput,
  type RecallCoverage,
  type RecallRun,
  type RecallResult,
  type RecallScope,
  type ScoredDistillation,
  type TaggedResult,
  type ScoredTaggedResult,
} from "./recall";
export {
  RECALL_TOOL_NAME,
  RECALL_TOOL_SCOPES,
  RECALL_TOOL_INPUT_SCHEMA,
  parseRecallToolArguments,
  createRecallToolExecutor,
  executeRecallTool,
  type RecallToolArguments,
  type RecallToolContext,
  type RecallToolExecutor,
  type RecallToolParseResult,
  type RecallToolRunner,
} from "./recall-tool";

export type {
  LoreMessage,
  LoreUserMessage,
  LoreAssistantMessage,
  LorePart,
  LoreTextPart,
  LoreReasoningPart,
  LoreToolPart,
  LoreGenericPart,
  LoreContentBlock,
  LoreToolState,
  LoreToolStatePending,
  LoreToolStateRunning,
  LoreToolStateCompleted,
  LoreToolStateError,
  LoreMessageWithParts,
  LLMClient,
} from "./types";
export { isTextPart, isReasoningPart, isToolPart } from "./types";
export {
  WARMUP_HISTOGRAM_BIN_COUNT,
  MAX_WARMUP_HISTOGRAM_TOTAL,
  emptyWarmupHistogramCounts,
  mergeWarmupHistogramCounts,
  normalizeWarmupHistogram,
  encodeWarmupHistogram,
  decodeWarmupHistogram,
} from "./warmup-histogram";

export { dataDir } from "./data-dir";
export { currentTenantId, withTenant, LOCAL_TENANT_ID } from "./tenant";
export { isVecAvailable } from "./db/vec";
export { startVec0OrphanMaintenance } from "./vec0-orphan-maintenance";
export {
  checkVecWorker,
  type VecWorkerCheck,
  checkReadOffload,
  type ReadOffloadCheck,
  shutdownVectorPool,
  shutdownVectorPoolAsync,
  DEFAULT_VECTOR_POOL_SHUTDOWN_DEADLINE_MS,
  setReadPoolTelemetryHook,
  type ReadPoolTelemetry,
} from "./vector-pool";
export { load, config, type LoreConfig } from "./config";
export {
  db,
  dbPath,
  ensureProject,
  getLastImportAt,
  setLastImportAt,
  isFirstRun,
  projectId,
  canonicalProjectId,
  projectName,
  projectPath,
  projectKnownPaths,
  projectGitRemote,
  projectTenantId,
  projectScope,
  setProjectScope,
  setProjectPromotionPolicy,
  projectAutoShare,
  resolveWritableScope,
  scopeMemberRole,
  resolveProjectByRemoteOrPath,
  onProjectMutation,
  databaseInTransaction,
  type ProjectMutation,
  mergeProjectInternal,
  convergeProjectsByRemote,
  UNATTRIBUTED_PROJECT_PREFIX,
  isUnattributedProjectPath,
  loadForceMinLayer,
  saveForceMinLayer,
  saveSessionCosts,
  loadSessionCosts,
  loadAllSessionCosts,
  type SessionCostSnapshot,
  addDailyCost,
  getDailyCostTotals,
  getDailyCostForDay,
  type DailyCostBucket,
  addProviderCost,
  getProviderCostTotals,
  MAX_PROVIDER_QUOTA_ROWS,
  isProviderQuotaStale,
  QUOTA_STALE_FALLBACK_MS,
  getProviderDayUsage,
  upsertProviderQuota,
  listProviderQuotas,
  type ProviderAuthKind,
  type ProviderCostRow,
  type ProviderCostTotals,
  type ProviderQuotaRow,
  saveSessionTracking,
  loadSessionTracking,
  findSessionStatesByFingerprint,
  countMatchingTemporalIds,
  appendSessionPromptDelta,
  upsertSessionPromptDelta,
  deleteSessionPromptDelta,
  listSessionPromptDeltas,
  updateSessionPromptDeltaSelector,
  updateSessionPromptDeltaContent,
  recordCacheBustObservation,
  getCacheBustStats,
  summarizeCacheBustStats,
  type CacheBustStat,
  type CacheBustSummary,
  loadHeaderSessionIndex,
  clearLegacyCredentialHeaderMapping,
  loadParentChildMap,
  type SessionTrackingState,
  type LoadedSessionTracking,
  type SessionPromptDelta,
  getKV,
  setKV,
  getTeamConfig,
  setTeamConfig,
  deleteTeamConfig,
  getAllTeamConfig,
  getMeta,
  setMeta,
  getInstanceId,
  runUpsert,
  reinstallSyncCapture,
  withTransaction,
  withSavepoint,
  ensureSessionRollup,
  rebuildDirtySessionRollups,
  rebuildAllSessionRollups,
  close,
  checkpointWal,
  walSizeBytes,
  vacuum,
  dbFileSizeBytes,
  freelistBytes,
  autoVacuumMode,
  incrementalVacuum,
  MAX_PROVIDER_PACING_SETTINGS,
  MAX_PROVIDER_PACING_GENERATIONS,
} from "./db";
export {
  normalizeRemoteUrl,
  getGitRemote,
  clearGitRemoteCache,
  getGitUser,
  clearGitUserCache,
} from "./git";
export {
  GATEWAY_AUTH_HEADER,
  KNOWN_SESSION_HEADERS,
  CLAUDE_CODE_AGENT_ID_HEADER,
  CLAUDE_CODE_PARENT_AGENT_ID_HEADER,
  isCredentialHeaderName,
  redactCredentialHeaderAssignments,
} from "./credential-headers";
export {
  enableHostedMode,
  isHostedMode,
  _resetHostedModeForTest,
} from "./hosted";
export { ReadPreparationUnavailableError } from "./read-offload";
export {
  transform,
  estimateMessages,
  FullSourceRequired,
  type SourceWindow,
  prewarmDistillationSnapshot,
  setModelLimits,
  setMaxLayer0Tokens,
  computeLayer0Cap,
  setCachePricing,
  getCachePricing,
  setQualityKnee,
  getQualityKnee,
  resolveQualityKnee,
  DEFAULT_QUALITY_KNEE_FRACTION,
  shouldCompress,
  getTier,
  recordCacheUsage,
  exportDedupDecisions,
  importDedupDecisions,
  needsUrgentDistillation,
  calibrate,
  setLtmTokens,
  getLtmTokens,
  getLtmBudget,
  getPreferenceLtmBudget,
  setForceMinLayer,
  getLastTransformedCount,
  getLastTransformEstimate,
  getLastLayer,
  toolStripAnnotation,
  onIdleResume,
  getLastTurnAt,
  consumeCameOutOfIdle,
  saveGradientState,
  evictSession,
  // Test-only — exposed at the barrel so host-package tests can simulate idle
  // gaps without sleeping. Not part of the public API.
  setLastTurnAtForTest,
  setConsecutiveBustsForTest,
  setPrefixChurnForTest,
  setLastTransformLayerForTest,
  setTransformCountForTest,
  inspectSessionState,
  getConsecutiveBusts,
  getPrefixChurnRate,
  PREFIX_CHURN_ALPHA,
  PREFIX_CHURN_WARM_BLOCK,
  BUST_PRESSURE_THRESHOLD,
  DEEP_IDLE_MS,
  COLD_START_GRACE_TURNS,
  effectiveMetaThreshold,
  isLargeColdStart,
  setCacheSizeSnapshot,
  computeCompressedCacheSize,
  evaluateCacheStrategy,
  getCacheStrategy,
  getCacheSizeSnapshot,
  getLastTransformLayer,
  // #797: bust-spiral alerting hook. The gateway registers this once at
  // startup (`setupBustSpiralCapture`) to surface cache-bust spirals to Sentry
  // (cold-start info-breadcrumb + past-grace error alert + recovery breadcrumb).
  setBustSpiralHook,
} from "./gradient";
export type {
  CacheSurvivalInputs,
  CacheBustCause,
  BustSpiralInfo,
  BustSpiralHook,
} from "./gradient";
export {
  formatKnowledge,
  formatKnowledgeEntry,
  formatKnowledgeDelta,
  shortId,
  DELTA_MAX_ENTRIES,
  DELTA_TOKEN_BUDGET,
  formatDistillations,
  DISTILLATION_SYSTEM,
  distillationUser,
  RECURSIVE_SYSTEM,
  recursiveUser,
  CURATOR_SYSTEM,
  curatorUser,
  CONSOLIDATION_SYSTEM,
  consolidationUser,
  QUERY_EXPANSION_SYSTEM,
  COMPACT_SUMMARY_TEMPLATE,
  buildCompactPrompt,
} from "./prompt";
export type { DeltaOp, DeltaEntry } from "./prompt";
export {
  shouldImport,
  importFromFile,
  exportToFile,
  exportLoreFile,
  exportInlineToAgentsFile,
  deleteLoreFile,
  removeLoreSectionFromFile,
  importLoreFile,
  shouldImportLoreFile,
  loreFileExists,
  clearLoreFileCache,
  importLoreFileAs,
  LORE_FILE,
  AUTO_AGENTS_FILE,
  AGENTS_FILE_CANDIDATES,
  resolveAgentsFileName,
  otherAgentsFileCandidate,
} from "./agents-file";
export {
  discoverWorkspaceRoot,
  resolveWorkspaces,
  clearWorkspaceCache,
} from "./workspace";
export { workerSessionIDs, isWorkerSession } from "./worker";
export { asString } from "./coerce";
export { setReadPathTimingHook, type ReadPathTiming } from "./read-telemetry";
export {
  recordVecReadLatency,
  setVecReadLatencyHook,
  VEC_LATENCY_WINDOW,
  type VecReadLatencySample,
  type VecReadLatencyStat,
  vecReadLatencyStats,
  vecReadLatencyTotalSamples,
  formatVecReadLatencyHeartbeat,
  _resetVecReadLatencyForTest,
} from "./vec-latency";
export { distillLimiter, curatorLimiter } from "./session-limiter";
export {
  estimateTokens,
  encodingForModel,
  TOKEN_ESTIMATE_CACHE_VERSION,
} from "./tokenize";
export { SemanticTokenCache } from "./semantic-token-cache";
export {
  CHAIN_DIGEST_SEED,
  digestChain,
  extendChainDigest,
} from "./chain-digest";
export {
  CONTEXT_BOUNDARY_CAPABILITY_HEADER,
  CONTEXT_BOUNDARY_CAPABILITY_VALUE,
  CONTEXT_BOUNDARY_HEADER,
  CONTEXT_BOUNDARY_MISMATCH_HEADER,
  decodeContextBoundary,
  encodeContextBoundary,
  type ContextBoundary,
  type ContextBoundaryProtocol,
} from "./context-boundary";
export {
  CODEX_CONTEXT_BOUNDARY_HEADER,
  CODEX_CONTEXT_BOUNDARY_MISMATCH_HEADER,
  installFetchInterceptor,
  shouldIntercept,
  type FetchInterceptorConfig,
} from "./fetch-interceptor";
export * as workerModel from "./worker-model";
export {
  ftsQuery,
  ftsQueryOr,
  ftsQueryRelaxed,
  EMPTY_QUERY,
  reciprocalRankFusion,
  expandQuery,
  extractTopTerms,
  exactTermMatchRank,
} from "./search";
export {
  serialize,
  inline,
  h,
  p,
  ul,
  lip,
  liph,
  t,
  root,
  strong,
  normalize,
  sanitizeSurrogates,
  unescapeMarkdown,
  renderMarkdown,
} from "./markdown";
export {
  decideCacheStrategy,
  strategyWantsWarming,
  strategyWantsCompaction,
  estimateMetaDistillCostPerCall,
} from "./cache-economics";
export type {
  CacheStrategy,
  CacheEconomicsInput,
  CacheEconomicsResult,
} from "./cache-economics";

export {
  SourceWindowStore,
  SOURCE_WINDOW_MAX_BYTES,
  SOURCE_WINDOW_MAX_SESSIONS,
} from "./source-window-store";

export {
  acquireSessionImportLease,
  claudeConfigDir,
  codexHome,
  findSessionFiles,
  importSessionFiles,
  mehHome,
  releaseSessionImportLease,
  sessionProjectPath,
  sessionsInDirectory,
  storedSessionID,
  type SessionFile,
  type SessionImportResult,
} from "./session-files";
