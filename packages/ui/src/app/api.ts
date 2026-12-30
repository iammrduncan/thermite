import type { DeviceSignInState, ProviderCatalogEntry } from "@iammrduncan/magnesium/providers";
import {
  type CampaignDraftDetail,
  type CampaignDraftEntry,
  type CampaignDraftSaveInput,
  type CampaignDraftStatus,
  type CampaignDraftSummary,
  type CampaignRuntimeInput,
  type GoalFrontierSummary,
  type GoalProgress,
  type GoalProgressStatus,
  type InputOf,
  MAX_KB_UPLOAD_BODY_BYTES,
  type OutputOf,
  type RunArtifactSyncPreview,
  type ThemeMeta,
} from "@thermite/core/api";
import type { CallOptions, ThermiteClient } from "@thermite/core/client";
import type {
  GitCheckMatchedCredential,
  GitCheckResult,
  GitCredentialKind,
  GitCredentialSummary,
  GitForge,
  GitTransport,
  MatchGitCredentialResult,
  ParsedGitRemote,
  ValidateGitRemoteResult,
} from "@thermite/core/git";
import type { KbPathValidationResult } from "@thermite/core/kb";
import type { DeviceInfo, ResourceAllocation } from "@thermite/core/machine";
import type { PolicyScope } from "@thermite/core/policy";
import type { ProviderAuthStatus } from "@thermite/core/providers";
import {
  type AnalyticsQueryInput,
  type AnalyticsQueryOutput,
  type AnalyticsRow,
  buildLogHistogramBuckets,
  buildPlane1GitClonePath,
  buildPlane1GitCloneUrl,
  CSV_FORMULA_TRIGGER_RE,
  DEFAULT_LLM_PAYLOAD_BYTES,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MAX_JOB_LOG_BYTES,
  EXPORT_FORMATS,
  type ExplorerExportRequest,
  type ExplorerExportTruncationNotice,
  ExplorerExportTruncationNoticeSchema,
  type ExplorerView,
  type ExplorerViewQuerySpec,
  type ExplorerViewSaveInput,
  type ExportFormat,
  type FacetBucket,
  formatCsvCell,
  formatCsvRow,
  type HistogramBucket,
  type LlmPayloadCaptureMode,
  type LlmRequestSummary,
  LOG_LEVELS,
  LOG_SOURCES,
  LOG_STREAMS,
  type LogEntry,
  type LogLevel,
  type LogQueryChip,
  type LogSort,
  type LogSource,
  type LogStream,
  type LogsFilter,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ROWS,
  normalizeLogFilterKey,
  type ParsedExcludeSpec,
  type ParsedLogQuery,
  parseExcludeSpec,
  parseLevelFilterValues,
  parseLogQuery,
} from "@thermite/core/telemetry";
import {
  getClientQueryCache,
  invalidateActiveQueryTags,
  invalidateClientQueries,
  stableQueryKey,
} from "./query-cache.ts";
import {
  CATALOG_SWR_MS,
  type CachedCallOpts,
  createAppClient,
  type MachineSummary,
  METADATA_SWR_MS,
  type OwnerProfile,
  type ProviderRecord,
  postJson,
  type RunDetail,
  reqJson,
  type SettingsResult,
  type UpdateOwnerProfileBody,
  type UpdateSettingsInput,
} from "./shell-api.ts";

export {
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  isUnpinnedRuntimeImage,
  MAX_DOCKERFILE_INLINE_BYTES,
  MAX_RUNTIME_GUIDANCE_CHARS,
  normalizeManifestResearchQuestions,
} from "@thermite/core/campaign";
export {
  hostsMatchWithAliases,
  matchGitCredential,
  normalizeGitHost,
  normalizePathPrefix,
  parseGitRemoteUrl,
  validateSafeRepoUrl,
} from "@thermite/core/git";
export {
  ATTEMPT_LOG_PREFIX,
  isAttemptLogPath,
  listAncestorPaths,
  MAX_KB_PATH_LEN,
  normalizeKbPath,
  parentKbPath,
  validateKbPath,
} from "@thermite/core/kb";
export type {
  AdvisorModelsConfig,
  AdvisorModelsConfigPatch,
  AdvisorRole,
  AnswerGrade,
  ArtifactStorageTarget,
  AttemptModelProvenance,
  BlockerCategory,
  BootstrapGoalSpec,
  BootstrapProposal,
  BootstrapStatus,
  CampaignHandoffV1,
  CampaignRuntimeMount,
  CampaignRuntimeSpec,
  ComputeMachineRef,
  ComputePoolValidationInput,
  ComputePoolValidationResult,
  ComputeRunRef,
  CpuCoreClass,
  CpuCoreGroup,
  CpuCoreGroupKind,
  CpuCpusetMethod,
  CpuPoolValidationResult,
  CpuSetParseResult,
  CpuSmtPolicy,
  CpuTopology,
  DeviceFractionSpec,
  DeviceTelemetry,
  ExperimentDemand,
  FractionalCapabilities,
  GitPreflightResult,
  GoalKind,
  GpuIsolationMode,
  GuardMetric,
  GuardOp,
  HillClimbJudgeTimingGuardInput,
  HillClimbJudgeTimingGuardResult,
  IdeaPayload,
  IdeaPriority,
  IdeaProducerKind,
  IdeaProvenance,
  IdeaResearchStance,
  IdeaState,
  IdeaStatus,
  JobStepKind,
  JobStepOutcome,
  JobStepResult,
  LaneLastPreview,
  LaneShelvedWip,
  LaneSubmitPolicy,
  LaneWorkingPhase,
  MachineArtifactInfo,
  MachineArtifactSource,
  MachineDeviceProbe,
  MachineResourceAllocation,
  MachineRuntimeCapabilities,
  MetricDirection,
  MetricSpec,
  ModelApplyMode,
  ModelRole,
  ModelSpec,
  ModeRuntimePolicy,
  ModeRuntimeRequirements,
  NeedBlockerDetail,
  NeedKind,
  NeedResolution,
  NeedScope,
  PendingArtifactSyncState,
  PoolIsolationPreference,
  PoolSlotBottleneck,
  PoolSlotComputationInput,
  PoolSlotComputationResult,
  PoolSlotDeviceCapacity,
  ReasoningEffort,
  ResearchProgressClock,
  ResearchQuestionKind,
  ResearchQuestionSpec,
  ResearchWrapUpMode,
  ResearchWrapUpReason,
  ResolvedPoolCpuSet,
  ResourceLease,
  ResourcePoolEntry,
  ResourcePoolRole,
  RunBootstrapState,
  RunBriefingEntry,
  RunGitMode,
  RunKbConfig,
  RunModelConfig,
  RunModelConfigPatch,
  RunParallelismConfig,
  RunRuntimePrepareState,
  RunStatus,
  RuntimeImagePolicyMode,
  RuntimePrepareArtifactProgress,
  RuntimePrepareArtifactStage,
  RuntimePrepareStage,
  RuntimePrepareStatus,
  SubmissionGateMode,
  TeacherRunLease,
} from "@thermite/core/machine";
export {
  ANSWER_GRADE_RANK,
  buildCpuSiblingMap,
  CPUSET_PATTERN,
  checkHillClimbJudgeTimingGuard,
  computePoolSlots,
  DEFAULT_TEACHER_INTERVAL_MS,
  DEFAULT_TEACHER_LEASE_MS,
  deviceMatchesPool,
  formatCpuSet,
  getAllocationForMachine,
  getMachineAllocations,
  getMachineCpuTopology,
  IDEA_PRIORITIES,
  IDEA_PRIORITY_RANK,
  IDEA_PRODUCER_KINDS,
  IDEA_STATUSES,
  isGpuDevicePool,
  isLanePoolRole,
  isValidCpuSetSpec,
  MAX_CPU_ID,
  MAX_CPUSET_SPEC_LENGTH,
  MIN_GPU_MILLI_SHARE,
  machineMatchesDevicePool,
  parseCpuSet,
  RUNNER_CONSUMER_MAX_ACK_PENDING,
  resolveAdvisorModelSpec,
  resolveCombinerModelSpec,
  resolveModeRuntimeRequirements,
  resolvePoolCpuSet,
  resolvePoolPrecedence,
  resolveRunModelSpec,
  resolveTeacherModelSpecs,
  toGpuMilliShare,
  tryParseCpuSet,
  validateComputePoolMatch,
  validateGpuMilliShare,
  validateMachineCpuPools,
  WHOLE_GPU_MILLI_SHARE,
} from "@thermite/core/machine";
export type {
  PricingSettings,
  PricingSettingsPatch,
} from "@thermite/core/providers";
export {
  DEFAULT_PRICING_SETTINGS,
  PRICING_SETTING_KEY,
  resolvePricingSettings,
} from "@thermite/core/providers";
export type {
  ControlUpdateChannel,
  RegistryEntrySetting,
  RegistryEntrySettingPatch,
  RunnerVersionStatus,
  SystemRegistriesSettings,
  SystemRegistriesSettingsPatch,
  SystemRegistryKey,
} from "@thermite/core/registries";
export {
  classifyRunnerVersion,
  countActiveSystemRegistries,
  DEFAULT_SYSTEM_REGISTRIES,
  isSystemRegistryActive,
  isValidRegistryUrl,
  isVersionNewer,
  mergeSystemRegistriesSettings,
  resolveSystemRegistriesSettings,
  SYSTEM_REGISTRY_KEYS,
} from "@thermite/core/registries";
export * from "./shell-api.ts";
export { MAX_KB_UPLOAD_BODY_BYTES };
export const MAX_KB_UPLOAD_DECODED_BYTES = 10 * 1024 * 1024;
export type {
  AnalyticsQueryInput,
  AnalyticsQueryOutput,
  AnalyticsRow,
  CampaignDraftDetail,
  CampaignDraftEntry,
  CampaignDraftSaveInput,
  CampaignDraftStatus,
  CampaignDraftSummary,
  CampaignRuntimeInput,
  DeviceInfo,
  ExplorerExportRequest,
  ExplorerExportTruncationNotice,
  ExplorerView,
  ExplorerViewQuerySpec,
  ExplorerViewSaveInput,
  ExportFormat,
  FacetBucket,
  GitCheckMatchedCredential,
  GitCheckResult,
  GitCredentialKind,
  GitCredentialSummary,
  GitForge,
  GitTransport,
  GoalFrontierSummary,
  GoalProgress,
  GoalProgressStatus,
  HistogramBucket,
  KbPathValidationResult,
  LlmPayloadCaptureMode,
  LlmRequestSummary,
  LogEntry,
  LogLevel,
  LogQueryChip,
  LogSort,
  LogSource,
  LogStream,
  LogsFilter,
  MatchGitCredentialResult,
  ParsedExcludeSpec,
  ParsedGitRemote,
  ParsedLogQuery,
  PolicyScope,
  ResourceAllocation,
  RunArtifactSyncPreview,
  ThemeMeta,
  ValidateGitRemoteResult,
};
export {
  buildLogHistogramBuckets,
  buildPlane1GitClonePath,
  buildPlane1GitCloneUrl,
  CSV_FORMULA_TRIGGER_RE,
  DEFAULT_LLM_PAYLOAD_BYTES,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MAX_JOB_LOG_BYTES,
  EXPORT_FORMATS,
  formatCsvCell,
  formatCsvRow,
  LOG_LEVELS,
  LOG_SOURCES,
  LOG_STREAMS,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ROWS,
  normalizeLogFilterKey,
  parseExcludeSpec,
  parseLevelFilterValues,
  parseLogQuery,
};

type S = string;
type B = boolean;
export type RunLaneDetail = NonNullable<OutputOf<"runs.get">["lanes"]>[number];
export type GoalProgressWithDeps = GoalProgress;
export type AttemptSummary = OutputOf<"attempts.list">["attempts"][number];
export type AttemptRow = AttemptSummary;
export type StartRunInput = InputOf<"runs.start">;
export type UpdateRunConfigInput = InputOf<"runs.update_config">;
export type RunCampaignInfo = OutputOf<"runs.get_campaign">;
export type UpdateRunCampaignInput = InputOf<"runs.update_campaign">;
export type UpdateRunCampaignResult = OutputOf<"runs.update_campaign">;
export type CampaignRevisionSummary = NonNullable<RunCampaignInfo["revisions"]>[number];
export type EpochBaselineSummary = NonNullable<RunCampaignInfo["epochBaseline"]>;
export type CampaignMutabilityInfo = RunCampaignInfo["mutability"];
export type ConfirmBootstrapInput = InputOf<"runs.confirm_bootstrap">;
export type ConfirmBootstrapResult = OutputOf<"runs.confirm_bootstrap">;
export type RetryBootstrapInput = InputOf<"runs.retry_bootstrap">;
export type RetryBootstrapResult = OutputOf<"runs.retry_bootstrap">;
export type BootstrapLogResult = Readonly<{ runId: S; entries: readonly LiveMessage[] }>;
export type PruneRuntimeCacheInput = InputOf<"machines.prune_runtime_cache">;
export type PruneRuntimeCacheResult = OutputOf<"machines.prune_runtime_cache">;
export type SetArtifactStorageInput = InputOf<"machines.set_artifact_storage">;
export type SetArtifactStorageResult = OutputOf<"machines.set_artifact_storage">;
export type SetArtifactPluginsInput = Readonly<{
  machineId: S;
  artifactPlugins: readonly S[];
}>;
export type SetArtifactPluginsResult = Readonly<{
  machineId: S;
  artifactPlugins: readonly S[];
  previousArtifactPlugins?: readonly S[];
  availableArtifactProviders?: readonly S[];
  updatedAt: S;
}>;
export type KbCollection = OutputOf<"kb.collections_list">["collections"][number];
export type KbCollectionKind = KbCollection["kind"];
export type ListKbCollectionsInput = InputOf<"kb.collections_list">;
export type ListKbCollectionsResult = OutputOf<"kb.collections_list">;
export type CreateKbCollectionInput = InputOf<"kb.collection_create">;
export type CreateKbCollectionResult = OutputOf<"kb.collection_create">;
export type UpdateKbCollectionInput = InputOf<"kb.collection_update">;
export type UpdateKbCollectionResult = OutputOf<"kb.collection_update">;
export type KbTreeInput = InputOf<"kb.tree">;
export type KbTreeResult = OutputOf<"kb.tree">;
export type KbTreeEntry = OutputOf<"kb.tree">["entries"][number];
export type SearchKbInput = InputOf<"kb.search">;
export type SearchKbResult = OutputOf<"kb.search">;
export type KbHit = OutputOf<"kb.search">["hits"][number];
export type WriteKbItemInput = InputOf<"kb.item_write">;
export type WriteKbItemResult = OutputOf<"kb.item_write">;
export type KbItemDetail = OutputOf<"kb.item_get">["item"];
export type UpdateKbItemInput = InputOf<"kb.item_update">;
export type UpdateKbItemResult = OutputOf<"kb.item_update">;
export type DeleteKbItemInput = InputOf<"kb.item_delete">;
export type DeleteKbItemResult = OutputOf<"kb.item_delete">;
export type UploadKbItemInput = InputOf<"kb.item_upload">;
export type UploadKbItemResult = OutputOf<"kb.item_upload">;
export type KbGrant = OutputOf<"kb.grants_list">["grants"][number];
export type SetRunFrontierInput = InputOf<"runs.set_frontier">;
export type SetRunFrontierResult = OutputOf<"runs.set_frontier">;
export type TriggerTeacherInput = InputOf<"runs.trigger_teacher">;
export type TriggerTeacherResult = OutputOf<"runs.trigger_teacher">;
export type IdeaItem = OutputOf<"ideas.list">["ideas"][number];
export type ListIdeasInput = InputOf<"ideas.list">;
export type ListIdeasResult = OutputOf<"ideas.list">;
export type EnqueueIdeaInput = InputOf<"ideas.enqueue">;
export type EnqueueIdeaResult = OutputOf<"ideas.enqueue">;
export type UpdateIdeaInput = InputOf<"ideas.update">;
export type UpdateIdeaResult = OutputOf<"ideas.update">;
export type DismissIdeaInput = InputOf<"ideas.dismiss">;
export type DismissIdeaResult = OutputOf<"ideas.dismiss">;
export type PolicyGrant = OutputOf<"tokens.list">["grants"][number];
export type ListTokensInput = InputOf<"tokens.list">;
export type ListTokensResult = OutputOf<"tokens.list">;
export type CreateTokenInput = Omit<InputOf<"tokens.create">, "capabilities" | "scope"> & {
  capabilities?: readonly S[];
  scope?: PolicyScope;
};
export type CreateTokenResult = OutputOf<"tokens.create">;
export type PluginUpdateInput = InputOf<"plugins.update">;
export type PluginUpdateResult = OutputOf<"plugins.update">;
export type SystemUpdatesInput = InputOf<"system.updates">;
export type SystemUpdatesResult = OutputOf<"system.updates">;
export type SystemControlUpdate = SystemUpdatesResult["control"];
export type SystemRunnerUpdate = SystemUpdatesResult["runners"][number];
export type SystemPluginUpdateEntry = SystemUpdatesResult["plugins"][string];
export type ValidateCampaignOut = OutputOf<"campaigns.validate">;
export type DryRunOut = OutputOf<"campaigns.dry_run">;
export type RuntimeReadinessSummary = NonNullable<DryRunOut["readiness"]>;
export type PoolCheck = NonNullable<DryRunOut["poolCheck"]>;
export type PoolCheckEntry = NonNullable<PoolCheck["pools"]>[number];
export type PoolUtilization = NonNullable<RunDetail["poolUtilization"]>;
export type PoolUtilizationEntry = NonNullable<PoolUtilization["pools"]>[number];
export type GitCheckSummary = NonNullable<DryRunOut["gitCheck"]>;
export type PushRunToRemoteInput = Readonly<{
  runId: S;
  targetRemoteUrl: S;
  branch?: S;
  gitCredentialId?: S;
}>;
export type PushRunToRemoteResult = Readonly<{
  ok: B;
  ref?: S;
  branch?: S;
  commit?: S;
  error?: S;
}>;
export type HealthInfo = { ok: B; version: S; natsUrl: S; wsFallbackUrl: S };
export type DemoLoginInfo = { username: S; password: S };
export type { ProviderAuthStatus };
export type ProviderCatalogItem = ProviderCatalogEntry & { defaultModels?: readonly S[] };
export type ProviderModelOption = OutputOf<"providers.models">["models"][number];
export type ProviderModelsResult = OutputOf<"providers.models">;
export type UpdateProviderPatch = Omit<InputOf<"providers.update">, "providerId">;
export type ProviderTestResult = {
  ok: B;
  latencyMs: number;
  models?: Array<{ id: S; name?: S }>;
  error?: S;
  refreshed?: B;
  authStatus?: ProviderAuthStatus;
};
export type ProviderSignInState = Readonly<
  DeviceSignInState & {
    kind: S;
    intervalMs?: number;
    supportsPasteFallback?: B;
    supportsDeviceFallback?: B;
  }
>;
export type ProviderSignInPollResult = Readonly<{
  status: "pending" | "done" | "error";
  signIn?: ProviderSignInState;
  provider?: ProviderRecord;
  error?: S;
}>;
export type ConnectProviderBody = {
  kind: S;
  name?: S;
  baseUrl?: S;
  apiKey?: S;
  serviceAccount?: S;
  config?: Record<S, unknown>;
};
export type GitSettings = { mode?: "push" | "pr" | "tag" | "none"; remote?: S };
export type CreateGitCredentialInput = Readonly<{
  name: S;
  kind: GitCredentialKind;
  forge?: GitForge | null;
  host: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S;
  generateSshKey?: B;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: B;
}>;
export type UpdateGitCredentialInput = Readonly<{
  name?: S;
  forge?: GitForge | null;
  host?: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S | null;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: B;
}>;
export type TestGitCredentialInput = Readonly<{
  repoUrl: S;
  credentialId?: S;
  kind?: GitCredentialKind;
  forge?: GitForge | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S;
  knownHosts?: S | null;
}>;
export type TestGitCredentialResult = Readonly<{
  ok: B;
  latencyMs: number;
  defaultBranch?: S;
  headCommit?: S;
  refCount?: number;
  error?: S;
}>;
export type LocalHostInfo = Readonly<{
  hostname: S;
  platform: S;
  arch: S;
  wallMode: "host" | "container";
  detectedAt?: S;
  devices: readonly DeviceInfo[];
}>;
export type LocalHostStatus = Readonly<{
  available: B;
  canConfigure: B;
  host?: LocalHostInfo;
  machine?: MachineSummary | null;
  allowedDevices: readonly S[] | null;
}>;
export type ConfigureLocalHostBody = Readonly<{
  name?: S;
  devices?: readonly S[] | null;
  wall?: "host" | "container";
}>;
export type ConfigureLocalHostResult = Readonly<{
  queued: true;
  requestId: S;
  devices: readonly S[] | null;
}>;
export type LiveMessage = {
  id: number;
  entryId?: S;
  seq?: number;
  subject: S;
  data: unknown;
  at: S;
};
export type LiveStatus = "connecting" | "open" | "error";
export type RunLiveSnapshotEntry = Readonly<{
  seq: number;
  subject: S;
  data: unknown;
  at: number;
}>;
export type RunLiveSnapshot = Readonly<{
  runId: S;
  lastSeq: number;
  entries: readonly RunLiveSnapshotEntry[];
  truncated: B;
  bytes: number;
}>;
export type TerminalInputResult = OutputOf<"terminal.input">;
export type CampaignListItem = Readonly<{
  campaignId: S;
  name: S;
  mode: S;
  repoUrl: S | null;
  gitCredentialId?: S | null;
  yaml: S;
  createdAt: S;
}>;
export type TemplateSource = OutputOf<"templates.list">["source"];
export type TemplateSummary = OutputOf<"templates.list">["templates"][number];
export type TemplateDetail = OutputOf<"templates.get">;
export type ListTemplatesInput = InputOf<"templates.list">;
export type ListTemplatesResult = OutputOf<"templates.list">;
export type GetTemplateInput = InputOf<"templates.get">;
export type AttemptDiffCompareTo = NonNullable<InputOf<"attempts.diff">["compareTo"]>;
export type AttemptDiffResult = OutputOf<"attempts.diff">;
export type LogsQueryInput = InputOf<"logs.query">;
export type LogsQueryResult = OutputOf<"logs.query">;
export type LogsFacetsInput = InputOf<"logs.facets">;
export type LogsFacetsResult = OutputOf<"logs.facets">;
export type LogsContextInput = InputOf<"logs.context">;
export type LogsContextResult = OutputOf<"logs.context">;
export type AttemptsLogsInput = InputOf<"attempts.logs">;
export type AttemptsLogsResult = OutputOf<"attempts.logs">;
export type AttemptsArtifactsResult = OutputOf<"attempts.artifacts">;
export type AttemptArtifactSummary = AttemptsArtifactsResult["artifacts"][number];
export type AttemptArtifactGetResult = OutputOf<"attempts.artifact_get">;
export type LlmRequestsListInput = InputOf<"llm_requests.list">;
export type LlmRequestsListResult = OutputOf<"llm_requests.list">;
export type LlmRequestDetail = OutputOf<"llm_requests.get">;
export type ListExplorerViewsInput = InputOf<"explorer.views_list">;
export type ListExplorerViewsResult = OutputOf<"explorer.views_list">;
export type SaveExplorerViewInput = InputOf<"explorer.views_save">;
export type SaveExplorerViewResult = OutputOf<"explorer.views_save">;
export type DeleteExplorerViewInput = InputOf<"explorer.views_delete">;
export type DeleteExplorerViewResult = OutputOf<"explorer.views_delete">;
export type RunAnalyticsQueryInput = InputOf<"analytics.query">;
export type RunAnalyticsQueryResult = OutputOf<"analytics.query">;
export type ExportExplorerLogsInput = Partial<ExplorerExportRequest> & {
  readonly format: ExportFormat;
};
export type ExportExplorerLogsResult = Readonly<{
  blob: Blob;
  filename: S;
  contentType: S;
  bytesWritten: number;
  truncated: B;
  truncationNotice?: ExplorerExportTruncationNotice;
  maxRows: number;
  maxBytes: number;
}>;
export interface LogsLiveParams {
  readonly sources?: readonly LogSource[];
  readonly streams?: readonly LogStream[];
  readonly levels?: readonly LogLevel[];
  readonly runId?: S;
  readonly campaignId?: S;
  readonly attemptId?: S;
  readonly jobId?: S;
  readonly stepId?: S;
  readonly machineId?: S;
  readonly laneId?: S;
  readonly modelId?: S;
  readonly providerId?: S;
  readonly outcome?: S;
  readonly exclude?: readonly S[];
  readonly q?: S;
}
export type RunDirectiveItem = NonNullable<RunDetail["directives"]>[number];
export type AddDirectiveInput = Readonly<{
  kind: "avoid" | "focus" | "constraint";
  instruction: S;
  laneId?: S;
  pathPattern?: S;
  condition?: S;
}>;

const HIDDEN_SSE_GRACE_MS = 25_000;
const post = postJson;

export const getHealth = () => reqJson<HealthInfo>("/v1/health");
export const bootstrapOwner = (username: S, password: S) =>
  post<{ ownerId: S; username: S }>("/v1/auth/bootstrap", { username, password });
export const loginOwner = (username: S, password: S) =>
  post<{ ownerId: S; username: S }>("/v1/auth/login", { username, password });
export const getOwnerProfile = () => reqJson<{ profile: OwnerProfile }>("/v1/auth/profile");
export const updateOwnerProfile = (body: UpdateOwnerProfileBody) =>
  reqJson<{ profile: OwnerProfile }>("/v1/auth/profile", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
export const changeOwnerPassword = (currentPassword: S, newPassword: S) =>
  post<{ ok: true }>("/v1/auth/password", { currentPassword, newPassword });

/** Reads ONLY optional dev ownerLogin credentials; never reads or exposes any raw tokens. */
export async function getDevDemoLogin(): Promise<DemoLoginInfo | null> {
  try {
    const res = await fetch("/v1/dev/demo-tokens", { credentials: "same-origin" });
    if (!res.ok) return null;
    const d = (await res.json()) as { ownerLogin?: { username?: unknown; password?: unknown } };
    const [u, p] = [d?.ownerLogin?.username, d?.ownerLogin?.password];
    return typeof u === "string" && typeof p === "string" && u && p
      ? { username: u, password: p }
      : null;
  } catch {
    return null;
  }
}

export const getProviderCatalog = (
  opts?: CachedCallOpts,
  client: ThermiteClient = createAppClient(),
): Promise<{ providers: ProviderCatalogItem[] }> =>
  getClientQueryCache(client).fetch(
    "providers.catalog",
    (signal) =>
      client.call("providers.catalog", {}, { signal }) as Promise<{
        providers: ProviderCatalogItem[];
      }>,
    {
      staleTimeMs: opts?.staleTimeMs ?? CATALOG_SWR_MS,
      tags: ["providers-catalog"],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );
export const listProviderModels = (id: S, refresh?: B) =>
  createAppClient().call("providers.models", {
    providerId: id,
    ...(refresh !== undefined ? { refresh } : {}),
  });
export const updateProvider = (id: S, patch: UpdateProviderPatch) =>
  createAppClient()
    .call("providers.update", { providerId: id, ...patch })
    .then((res) => {
      invalidateActiveQueryTags(["providers"]);
      return res;
    });
export const updateProviderEndpoint = (providerId: S, baseUrl: S) =>
  reqJson<{ provider: ProviderRecord }>(
    `/v1/providers/${encodeURIComponent(providerId)}/endpoint`,
    {
      method: "PATCH",
      body: JSON.stringify({ baseUrl }),
    },
  ).then((res) => {
    invalidateActiveQueryTags(["providers"]);
    return res;
  });
export const updateProviderCredentials = (
  providerId: S,
  body: { apiKey?: S; serviceAccount?: S },
) =>
  reqJson<{ provider: ProviderRecord }>(
    `/v1/providers/${encodeURIComponent(providerId)}/credentials`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  ).then((res) => {
    invalidateActiveQueryTags(["providers"]);
    return res;
  });
export const connectProvider = (body: ConnectProviderBody) =>
  post<{ provider: ProviderRecord }>("/v1/providers", body).then((res) => {
    invalidateActiveQueryTags(["providers"]);
    return res;
  });
export const startProviderSignIn = (body: {
  kind: S;
  providerId?: S;
  way?: "device" | "redirect" | "paste";
  name?: S;
  callbackOrigin?: S;
}) => post<{ signIn: ProviderSignInState }>("/v1/providers/signin/start", body);
export const pollProviderSignIn = (id: S) =>
  reqJson<ProviderSignInPollResult>(`/v1/providers/signin/${encodeURIComponent(id)}`).then(
    (res) => {
      if (res.status === "done") invalidateActiveQueryTags(["providers"]);
      return res;
    },
  );
export const finishProviderSignIn = (id: S, code: S) =>
  post<{ status: "done"; provider: ProviderRecord }>(
    `/v1/providers/signin/${encodeURIComponent(id)}/finish`,
    { code },
  ).then((res) => {
    invalidateActiveQueryTags(["providers"]);
    return res;
  });
export const cancelProviderSignIn = (id: S) =>
  reqJson<{ cancelled: true }>(`/v1/providers/signin/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
export const testProvider = (body: { providerId?: S; kind: S; baseUrl?: S; apiKey?: S }) =>
  post<ProviderTestResult>("/v1/providers/test", body);
export const removeProvider = (id: S) =>
  reqJson<{ providerId: S; removed: true }>(`/v1/providers/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }).then((res) => {
    invalidateActiveQueryTags(["providers"]);
    return res;
  });
export const listGitCredentials = (
  opts?: CachedCallOpts,
  client: ThermiteClient = createAppClient(),
) =>
  getClientQueryCache(client).fetch(
    "git.credentials",
    (signal) => reqJson<{ credentials: GitCredentialSummary[] }>("/v1/git/credentials", { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? METADATA_SWR_MS,
      tags: ["git-credentials"],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );
export const createGitCredential = (input: CreateGitCredentialInput) =>
  post<{ credential: GitCredentialSummary }>("/v1/git/credentials", input).then((res) => {
    invalidateActiveQueryTags(["git-credentials"]);
    return res;
  });
export const updateGitCredential = (id: S, patch: UpdateGitCredentialInput) =>
  reqJson<{ credential: GitCredentialSummary }>(`/v1/git/credentials/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  }).then((res) => {
    invalidateActiveQueryTags(["git-credentials"]);
    return res;
  });
export const deleteGitCredential = (id: S) =>
  reqJson<{ deleted: true; id: S }>(`/v1/git/credentials/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }).then((res) => {
    invalidateActiveQueryTags(["git-credentials"]);
    return res;
  });
export const testGitCredential = (input: TestGitCredentialInput) =>
  post<TestGitCredentialResult>("/v1/git/credentials/test", input);
export const pushRunToRemote = (
  input: PushRunToRemoteInput,
  client: ThermiteClient = createAppClient(),
): Promise<PushRunToRemoteResult> =>
  client.callPlugin<PushRunToRemoteResult>("POST", "/v1/plugins/git-sync/push-to-remote", {
    runId: input.runId,
    targetRemoteUrl: input.targetRemoteUrl,
    ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
    ...(input.gitCredentialId?.trim() ? { gitCredentialId: input.gitCredentialId.trim() } : {}),
  });
export const getMatmulSample = () => createAppClient().call("samples.matmul_cpu", {});
export const listTemplates = (
  input: ListTemplatesInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<ListTemplatesResult> => client.call("templates.list", input);
export const getTemplate = (
  templateId: S,
  opts?: Readonly<{ refresh?: B }>,
  client: ThermiteClient = createAppClient(),
): Promise<TemplateDetail> =>
  client.call("templates.get", {
    templateId,
    ...(opts?.refresh !== undefined ? { refresh: opts.refresh } : {}),
  });
export const getLocalHost = (): Promise<LocalHostStatus> =>
  createAppClient().call("machines.local_host_get", {});
export const configureLocalHost = (
  body: ConfigureLocalHostBody = {},
): Promise<ConfigureLocalHostResult> =>
  createAppClient().call("machines.local_host_configure", {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.devices !== undefined ? { devices: body.devices ? [...body.devices] : null } : {}),
    ...(body.wall !== undefined ? { wall: body.wall } : {}),
  });
export const reverifyMachine = (machineId: S) =>
  createAppClient().call("machines.reverify", { machineId });
export const pruneMachineRuntimeCache = (
  machineId: S,
  opts?: Readonly<{ maxCacheGb?: number; all?: B; scope?: PruneRuntimeCacheInput["scope"] }>,
): Promise<PruneRuntimeCacheResult> =>
  createAppClient().call("machines.prune_runtime_cache", {
    machineId,
    ...(opts?.maxCacheGb !== undefined ? { maxCacheGb: opts.maxCacheGb } : {}),
    ...(opts?.all !== undefined ? { all: opts.all } : {}),
    ...(opts?.scope !== undefined ? { scope: opts.scope } : {}),
  });
export const setMachineArtifactStorage = (
  machineId: S,
  artifactStorage: SetArtifactStorageInput["artifactStorage"],
): Promise<SetArtifactStorageResult> =>
  createAppClient().call("machines.set_artifact_storage", { machineId, artifactStorage });
const passthroughSchema = {
  safeParse: (v: unknown) => ({ success: true as const, data: v }),
};
const SET_ARTIFACT_PLUGINS_DEF = {
  name: "machines.set_artifact_plugins",
  summary: "Configure enabled runner-side artifact provider plugins on a machine.",
  capability: "compute:manage",
  idempotent: true,
  http: { method: "PATCH" as const, path: "/v1/machines/:machineId/artifact-plugins" },
  input: passthroughSchema,
  output: passthroughSchema,
};
const GET_MACHINE_EXT_DEF = {
  name: "machines.get",
  summary: "Get machine details including additive artifact-provider capabilities.",
  capability: "compute:read",
  idempotent: true,
  http: { method: "GET" as const, path: "/v1/machines/:machineId" },
  input: passthroughSchema,
  output: passthroughSchema,
};
export type MachineSummaryWithArtifactProviders = MachineSummary & {
  runtimeCapabilities?: NonNullable<MachineSummary["runtimeCapabilities"]> & {
    availableArtifactProviders?: readonly S[];
    artifactPluginsLocked?: B;
  };
};
type AnyClientActionDef = Parameters<ThermiteClient["callAction"]>[0];
export const getMachineWithArtifactProviders = (
  machineId: S,
  client: ThermiteClient = createAppClient(),
  opts?: CallOptions,
): Promise<MachineSummaryWithArtifactProviders | null> =>
  client.callAction(
    GET_MACHINE_EXT_DEF as unknown as AnyClientActionDef,
    { machineId },
    opts,
  ) as Promise<MachineSummaryWithArtifactProviders | null>;
export const setMachineArtifactPlugins = (
  machineId: S,
  artifactPlugins: readonly S[],
  client: ThermiteClient = createAppClient(),
): Promise<SetArtifactPluginsResult> =>
  client.callAction(SET_ARTIFACT_PLUGINS_DEF as unknown as AnyClientActionDef, {
    machineId,
    artifactPlugins: [...artifactPlugins],
  }) as Promise<SetArtifactPluginsResult>;
export const listCampaigns = (
  input: InputOf<"campaigns.list"> = {},
  client: ThermiteClient = createAppClient(),
): Promise<{ campaigns: CampaignListItem[] }> => client.call("campaigns.list", input);
export type ListCampaignDraftsInput = InputOf<"campaigns.drafts_list">;
export type ListCampaignDraftsResult = OutputOf<"campaigns.drafts_list">;
export type GetCampaignDraftResult = OutputOf<"campaigns.drafts_get">;
export type SaveCampaignDraftResult = OutputOf<"campaigns.drafts_save">;
export type DeleteCampaignDraftResult = OutputOf<"campaigns.drafts_delete">;
export const listCampaignDrafts = (
  input: ListCampaignDraftsInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<ListCampaignDraftsResult> => client.call("campaigns.drafts_list", input);
export const getCampaignDraft = (
  draftId: S,
  client: ThermiteClient = createAppClient(),
): Promise<GetCampaignDraftResult> => client.call("campaigns.drafts_get", { draftId });
export const saveCampaignDraft = (
  input: CampaignDraftSaveInput,
  client: ThermiteClient = createAppClient(),
): Promise<SaveCampaignDraftResult> => client.call("campaigns.drafts_save", input);
export const deleteCampaignDraft = (
  draftId: S,
  client: ThermiteClient = createAppClient(),
): Promise<DeleteCampaignDraftResult> => client.call("campaigns.drafts_delete", { draftId });
export const queryLogs = (
  input: LogsQueryInput = {},
  client: ThermiteClient = createAppClient(),
  opts?: CallOptions,
): Promise<LogsQueryResult> => client.call("logs.query", input, opts);
export const getLogFacets = (
  input: LogsFacetsInput = {},
  client: ThermiteClient = createAppClient(),
  opts?: CallOptions,
): Promise<LogsFacetsResult> => client.call("logs.facets", input, opts);
export const getLogContext = (
  input: LogsContextInput,
  client: ThermiteClient = createAppClient(),
): Promise<LogsContextResult> => client.call("logs.context", input);
export const getAttemptLogs = (
  input: AttemptsLogsInput,
  client: ThermiteClient = createAppClient(),
): Promise<AttemptsLogsResult> => client.call("attempts.logs", input);
export const listLlmRequests = (
  input: LlmRequestsListInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<LlmRequestsListResult> => client.call("llm_requests.list", input);
export const getLlmRequest = (
  requestId: S,
  client: ThermiteClient = createAppClient(),
): Promise<LlmRequestDetail> => client.call("llm_requests.get", { requestId });
export const listExplorerViews = (
  input: ListExplorerViewsInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<ListExplorerViewsResult> => client.call("explorer.views_list", input);
export const saveExplorerView = (
  input: SaveExplorerViewInput,
  client: ThermiteClient = createAppClient(),
): Promise<SaveExplorerViewResult> => client.call("explorer.views_save", input);
export const deleteExplorerView = (
  viewId: S,
  client: ThermiteClient = createAppClient(),
): Promise<DeleteExplorerViewResult> => client.call("explorer.views_delete", { viewId });
export const runAnalyticsQuery = (
  input: RunAnalyticsQueryInput,
  client: ThermiteClient = createAppClient(),
): Promise<RunAnalyticsQueryResult> => client.call("analytics.query", input);

function parseDownloadFilename(header: S | null, fallback: S): S {
  if (!header) return fallback;
  const match = /filename\*?=(?:UTF-8''|"([^"]+)"|([^;\s]+))/i.exec(header);
  const raw = (match?.[1] ?? match?.[2] ?? "").trim();
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, "");
  return clean || fallback;
}

/**
 * Streams a scrubbed JSONL or CSV export from the explicitly allowlisted streaming route
 * `POST /v1/explorer/export` (up to 50,000 rows / 100 MiB, scoped to the active grant).
 */
export async function exportExplorerLogs(
  input: ExportExplorerLogsInput,
  opts?: Readonly<{ signal?: AbortSignal; fetch?: typeof fetch }>,
): Promise<ExportExplorerLogsResult> {
  const fetchFn = opts?.fetch ?? fetch;
  const accept = input.format === "csv" ? "text/csv" : "application/x-ndjson";
  const res = await fetchFn("/v1/explorer/export", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      accept,
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    const r = data && typeof data === "object" ? (data as Record<S, unknown>) : {};
    const inner = r.error && typeof r.error === "object" ? (r.error as Record<S, unknown>) : r;
    throw new Error(
      typeof inner.message === "string" && inner.message ? inner.message : `HTTP ${res.status}`,
    );
  }
  const blob = await res.blob();
  const contentType = res.headers.get("content-type") ?? `${accept}; charset=utf-8`;
  const filename = parseDownloadFilename(
    res.headers.get("content-disposition"),
    `thermite-explorer-export.${input.format}`,
  );
  const maxRowsHdr = Number(res.headers.get("x-thermite-export-max-rows") ?? "");
  const maxBytesHdr = Number(res.headers.get("x-thermite-export-max-bytes") ?? "");
  const maxRows = Number.isFinite(maxRowsHdr) && maxRowsHdr > 0 ? maxRowsHdr : MAX_EXPORT_ROWS;
  const maxBytes = Number.isFinite(maxBytesHdr) && maxBytesHdr > 0 ? maxBytesHdr : MAX_EXPORT_BYTES;

  let truncationNotice: ExplorerExportTruncationNotice | undefined;
  if (input.format === "jsonl" && blob.size > 0) {
    const tailText = await blob.slice(Math.max(0, blob.size - 1024)).text();
    const lines = tailText.trimEnd().split(/\r?\n/);
    const lastLine = lines.at(-1)?.trim();
    if (lastLine?.includes("_thermiteExportNotice")) {
      try {
        const parsed = ExplorerExportTruncationNoticeSchema.safeParse(JSON.parse(lastLine));
        if (parsed.success) truncationNotice = parsed.data;
      } catch {
        // Tail slice was not a JSONL truncation trailer.
      }
    }
  }

  return {
    blob,
    filename,
    contentType,
    bytesWritten: blob.size,
    truncated: Boolean(truncationNotice),
    ...(truncationNotice ? { truncationNotice } : {}),
    maxRows,
    maxBytes,
  };
}
export const getAttemptDiff = (
  runId: S,
  attemptId: S,
  compareTo?: AttemptDiffCompareTo,
): Promise<AttemptDiffResult> =>
  createAppClient().call("attempts.diff", {
    runId,
    attemptId,
    ...(compareTo ? { compareTo } : {}),
  });
export const getRunCampaign = (runId: S, includeHistory?: B): Promise<RunCampaignInfo> =>
  createAppClient().call("runs.get_campaign", {
    runId,
    ...(includeHistory !== undefined ? { includeHistory } : {}),
  });
export const updateRunCampaign = (
  input: UpdateRunCampaignInput,
): Promise<UpdateRunCampaignResult> => createAppClient().call("runs.update_campaign", input);
export const addRunDirective = (runId: S, body: AddDirectiveInput) =>
  createAppClient().call("runs.directives_mutate", { runId, action: "add", ...body });
export const removeRunDirective = (runId: S, directiveId: S) =>
  createAppClient().call("runs.directives_mutate", { runId, action: "remove", directiveId });
export const setRunFrontier = (
  input: SetRunFrontierInput,
  client: ThermiteClient = createAppClient(),
): Promise<SetRunFrontierResult> => client.call("runs.set_frontier", input);
export const triggerTeacher = (
  input: TriggerTeacherInput,
  client: ThermiteClient = createAppClient(),
): Promise<TriggerTeacherResult> => client.call("runs.trigger_teacher", input);
export const listIdeas = (
  input: ListIdeasInput,
  client: ThermiteClient = createAppClient(),
): Promise<ListIdeasResult> => client.call("ideas.list", input);
export const enqueueIdea = (
  input: EnqueueIdeaInput,
  client: ThermiteClient = createAppClient(),
): Promise<EnqueueIdeaResult> => client.call("ideas.enqueue", input);
export const updateIdea = (
  input: UpdateIdeaInput,
  client: ThermiteClient = createAppClient(),
): Promise<UpdateIdeaResult> => client.call("ideas.update", input);
export const dismissIdea = (
  input: DismissIdeaInput,
  client: ThermiteClient = createAppClient(),
): Promise<DismissIdeaResult> => client.call("ideas.dismiss", input);
export const sendTerminalInput = (runId: S, data: S, laneId?: S): Promise<TerminalInputResult> =>
  createAppClient().call("terminal.input", {
    runId,
    ...(laneId ? { laneId } : {}),
    data,
  });
export const confirmBootstrap = (runId: S, body?: Omit<ConfirmBootstrapInput, "runId">) =>
  createAppClient().call("runs.confirm_bootstrap", { runId, ...body });
export const retryBootstrap = (runId: S, body?: Omit<RetryBootstrapInput, "runId">) =>
  createAppClient().call("runs.retry_bootstrap", { runId, ...body });
export const getBootstrapLog = async (runId: S): Promise<BootstrapLogResult> => {
  const res = await createAppClient().call("runs.bootstrap_log", { runId });
  return {
    runId: res.runId,
    entries: res.entries.map((entry, idx) => {
      const numericId =
        typeof entry.id === "number" && Number.isFinite(entry.id) ? entry.id : idx + 1;
      const seq =
        typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : undefined;
      const rawEntryId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
      const entryId = rawEntryId || `srv:${numericId}`;
      return {
        id: numericId,
        entryId,
        ...(seq !== undefined ? { seq } : {}),
        subject: typeof entry.subject === "string" ? entry.subject : "live",
        data: entry.data,
        at: normalizeIsoTimestamp(entry.at),
      };
    }),
  };
};
export const listKbCollections = (
  input: ListKbCollectionsInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<ListKbCollectionsResult> => client.call("kb.collections_list", input);
export const createKbCollection = (
  input: CreateKbCollectionInput,
  client: ThermiteClient = createAppClient(),
): Promise<CreateKbCollectionResult> => client.call("kb.collection_create", input);
export const updateKbCollection = (
  input: UpdateKbCollectionInput,
  client: ThermiteClient = createAppClient(),
): Promise<UpdateKbCollectionResult> => client.call("kb.collection_update", input);
export const getKbTree = (
  input: KbTreeInput,
  client: ThermiteClient = createAppClient(),
): Promise<KbTreeResult> => client.call("kb.tree", input);
export const searchKb = (
  input: SearchKbInput,
  client: ThermiteClient = createAppClient(),
): Promise<SearchKbResult> => client.call("kb.search", input);
export const writeKbItem = (
  input: WriteKbItemInput,
  client: ThermiteClient = createAppClient(),
): Promise<WriteKbItemResult> => client.call("kb.item_write", input);
export const getKbItem = (itemId: S | number, client: ThermiteClient = createAppClient()) =>
  client.call("kb.item_get", { itemId: String(itemId) });
export const updateKbItem = (
  input: UpdateKbItemInput,
  client: ThermiteClient = createAppClient(),
): Promise<UpdateKbItemResult> => client.call("kb.item_update", input);
export const deleteKbItem = (
  itemId: S | number,
  client: ThermiteClient = createAppClient(),
): Promise<DeleteKbItemResult> => client.call("kb.item_delete", { itemId: String(itemId) });
export const uploadKbItem = (
  input: UploadKbItemInput,
  client: ThermiteClient = createAppClient(),
): Promise<UploadKbItemResult> => client.call("kb.item_upload", input);
export const listKbGrants = (
  params?: InputOf<"kb.grants_list">,
  client: ThermiteClient = createAppClient(),
) =>
  client.call("kb.grants_list", {
    ...(params?.granteeCollection ? { granteeCollection: params.granteeCollection } : {}),
    ...(params?.targetCollection ? { targetCollection: params.targetCollection } : {}),
  });
export const grantKbCollection = (
  granteeCollection: S,
  targetCollection: S,
  client: ThermiteClient = createAppClient(),
) => client.call("kb.grant_create", { granteeCollection, targetCollection });
export const revokeKbGrant = (
  granteeCollection: S,
  targetCollection: S,
  client: ThermiteClient = createAppClient(),
) => client.call("kb.grant_revoke", { granteeCollection, targetCollection });
export const listTokens = (
  input: ListTokensInput = {},
  client: ThermiteClient = createAppClient(),
): Promise<ListTokensResult> => client.call("tokens.list", input);
export const createToken = (
  input: CreateTokenInput,
  client: ThermiteClient = createAppClient(),
): Promise<CreateTokenResult> => {
  const { capabilities, scope, ...rest } = input;
  return client.call("tokens.create", {
    ...rest,
    ...(capabilities ? { capabilities: [...capabilities] } : {}),
    ...(scope
      ? {
          scope: {
            ...(scope.campaignIds ? { campaignIds: [...scope.campaignIds] } : {}),
            ...(scope.runIds ? { runIds: [...scope.runIds] } : {}),
            ...(scope.collectionIds ? { collectionIds: [...scope.collectionIds] } : {}),
          },
        }
      : {}),
  });
};
export const revokeToken = (grantId: S, client: ThermiteClient = createAppClient()) =>
  client.call("tokens.revoke", { grantId });
export const updatePlugin = (
  client: ThermiteClient,
  input: PluginUpdateInput,
): Promise<PluginUpdateResult> =>
  client.call("plugins.update", input).then((res) => {
    invalidateClientQueries(client, ["plugins"]);
    invalidateActiveQueryTags(["plugins"]);
    return res;
  });
export const setPluginEnabled = (name: S, enabled: B) =>
  createAppClient()
    .call("plugins.set_enabled", { name, enabled })
    .then((res) => {
      invalidateActiveQueryTags(["plugins"]);
      return res;
    });
export const getSystemUpdates = (
  client: ThermiteClient = createAppClient(),
  input: SystemUpdatesInput = {},
  opts?: CachedCallOpts,
): Promise<SystemUpdatesResult> =>
  getClientQueryCache(client).fetch(
    stableQueryKey("system.updates", input),
    (signal) => client.call("system.updates", input, { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? METADATA_SWR_MS,
      tags: ["system-updates"],
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );
export const updateSettings = (
  input: UpdateSettingsInput,
  client: ThermiteClient = createAppClient(),
): Promise<SettingsResult> =>
  client.call("settings.update", input).then((res) => {
    invalidateClientQueries(client, ["settings"]);
    invalidateActiveQueryTags(["settings"]);
    return res;
  });

function normalizeIsoTimestamp(raw: unknown): S {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const d = new Date(Number(trimmed));
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return trimmed;
  }
  return new Date().toISOString();
}

let liveSeq = 0;
export function subscribeRunLive(
  runId: S,
  onEvent: (m: LiveMessage) => void,
  onStatus: (s: LiveStatus) => void,
  onSnapshot?: (snapshot: RunLiveSnapshot) => void,
): () => void {
  let disposed = false;
  let es: EventSource | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSeq = 0;

  const openStream = () => {
    if (disposed || es) return;
    onStatus("connecting");
    const base = `/v1/runs/${encodeURIComponent(runId)}/live`;
    const url = lastSeq > 0 ? `${base}?sinceSeq=${lastSeq}` : base;
    const next = new EventSource(url);
    es = next;

    next.addEventListener("connected", () => {
      if (!disposed && es === next) onStatus("open");
    });
    next.addEventListener("snapshot", (ev) => {
      if (disposed || es !== next) return;
      const raw = (ev as MessageEvent<S>).data;
      try {
        const parsed = JSON.parse(raw) as Partial<RunLiveSnapshot> | null;
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) return;
        const parsedLastSeq =
          typeof parsed.lastSeq === "number" && Number.isFinite(parsed.lastSeq)
            ? parsed.lastSeq
            : 0;
        if (parsedLastSeq > lastSeq) lastSeq = parsedLastSeq;
        if (!onSnapshot) return;
        const entries: RunLiveSnapshotEntry[] = [];
        for (const item of parsed.entries) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Partial<RunLiveSnapshotEntry>;
          if (typeof rec.subject !== "string") continue;
          const itemSeq = typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : 0;
          if (itemSeq > lastSeq) lastSeq = itemSeq;
          entries.push({
            seq: itemSeq,
            subject: rec.subject,
            data: rec.data,
            at: typeof rec.at === "number" && Number.isFinite(rec.at) ? rec.at : Date.now(),
          });
        }
        onSnapshot({
          runId: typeof parsed.runId === "string" ? parsed.runId : runId,
          lastSeq: parsedLastSeq,
          entries,
          truncated: Boolean(parsed.truncated),
          bytes:
            typeof parsed.bytes === "number" && Number.isFinite(parsed.bytes) ? parsed.bytes : 0,
        });
      } catch {
        // Ignore malformed SSE snapshot payload; subsequent live frames continue normally.
      }
    });
    next.addEventListener("live", (ev) => {
      if (disposed || es !== next) return;
      const raw = (ev as MessageEvent<S>).data;
      try {
        const p = JSON.parse(raw) as {
          id?: unknown;
          seq?: unknown;
          subject?: unknown;
          data?: unknown;
          at?: unknown;
        };
        const dataObj =
          p.data && typeof p.data === "object" && !Array.isArray(p.data)
            ? (p.data as Record<S, unknown>)
            : null;
        const seq =
          typeof p.seq === "number" && Number.isFinite(p.seq)
            ? p.seq
            : typeof dataObj?.liveSeq === "number" && Number.isFinite(dataObj.liveSeq)
              ? dataObj.liveSeq
              : undefined;
        if (seq !== undefined && seq > lastSeq) lastSeq = seq;
        const entryId =
          typeof p.id === "string" && p.id.trim()
            ? p.id.trim()
            : typeof dataObj?.entryId === "string" && dataObj.entryId.trim()
              ? dataObj.entryId.trim()
              : undefined;
        onEvent({
          id: ++liveSeq,
          ...(entryId ? { entryId } : {}),
          ...(seq !== undefined ? { seq } : {}),
          subject: typeof p.subject === "string" ? p.subject : "live",
          data: p.data,
          at: normalizeIsoTimestamp(p.at),
        });
      } catch {
        onEvent({ id: ++liveSeq, subject: "live", data: raw, at: new Date().toISOString() });
      }
    });
    next.onerror = () => {
      if (!disposed && es === next) onStatus("error");
    };
  };

  const closeStream = () => {
    if (es) {
      es.close();
      es = null;
    }
  };

  const clearHideTimer = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const onVisibility = () => {
    if (disposed || typeof document === "undefined") return;
    if (document.hidden) {
      if (hideTimer === null && es) {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!disposed && document.hidden) closeStream();
        }, HIDDEN_SSE_GRACE_MS);
      }
    } else {
      clearHideTimer();
      if (!es) openStream();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (typeof document === "undefined" || !document.hidden) {
    openStream();
  }

  return () => {
    disposed = true;
    clearHideTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
    closeStream();
  };
}

export function buildLogsLiveUrl(params: LogsLiveParams = {}): S {
  const qs = new URLSearchParams();
  if (params.sources) {
    for (const src of params.sources) qs.append("source", src);
  }
  if (params.streams) {
    for (const stream of params.streams) qs.append("stream", stream);
  }
  if (params.levels) {
    for (const level of params.levels) qs.append("level", level);
  }
  if (params.exclude) {
    for (const ex of params.exclude) qs.append("exclude", ex);
  }
  const scalars: readonly [S, S | undefined][] = [
    ["runId", params.runId],
    ["campaignId", params.campaignId],
    ["attemptId", params.attemptId],
    ["jobId", params.jobId],
    ["stepId", params.stepId],
    ["machineId", params.machineId],
    ["laneId", params.laneId],
    ["modelId", params.modelId],
    ["providerId", params.providerId],
    ["outcome", params.outcome],
    ["q", params.q],
  ];
  for (const [k, v] of scalars) {
    if (v) qs.set(k, v);
  }
  const query = qs.toString();
  return query ? `/v1/logs/live?${query}` : "/v1/logs/live";
}

const LOG_SOURCE_SET = new Set<string>(LOG_SOURCES);
const LOG_STREAM_SET = new Set<string>(LOG_STREAMS);
const LOG_LEVEL_SET = new Set<string>(LOG_LEVELS);

function optNullStr(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v === "string") return v;
  return undefined;
}

/** Fast structural validator for high-frequency SSE log frames (avoids Zod overhead per frame). */
function normalizeFastLogEntry(item: unknown): LogEntry | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const r = item as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    typeof r.atMs !== "number" ||
    !Number.isInteger(r.atMs) ||
    typeof r.seq !== "number" ||
    !Number.isInteger(r.seq) ||
    typeof r.source !== "string" ||
    !LOG_SOURCE_SET.has(r.source) ||
    typeof r.stream !== "string" ||
    !LOG_STREAM_SET.has(r.stream) ||
    typeof r.level !== "string" ||
    !LOG_LEVEL_SET.has(r.level) ||
    typeof r.message !== "string"
  ) {
    return null;
  }
  const runId = optNullStr(r.runId);
  const campaignId = optNullStr(r.campaignId);
  const attemptId = optNullStr(r.attemptId);
  const jobId = optNullStr(r.jobId);
  const stepId = optNullStr(r.stepId);
  const machineId = optNullStr(r.machineId);
  const laneId = optNullStr(r.laneId);
  const modelId = optNullStr(r.modelId);
  const providerId = optNullStr(r.providerId);
  const requestId = optNullStr(r.requestId);
  const outcome = optNullStr(r.outcome);
  if (
    runId === undefined ||
    campaignId === undefined ||
    attemptId === undefined ||
    jobId === undefined ||
    stepId === undefined ||
    machineId === undefined ||
    laneId === undefined ||
    modelId === undefined ||
    providerId === undefined ||
    requestId === undefined ||
    outcome === undefined
  ) {
    return null;
  }
  return {
    id: r.id,
    atMs: r.atMs,
    seq: r.seq,
    source: r.source as LogSource,
    stream: r.stream as LogStream,
    level: r.level as LogLevel,
    runId,
    campaignId,
    attemptId,
    jobId,
    stepId,
    machineId,
    laneId,
    modelId,
    providerId,
    requestId,
    outcome,
    message: r.message,
    ...(r.contentPreview === null || typeof r.contentPreview === "string"
      ? { contentPreview: r.contentPreview }
      : {}),
    ...(r.durationMs === null ||
    (typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs >= 0)
      ? { durationMs: r.durationMs }
      : {}),
    ...(typeof r.truncated === "boolean" ? { truncated: r.truncated } : {}),
    ...(r.meta && typeof r.meta === "object" && !Array.isArray(r.meta)
      ? { meta: r.meta as Record<string, unknown> }
      : {}),
  };
}

export function parseLogsLivePayload(raw: S): LogEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const candidates: unknown[] = [];
  if (Array.isArray(parsed)) {
    candidates.push(...parsed);
  } else {
    const rec = parsed as Record<S, unknown>;
    if (Array.isArray(rec.entries)) {
      candidates.push(...rec.entries);
    } else if (rec.entry && typeof rec.entry === "object") {
      candidates.push(rec.entry);
    } else {
      candidates.push(rec);
    }
  }
  const out: LogEntry[] = [];
  for (const item of candidates) {
    const normalized = normalizeFastLogEntry(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function subscribeLogsLive(
  params: LogsLiveParams,
  onEntry: (entry: LogEntry) => void,
  onStatus: (status: LiveStatus) => void,
): () => void {
  let disposed = false;
  let es: EventSource | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  const url = buildLogsLiveUrl(params);

  const openStream = () => {
    if (disposed || es) return;
    onStatus("connecting");
    const next = new EventSource(url);
    es = next;
    const deliver = (ev: Event) => {
      if (disposed || es !== next) return;
      const raw = (ev as MessageEvent<S>).data;
      if (typeof raw !== "string" || !raw) return;
      for (const entry of parseLogsLivePayload(raw)) {
        onEntry(entry);
      }
    };
    next.onopen = () => {
      if (!disposed && es === next) onStatus("open");
    };
    next.addEventListener("connected", () => {
      if (!disposed && es === next) onStatus("open");
    });
    next.addEventListener("log", deliver);
    next.addEventListener("entry", deliver);
    next.addEventListener("live", deliver);
    next.onmessage = deliver;
    next.onerror = () => {
      if (!disposed && es === next) onStatus("error");
    };
  };

  const closeStream = () => {
    if (es) {
      es.close();
      es = null;
    }
  };

  const clearHideTimer = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const onVisibility = () => {
    if (disposed || typeof document === "undefined") return;
    if (document.hidden) {
      if (hideTimer === null && es) {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!disposed && document.hidden) closeStream();
        }, HIDDEN_SSE_GRACE_MS);
      }
    } else {
      clearHideTimer();
      if (!es) openStream();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (typeof document === "undefined" || !document.hidden) {
    openStream();
  }

  return () => {
    disposed = true;
    clearHideTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
    closeStream();
  };
}
