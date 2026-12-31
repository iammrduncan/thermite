import type { ReadOnlyMount, WallCacheMount } from "../plugin/wall.ts";
import type { ActorRef } from "../policy/index.ts";
import type {
  FractionalCapabilities,
  GpuIsolationMode,
  ResourceLease,
  ResourcePoolEntry,
  RunParallelismConfig,
} from "./resources.ts";

export type RunMode = "hill_climb" | "goal" | "research";
export type RunStatus =
  "bootstrapping" | "awaiting_confirmation" | "running" | "paused" | "completed" | "closed";
export type BootstrapStatus = "running" | "proposed" | "confirmed" | "failed";
export type MetricDirection = "min" | "max";
export type GuardOp = "<" | "<=" | ">" | ">=" | "==";
export type MachineStatus = "online" | "draining" | "offline" | "retired";
export type JobKind =
  | "build"
  | "measure"
  | "experiment"
  | "worker_preview"
  | "self_test"
  | "prune_cache"
  | "artifact_op";
export type ExecutionRole = "judge" | "worker_preview" | "baseline" | "clean_room" | "prepare";
export type JobOutcome = "ok" | "invalid" | "crash_infra" | "timeout" | "cancelled";
export type JobStepKind = "build" | "check" | "goal";
export type JobStepOutcome = JobOutcome | "skipped";
export type RuntimeImagePolicyMode = "any" | "allowlist";
export type RunStartupStage =
  | "queued"
  | "waiting_machine"
  | "mirroring_repo"
  | "preparing_runtime"
  | "running_baseline"
  | "ready";
export type RuntimePrepareStatus = "preparing" | "ready" | "failed";
export type RuntimePrepareStage =
  "prepare_artifacts" | "prepare_image" | "allocate_device" | "verify_wall" | "ready";
export type ArtifactStorageTarget = "container_volume" | "runner_host";
export type MachineArtifactSource = "static" | "local" | "cached";
export type RuntimePrepareArtifactStage =
  "pending" | "downloading" | "verifying" | "cached" | "failed";
export type RuntimeMountDeltaKind = "added" | "modified" | "removed";
export type ModeRuntimePolicy = "none" | "optional" | "required";
export type ModeRuntimeRequirements = Readonly<{
  devicePolicy: ModeRuntimePolicy;
  wallPolicy: ModeRuntimePolicy;
  supportsRuntimeConfig: boolean;
  supportsBootstrapRuntime?: boolean;
  description?: string;
}>;
export type ResearchDecision = "support" | "refute" | "inconclusive" | "pivot" | "continue";
export type Certainty = "low" | "medium" | "high" | "verified";
export type AnswerGrade = "unanswered" | "minimal" | "solid" | "thorough" | "verified";
export const ANSWER_GRADE_RANK: Readonly<Record<AnswerGrade, number>> = {
  unanswered: 0,
  minimal: 1,
  solid: 2,
  thorough: 3,
  verified: 4,
};
export type ResearchQuestionKind = "question" | "hypothesis" | "claim";
export type RunGitMode = "remote_push" | "internal_mirror" | "internal_managed";
export type AdvisorRole = "auditor" | "teacher" | "reviewer";
/** Retained strictly for historical event replay (`advisor.completed { role: "strategist" }`). */
export type LegacyAdvisorRole = AdvisorRole | "strategist";
export type AuditFindingKind = "clean" | "note" | "defect" | "gaming";
export type DirectiveKind = "avoid" | "focus" | "constraint";
export type NeedResolution = "approve" | "decline" | "override" | "resume" | "dismiss";
export type AuditTimeoutAction = "proceed" | "need_owner";
export type VerdictOutcome = "pass" | "fail" | "improve" | "regress" | "neutral" | "invalid";
export type GitAction = "push" | "pr" | "tag" | "none";
export type ReasoningEffort = "default" | "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelRole = "worker" | "advisor" | "research" | "judge";
export type ModelApplyMode = "next_attempt" | "apply_now";
export type CampaignEditTier = "none" | "runtime" | "scope" | "judge" | "immutable";
export type CampaignRevisionTier = "initial" | "bootstrap" | "runtime" | "scope" | "judge";
export type EpochBaselineStatus = "pending" | "measured" | "failed";
export type GoalFrontierStage =
  "build_fail" | "build_ok_check_fail" | "check_ok_partial_goals" | "all_det_pass" | "pass";
export const GOAL_STAGE_RANK: Readonly<Record<GoalFrontierStage, number>> = {
  build_fail: 0,
  build_ok_check_fail: 1,
  check_ok_partial_goals: 2,
  all_det_pass: 3,
  pass: 4,
};
export const DEFAULT_GOAL_WIP_REPAIR_LIMIT = 3;
export const MAX_CAMPAIGN_REVISIONS = 50;
export const DEFAULT_WORKER_MAX_REGRESSION_PCT = 0.05 as const;
export const MAX_LANE_RECENT_SHELVED = 3 as const;
export const MAX_RUN_WORKER_BASELINES = 16 as const;
export const STAGE1_NO_SUBMIT_TURNS = 4 as const;
export const STAGE1_IDENTICAL_PREVIEW_ERROR_STREAK = 3 as const;
export const STAGE2_NO_SUBMIT_TURNS = 8 as const;
export const STAGE2_IDENTICAL_PREVIEW_ERROR_STREAK = 6 as const;
export const STAGE2_ADVISORY_NO_SUBMIT_TURNS = 12 as const;
export const STAGE2_ADVISORY_IDENTICAL_PREVIEW_ERROR_STREAK = 9 as const;
export const MAX_PENDING_RESEARCH_REQUESTS = 5 as const;
export const MAX_RESEARCH_REQUEST_BYTES = 1_024 as const;

export type WorkerResearchRequestUrgency = "low" | "normal" | "high";
export type WorkerResearchRequest = Readonly<{
  requestId: string;
  laneId: string;
  attemptId?: string;
  question: string;
  context?: string;
  urgency?: WorkerResearchRequestUrgency;
  requestedAt?: number;
}>;

export type LaneWorkingPhase =
  "idle" | "working" | "previewing" | "ready" | "blocked" | "awaiting_verdict";
export type LaneResetMode = "fresh_session" | "discard_wip" | "pause" | "resume";

export type SubmissionGateMode = "verified_preview" | "explicit_only";

export type BlockerCategory =
  | "missing_asset"
  | "env_broken"
  | "impossible_spec"
  | "toolchain_error"
  | "external_dependency"
  | "other";

export const GOAL_SCOPED_BLOCKER_CATEGORIES = [
  "missing_asset",
  "env_broken",
  "impossible_spec",
  "external_dependency",
] as const;

export function isGoalScopedBlockerCategory(category: BlockerCategory): boolean {
  return (
    category === "missing_asset" ||
    category === "env_broken" ||
    category === "impossible_spec" ||
    category === "external_dependency"
  );
}

type PT = "runs" | "lanes" | "machines" | "jobs" | "attempts" | "hypotheses" | "needs" | "ideas";
export type ProjectionTable = PT;
type NK1 =
  | "infra_paused"
  | "build_loop"
  | "planner_failed"
  | "research_oscillation"
  | "goal_stalled"
  | "worker_blocked";
type NK2 = "audit_hold" | "audit_timeout" | "approval" | "research_question_proposal" | "custom";
export type NeedKind = NK1 | NK2;

type RankMap = Readonly<Record<Certainty, number>>;
export const CERTAINTY_RANK: RankMap = { low: 0, medium: 1, high: 2, verified: 3 };
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
export const DEFAULT_CANCEL_GRACE_MS = 30_000;
export const DEFAULT_PREWARM_TIMEOUT_MS = 3_600_000;
export const MIN_UPFRONT_PREPARE_TIMEOUT_MS = 1_800_000;
export const DEFAULT_ARTIFACT_OP_TIMEOUT_MS = 60_000;
export const PREP_TOKEN_GRACE_MS = 60_000;
export const DEFAULT_TEACHER_INTERVAL_MS = 3_600_000;
export const DEFAULT_TEACHER_LEASE_MS = 300_000;
export const DEFAULT_IDENTICAL_ERROR_TEACHER_CADENCE = 5;
export const DEFAULT_RESEARCH_OSCILLATION_TEACHER_WINDOW = 3;
export const DEFAULT_RESEARCH_OSCILLATION_ESCALATION_CYCLES = 3;
export const DEFAULT_RESEARCH_OSCILLATION_MAX_BACKOFF_ROUNDS = 24;
export const DEFAULT_BREAKER_CONFIG = {
  infraCrashLimit: 3,
  auditTimeoutMs: 600_000,
  onAuditTimeout: "proceed" as AuditTimeoutAction,
  advisorCooldownMs: 60_000,
  defaultJobTimeoutMs: 600_000,
  goalWipRepairLimit: DEFAULT_GOAL_WIP_REPAIR_LIMIT,
  teacherIntervalMs: DEFAULT_TEACHER_INTERVAL_MS,
  teacherLeaseMs: DEFAULT_TEACHER_LEASE_MS,
  ideaLeaseMs: 900_000,
  harness: "libfx",
} as const;

type R<X> = Readonly<X>;
type Strs = readonly string[];
type Nums = Readonly<Record<string, number>>;
type Meta = Readonly<Record<string, unknown>>;
export type AuditFindingSeverity = "low" | "medium" | "high" | "critical";

export type NeedScope = R<{
  attemptId?: string;
  laneId?: string;
  hypothesisId?: string;
  questionId?: string;
  goalId?: string;
}>;
export type LaneLastPreview = R<{
  treeHash: string;
  commitRef: string;
  outcome: JobOutcome;
  /** Projected in `runs.get`: `!lane.wipTreeHash || lane.wipTreeHash === treeHash`. */
  matchesWorktree?: boolean;
  buildPassed?: boolean;
  checkPassed?: boolean;
  passedGoalIds?: Strs;
  failedGoalIds?: Strs;
  /** Bound target goal (required in Goal mode) or claimed idea (required in Hill-Climb mode). */
  targetGoalId?: string;
  targetIdeaId?: string;
  checksPassed?: number;
  checksTotal?: number;
  primary?: number;
  baselinePrimary?: number;
  /** Direction-signed percent: > 0 always means improvement in `metricDirection`. */
  relativeDeltaPct?: number;
  /** Set when worker preview runs on an asymmetric or shared/contended pool relative to Judge. */
  baselineCaveat?: string;
  guardsOk?: boolean;
  /** Projected from campaign score config in `runs.get` for accurate Hill-Climb sign/unit display. */
  metricUnit?: string;
  metricDirection?: MetricDirection;
  caseName?: string;
  machineId?: string;
  deviceLabel?: string;
  /** Projected in `runs.get` from run's judge pool & whether preview triggered Judge dispatch. */
  judgeLabel?: string;
  judgeUntouched?: boolean;
  errorHash?: string;
  /** Bounded, scrubbed excerpt of the first failing step / job error from this worker preview. */
  error?: string;
  /** Step identifier (`build`, `check`, or goal ID) that first failed in this worker preview. */
  failedStepId?: string;
  at: number;
}>;
export type LaneShelvedWip = R<{
  seq: number;
  ref: string;
  reason: string;
  primary?: number;
  baselinePrimary?: number;
  relativeDeltaPct?: number;
  /** Optional server-formatted metric delta summary (e.g. `"44.9 ms (+9.0%)"`). */
  metricSummary?: string;
  deviceLabel?: string;
  at: number;
}>;
export type NeedBlockerDetail = R<{
  category: BlockerCategory;
  laneId?: string;
  goalId?: string;
  deviceLabel?: string;
  evidence: string;
  judgeJobsWasted: number;
  /** Eligible unblocked public goals available for operator redirect in Goal mode. */
  alternateGoalIds?: Strs;
}>;
export type WorkerBaselineEntry = R<{
  judgeEpoch: number;
  championCommitRef: string;
  machineId: string;
  deviceIds: Strs;
  caseName?: string;
  primary: number;
  metrics?: Nums;
  measuredAt: number;
}>;
export type GitChampionPolicy = R<{ onChampion: GitAction; branch?: string; base?: string }>;
type Finding = {
  kind: AuditFindingKind;
  summary: string;
  severity?: AuditFindingSeverity;
  evidence?: string;
};
export type AuditFinding = R<Finding>;
type Caps1 = { maxTurns?: number; maxAttempts?: number; maxDurationMs?: number };
export type RunCaps = R<Caps1 & { maxSpendUsd?: number; maxFailedAttempts?: number }>;
type Metrics = { primary?: number; unit?: string; values?: readonly number[]; extra?: Nums };
export type MetricSamples = R<Metrics>;
type Verd = { outcome: VerdictOutcome; score?: number; metricDelta?: number; summary?: string };
export type Verdict = R<
  Verd & {
    metrics?: MetricSamples;
    details?: Meta;
    auditHold?: boolean;
    escalate?: boolean;
    answerGrade?: AnswerGrade;
    confidence?: number;
    rationale?: string;
    decisionMeta?: Meta;
  }
>;
export type CpuCoreGroupKind = "p_core" | "e_core" | "standard";
export type CpuCpusetMethod = "cgroup_cpuset" | "taskset" | "none";
export type CpuCoreGroup = R<{
  kind: CpuCoreGroupKind;
  label: string;
  physicalCores: number;
  logicalCpus: readonly number[];
  primaryLogicalCpus: readonly number[];
  smtSiblings?: readonly (readonly number[])[];
}>;
export type CpuTopology = R<{
  physicalCores: number;
  logicalCpus: number;
  smtEnabled: boolean;
  hybrid: boolean;
  numaNodes: number;
  groups: readonly CpuCoreGroup[];
  cpusetEnforceable: boolean;
  cpusetMethod: CpuCpusetMethod;
  cpusetDetail?: string;
}>;
type Dev = {
  id: string;
  kind: string;
  name: string;
  cpuCores?: number;
  memoryBytes?: number;
  capabilities?: Strs;
  fractionalCapabilities?: FractionalCapabilities;
  parentDeviceId?: string;
  cpuTopology?: CpuTopology;
};
export type DeviceInfo = R<Dev>;
type MachResAlloc = {
  machineId: string;
  cpuCores?: number;
  memoryMb?: number;
  gpuCount?: number;
  gpuMemoryMb?: number;
  deviceIds?: Strs;
};
export type MachineResourceAllocation = R<MachResAlloc>;
type ResAlloc = {
  cpuCores?: number;
  memoryMb?: number;
  gpuCount?: number;
  gpuMemoryMb?: number;
  machineId?: string;
  machines?: readonly MachineResourceAllocation[];
  pools?: readonly ResourcePoolEntry[];
};
export type ResourceAllocation = R<ResAlloc>;
export type MetricSpec = R<{
  metric: string;
  direction?: MetricDirection;
  unit?: string;
  label?: string;
}>;
export type GuardMetric = R<{
  metric: string;
  op: GuardOp;
  value: number;
  label?: string;
}>;
type Tel = {
  id: string;
  utilizationPct?: number;
  memoryUsedBytes?: number;
  memoryFreeBytes?: number;
  temperatureC?: number;
  allocatedMilliShare?: number;
  activeSlots?: number;
  isolationMode?: GpuIsolationMode;
};
export type DeviceTelemetry = R<Tel & { drained: boolean }>;
export type MachineDeviceProbe = R<{
  ok: boolean;
  devicePluginId: string;
  probes: Readonly<Record<string, string>>;
  detail?: string;
}>;
export type MachineRuntimeCapabilities = R<{
  containerEngine?: "podman" | "docker" | "none";
  cdiReady?: boolean;
  allowDockerfileBuild?: boolean;
  imagePolicyMode?: RuntimeImagePolicyMode;
  requireDigestPin?: boolean;
  cacheUsedBytes?: number;
  cacheLimitBytes?: number;
  defaultImage?: string;
  artifactStorage?: ArtifactStorageTarget;
  artifactStorageLocked?: boolean;
  artifactCacheUsedBytes?: number;
  artifactCacheLimitBytes?: number;
  artifactProviders?: Strs;
  availableArtifactProviders?: Strs;
  artifactPluginsLocked?: boolean;
  ctrlLane?: boolean;
  notebooksSupported?: boolean;
  allowNotebookEgress?: boolean;
  allowHostHiddenInputs?: boolean;
}>;
export type MachineArtifactInfo = R<{
  name: string;
  kind: "file" | "dir" | "volume";
  sizeBytes?: number;
  available: boolean;
  provider?: string;
  source?: MachineArtifactSource;
  revision?: string;
  digest?: string;
  format?: string;
  storageTarget?: ArtifactStorageTarget;
  storage?: ArtifactStorageTarget;
  managed?: boolean;
  hasPickleWeights?: boolean;
  activeRuns?: number;
  verifiedAt?: string;
  tags?: Strs;
  lastUsedAt?: number;
}>;
export type JobStepSpec = R<{
  id: string;
  kind: JobStepKind;
  command: Strs;
  timeoutMs?: number;
  continueOnFail?: boolean;
  metric?: string;
}>;
export type JobStepResult = R<{
  id: string;
  kind: JobStepKind;
  outcome: JobStepOutcome;
  exitCode?: number | null;
  durationMs?: number;
  metrics?: MetricSamples;
  errorHash?: string;
  error?: string;
  detail?: string;
}>;
export type RuntimePrepareArtifactProgress = R<{
  artifact: string;
  provider?: string;
  stage: RuntimePrepareArtifactStage;
  bytesDone?: number;
  bytesTotal?: number;
  rateBps?: number;
  digest?: string;
  detail?: string;
}>;
export type RunStartupState = R<{
  stage: RunStartupStage;
  epoch: number;
  detail?: string;
  startedAt: number;
  updatedAt: number;
}>;
export type RunRuntimePrepareState = R<{
  status: RuntimePrepareStatus;
  stage?: RuntimePrepareStage;
  machineId?: string;
  image?: string;
  imageDigest?: string;
  cacheHit?: boolean;
  detail?: string;
  artifacts?: readonly RuntimePrepareArtifactProgress[];
  storageTarget?: ArtifactStorageTarget;
  judgeEpoch?: number;
  startedAt: number;
  updatedAt: number;
}>;
export type CampaignRuntimeMount = R<{
  artifact: string;
  target: string;
  env?: string;
  optional?: boolean;
  provider?: string;
  source?: string;
  revision?: string;
  files?: Strs;
  digest?: string;
}>;
export type RuntimeMountDeltaEntry = R<{
  artifact: string;
  kind: RuntimeMountDeltaKind;
  provider?: string;
  prevDigest?: string;
  nextDigest?: string;
  prevRevision?: string;
  nextRevision?: string;
  filesChanged?: boolean;
}>;
export type PendingArtifactSyncState = R<{
  judgeEpoch: number;
  mountsDigest: string;
  delta: readonly RuntimeMountDeltaEntry[];
  requiredMachineIds?: Strs;
  readyMachineIds?: Strs;
}>;
export type CampaignBuildCacheSpec = R<{
  enabled?: boolean;
  paths?: Strs;
  env?: Readonly<Record<string, string>>;
  maxGb?: number;
}>;
export type JobDispatchRuntimeMount = CampaignRuntimeMount;
export type JobDispatchRuntimeBuildCache = CampaignBuildCacheSpec;
export type JobDispatchRuntime = R<{
  image?: string;
  dockerfile?: string;
  dockerfileBytes?: string;
  context?: string;
  buildArgs?: Readonly<Record<string, string>>;
  tmpfsMb?: number;
  tmpfsExec?: boolean;
  maxProcs?: number;
  prepareTimeoutMs?: number;
  mounts?: readonly JobDispatchRuntimeMount[];
  hiddenArtifactMounts?: readonly JobDispatchRuntimeMount[];
  env?: Readonly<Record<string, string>>;
  hostEnvAllowlist?: Strs;
  buildCache?: JobDispatchRuntimeBuildCache;
  artifactPrepToken?: string;
  artifactPrepTokens?: Readonly<Record<string, string>>;
  controlUrl?: string;
}>;
export type CampaignRuntimeSpec = R<{
  image?: string;
  dockerfile?: string;
  dockerfileInline?: string;
  context?: string;
  buildArgs?: Readonly<Record<string, string>>;
  bootstrap?: boolean;
  guidance?: string;
  tmpfsMb: number;
  tmpfsExec: boolean;
  maxProcs: number;
  prepareTimeoutMs: number;
  mounts?: readonly CampaignRuntimeMount[];
  env?: Readonly<Record<string, string>>;
  hostEnvAllowlist?: Strs;
  buildCache?: CampaignBuildCacheSpec;
}>;
export type VerifiedCitationRecord = R<{
  sourceId: string;
  url: string;
  title: string;
  quote: string;
  claim?: string;
}>;
type Round = {
  decision: ResearchDecision;
  certainty: Certainty;
  summary: string;
  verifiedCitations?: readonly VerifiedCitationRecord[];
  rejectedCitationsCount?: number;
};
export type ResearchRoundEntry = R<Round & { recordedAt: number }>;
export type ResearchQuestionSpec = R<{
  id: string;
  text: string;
  kind?: ResearchQuestionKind;
  targetGrade?: AnswerGrade;
  grade?: AnswerGrade;
  proposedBy?: string;
}>;
export type ResearchWrapUpMode = "drain" | "immediate";
export type ResearchWrapUpReason =
  "target_grades_met" | "no_progress_cooldown" | "operator_requested";
export type ResearchProgressClock = R<{
  activeElapsedMs: number;
  lastResumedAt?: number;
  lastProgressAt: number;
  minDurationMs?: number;
  noProgressCooldownMs?: number;
  wrapUpRequestedAt?: number;
  wrapUpReason?: ResearchWrapUpReason;
  wrapUpMode?: ResearchWrapUpMode;
}>;
export type GitPreflightResult = R<{
  readable: boolean;
  pushable: boolean;
  resolvedGitMode: RunGitMode;
  pushCheckMethod?: "https_receive_pack" | "ssh_receive_pack" | "local_fs" | "none";
  clonePath?: string;
  warnings?: Strs;
  detail?: string;
  checkedAt?: number;
}>;
export type CampaignHandoffV1 = R<{
  schemaVersion: "thermite.handoff.v1";
  sourceRunId: string;
  campaignId?: string;
  mode: RunMode;
  completedAt?: number;
  completionReason?: string;
  gitRepoUrl?: string;
  gitCommitRef?: string;
  kbCollectionId?: string;
  summary?: string;
  proposedGoals?: readonly BootstrapGoalSpec[];
  verifiedRuntime?: CampaignRuntimeSpec;
  proposedOptimizations?: Strs;
  championAttemptId?: string;
  championMetric?: number;
  pctDelta?: number;
  informationalMetrics?: Readonly<Record<string, number>>;
}>;
type Sync = { attemptId: string; ok: boolean; ref?: string; prUrl?: string; error?: string };
export type GitSyncStatus = R<Sync & { syncedAt: number }>;
type Proj = { table: ProjectionTable; op: "upsert" | "delete"; id: string; runId?: string };
export type ProjectionOp = R<Proj & { data: unknown }>;
type JRec = { verdict: Verdict; judgePlugin: string; judgeVersion: string; judgedAt: number };
export type JudgedVerdictRecord = R<
  JRec & {
    rejudgeOf?: string;
    campaignRevision?: number;
    judgeEpoch?: number;
    judgeDigest?: string;
    runtimeImageDigest?: string;
    runtimeCacheHit?: boolean;
  }
>;
export type EpochBaselineState = R<{
  judgeEpoch: number;
  campaignRevision: number;
  baseCommitRef: string;
  status: EpochBaselineStatus;
  primary?: number;
  noiseFloor?: number;
  falsePositiveRate?: number;
  judgeDigest?: string;
  metrics?: Meta;
  stage?: GoalFrontierStage;
  passedGoalIds?: Strs;
  detail?: string;
  measuredAt?: number;
}>;
export type CampaignRevisionEntry = R<{
  revision: number;
  judgeEpoch: number;
  tier: CampaignRevisionTier;
  changedFields: Strs;
  reason?: string;
  actor: ActorRef;
  at: number;
  yamlSha256: string;
  pendingArtifactSync?: PendingArtifactSyncState;
}>;
type Task = { laneId: string; harness?: string; goal: string; parentAttemptId?: string };
export type LaneTask = R<Task & { editablePaths?: Strs; metadata?: Meta }>;
type TurnBase = { runId: string; epoch: number; mode: RunMode; model?: string };
export type TurnContext = Omit<LaneTask, "harness"> & R<TurnBase & { championAttemptId?: string }>;
type Dir1 = { id: string; kind: DirectiveKind; instruction: string; laneId?: string };
type Dir2 = { pathPattern?: string; condition?: string; sourceRole?: LegacyAdvisorRole | "owner" };
export type ScopedDirective = R<Dir1 & Dir2 & { createdAt?: number; expiresAt?: number }>;
export type TeacherRunLease = R<{
  token: string;
  startedAt: number;
  leaseUntil: number;
  reason: string;
  focusTopic?: string;
  consumedResearchRequestIds?: readonly string[];
}>;
export type JobHiddenRepoSpec = R<{
  repoUrl: string;
  commitRef: string;
  jobToken: string;
  mountAt?: string;
}>;
export type JobHiddenMountSpec = ReadOnlyMount;
export type JobHiddenFileSpec = R<{
  name: string;
  contentBase64: string;
}>;
export type UploadedAttemptArtifact = R<{
  name: string;
  sha256: string;
  bytes: number;
  mime: string;
}>;
export type JobEvalStage = "goal_judge" | "goal_clean_room" | "goal_baseline";
export type JobEvalContinuation = R<{
  stage: JobEvalStage;
  attemptId?: string;
  laneId?: string;
  commitRef: string;
  baseCommitRef?: string;
  judgeDigest?: string;
  campaignRevision?: number;
  judgeEpoch?: number;
  selectedGoalIds?: Strs;
  carriedForwardGoalIds?: Strs;
  carriedFromByGoal?: Readonly<Record<string, string>>;
  skipBuildByWatch?: boolean;
  skipCheckByWatch?: boolean;
  reviewStatus?: "passed" | "failed" | "pending" | "skipped";
  reviewFindingSummary?: string;
}>;
type Job1 = { jobId: string; runId: string; attemptId?: string; laneId?: string };
type Job2 = { commitRef?: string; deviceIds: Strs; kind: JobKind; deadlineAt: number };
type Job3 = {
  goalId?: string;
  goalIds?: Strs;
  rejudgeOf?: string;
  reason?: string;
  executionRole?: ExecutionRole;
  cacheMounts?: readonly WallCacheMount[];
  hiddenRepo?: JobHiddenRepoSpec;
  hiddenMounts?: readonly JobHiddenMountSpec[];
  hiddenFiles?: readonly JobHiddenFileSpec[];
  cleanRoom?: boolean;
  resourceLease?: ResourceLease;
  evalContinuation?: JobEvalContinuation;
};
export type JobSpec = R<Job1 & Job2 & Job3>;
type MS1 = { providerId?: string; providerKind?: string; modelId?: string };
type MSpec = MS1 & { effort?: ReasoningEffort; temperature?: number; topP?: number };
export type ModelSpec = R<MSpec>;
export type ModelSpecPatch = R<{ [K in keyof MSpec]?: MSpec[K] | null }>;
type MRoles<V> = Readonly<Partial<Record<ModelRole, V>>>;
type MLanes<V> = Readonly<Record<string, V>>;
type MP = ModelSpec | ModelSpecPatch | null;
type AdvModels1 = {
  teachers?: readonly ModelSpec[];
  combiner?: ModelSpec;
  combinerEnabled?: boolean;
};
type AdvModels2 = {
  auditor?: ModelSpec;
  reviewer?: ModelSpec;
};
export type AdvisorModelsConfig = R<AdvModels1 & AdvModels2>;
type AdvModelsPatch1 = {
  teachers?: readonly ModelSpec[] | null;
  combiner?: MP;
  combinerEnabled?: boolean | null;
};
type AdvModelsPatch2 = {
  auditor?: MP;
  reviewer?: MP;
};
export type AdvisorModelsConfigPatch = R<AdvModelsPatch1 & AdvModelsPatch2>;
type RMC1 = { default?: ModelSpec; fallback?: ModelSpec; roles?: MRoles<ModelSpec> };
export type RunModelConfig = R<
  RMC1 & { lanes?: MLanes<ModelSpec>; advisors?: AdvisorModelsConfig }
>;
type RMCP1 = { default?: MP; fallback?: MP; roles?: MRoles<MP> | null };
export type RunModelConfigPatch = R<
  RMCP1 & { lanes?: MLanes<MP> | null; advisors?: AdvisorModelsConfigPatch | null }
>;
type Prov1 = { providerId?: string; providerKind?: string; providerName?: string };
type Prov2 = { modelId: string; effort?: string; harness?: string };
export type AttemptModelProvenance = R<Prov1 & Prov2>;
export type GoalKind = "deterministic" | "llm" | "hybrid";
export type BootstrapGoalSpec = R<{
  id: string;
  run: string;
  metric?: string;
  op?: GuardOp;
  value?: number;
  review?: boolean;
  watchPaths?: Strs;
  dependsOn?: Strs;
  kind?: GoalKind;
  rubric?: string;
  judgeId?: string;
  hidden?: boolean;
}>;
type BProp1 = {
  yaml: string;
  summary: string;
  rationale?: string;
  inspectedFiles?: Strs;
};
type BProp2 = {
  build?: string;
  run?: string;
  check?: string;
  metric?: string;
  direction?: MetricDirection;
  goals?: readonly BootstrapGoalSpec[];
  secondaryMetrics?: readonly MetricSpec[];
  tertiaryMetrics?: readonly MetricSpec[];
  guards?: readonly GuardMetric[];
  editablePaths?: Strs;
  device?: string;
  runtime?: CampaignRuntimeSpec;
};
export type BootstrapProposal = R<BProp1 & BProp2>;
type BState1 = {
  status: BootstrapStatus;
  objective?: string;
  repoUrl?: string;
  stage?: string;
  attempt: number;
  startedAt: number;
  updatedAt: number;
};
type BState2 = {
  proposal?: BootstrapProposal;
  error?: string;
  feedback?: string;
  model?: AttemptModelProvenance;
};
export type RunBootstrapState = R<BState1 & BState2>;
export type RunBriefingEntry = R<{
  itemId?: number;
  collectionId?: string;
  title: string;
  content: string;
  kind?: string;
  version?: number;
}>;
export type RunKbConfig = R<{
  collectionId?: string;
  readableCollections?: Strs;
  ownRunOnly?: boolean;
  briefing?: readonly RunBriefingEntry[];
}>;
type Usage1 = { inputTokens: number; outputTokens: number; cacheReadTokens: number };
type Usage2 = { cacheWriteTokens: number; reasoningTokens?: number; costUsd: number | null };
export type UsageTotals = R<Usage1 & Usage2 & { calls: number }>;
type Cfg1 = { mode: RunMode; live: boolean; gitPolicy: GitChampionPolicy; harness?: string };
type Cfg2 = { infraCrashLimit?: number; identicalBuildLimit?: number };
type Cfg3 = { oscillationRounds?: number; auditTimeoutMs?: number; advisorCooldownMs?: number };
type Cfg4 = {
  onAuditTimeout?: AuditTimeoutAction;
  defaultJobTimeoutMs?: number;
  goalWipRepairLimit?: number;
  goalStallLimit?: number;
  teacherIntervalMs?: number;
  teacherLeaseMs?: number;
  ideaLeaseMs?: number;
  caps?: RunCaps;
  resources?: ResourceAllocation;
  parallelism?: RunParallelismConfig;
  models?: RunModelConfig;
  kb?: RunKbConfig;
  dismissedDirectiveIds?: Strs;
  requireRemotePush?: boolean;
};
export type RunConfig = R<Cfg1 & Cfg2 & Cfg3 & Cfg4>;
export type RunConfigPatch = Omit<Partial<RunConfig>, "models" | "goalWipRepairLimit"> &
  R<{ models?: RunModelConfigPatch | null; goalWipRepairLimit?: number | null }>;
