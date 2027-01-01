import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createUser, fromSeed } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import {
  CAMPAIGN_HANDOFF_V1_PATH,
  type CoreActionName,
  type DoorExecutor,
  type InputOf,
  type OutputOf,
  type PluginActionBinding,
  parseCampaignHandoffV1,
} from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import {
  hasCampaignHiddenEvaluation,
  normalizeManifestResearchQuestions,
  selectNextGoalForLane,
} from "@thermite/core/campaign";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { validateSafeRepoUrl } from "@thermite/core/git";
import {
  type ArtifactStorageTarget,
  type AttemptModelProvenance,
  allocateCpuSetForJob,
  buildDefaultBuildCacheEnv,
  type CampaignHandoffV1,
  type CampaignRuntimeMount,
  type ControlState,
  canAdmitJobOnMachine,
  canonicalDevicePool,
  canWrapUpResearch,
  computePoolSlots,
  DEFAULT_ARTIFACT_OP_TIMEOUT_MS,
  DEFAULT_BREAKER_CONFIG,
  DEFAULT_BUILD_CACHE_MOUNT_PATH,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_PREWARM_TIMEOUT_MS,
  DEFAULT_WORKER_MAX_REGRESSION_PCT,
  deviceMatchesPool,
  type ExecutionRole,
  type ExternalMachineLease,
  filterMachinesByIsolationPreference,
  formatGitDeliveryNote,
  type GpuIsolationMode,
  getAllocationForMachine,
  getMachineAllocations,
  getMachineCpuTopology,
  getPinnedMachineIds,
  HILL_CLIMB_MAX_FAILED_COMPLETION_REASON,
  HILL_CLIMB_TARGET_COMPLETION_REASON,
  hasHeldPassingGoalAttempt,
  type IdeaState,
  isConfiguredWorkerLaneId,
  isContainerIsolatedMachine,
  isGpuDevicePool,
  isHillClimbMaxFailedAttemptsReached,
  isHillClimbMetricTargetMet,
  isLanePoolRole,
  isMachineEligible,
  isTerminalRun,
  isUsableAttemptBase,
  type JobHiddenFileSpec,
  type JobHiddenRepoSpec,
  type JobOutcome,
  type JobSpec,
  type JobState,
  type LaneShelvedWip,
  type MachineResourceAllocation,
  type MachineState,
  type MetricSamples,
  MIN_UPFRONT_PREPARE_TIMEOUT_MS,
  type ModelApplyMode,
  type ModelRole,
  type ModelSpec,
  machineMatchesDevicePool,
  PREP_TOKEN_GRACE_MS,
  type ResourceAllocation,
  type ResourceLease,
  type ResourcePoolEntry,
  type RunGitMode,
  type RunParallelismConfig,
  type RunStartupStage,
  type RunState,
  type RuntimePrepareStage,
  resolveBreakerConfig,
  resolveGoalBaseAttemptId,
  resolveGoalBaseCommitRef,
  resolveGoalExecutionBase,
  resolveModeRuntimeRequirements,
  resolvePoolCpuSet,
  resolvePoolPrecedence,
  resolveRunModelSpec,
  type StoredEvent,
  sanitizeJobError,
  sanitizeJobExcerpt,
  selectNextIdea,
  toGpuMilliShare,
  validateMachineCpuPools,
  WHOLE_GPU_MILLI_SHARE,
} from "@thermite/core/machine";
import {
  type AgentExtensionApprovalRecord,
  type AttributedHarnessEvent,
  type CampaignExtensions,
  createPluginHost,
  type HarnessPlugin,
  isSafeBuildCacheVolumeName,
  type MachineArtifactOpRequest,
  type MachineArtifactOpResult,
  PluginHookTimeoutError,
  type PluginHookTimeoutRunner,
  type PluginHost,
  type PluginManifest,
  type PluginSetup,
  type PluginSql,
  type WallCacheMount,
  type WallPlugin,
  type WallSelfTestReport,
  type Zone,
} from "@thermite/core/plugin";
import type { ActorRef, PolicyGrant } from "@thermite/core/policy";
import {
  PRICING_SETTING_KEY,
  type PricingSettings,
  resolvePricingSettings,
} from "@thermite/core/providers";
import { compareSemver, parseSemver, type SystemRegistryKey } from "@thermite/core/registries";
import {
  DEFAULT_AGENT_TRACE_TURN_MAX_BYTES,
  type LogLevel,
  type ObservabilitySettings,
  resolveObservabilitySettings,
} from "@thermite/core/telemetry";
import {
  createLibfxHarnessPlugin,
  createPgHarnessPersistence,
  DEFAULT_STALL_MS,
  laneSessionId,
} from "@thermite/harness-libfx";
import { createJoinToken } from "./auth/index.ts";
import {
  type ControlBus,
  createNatsControlBus,
  type DispatchJobOptions,
  isControlLaneJob,
  type JobDispatchLimits,
  type JobDispatchPayload,
  type JobDispatchRuntime,
  type JobResultMessage,
  type MachineHeartbeatMessage,
  type NatsRunnerEntry,
  renderNatsUsersConfig,
  writeNatsConfigAtomic,
} from "./bus/index.ts";
import {
  type CampaignManifest,
  computeHostProportionalLimits,
  createJudgeSnapshot,
  createMatmulSampleBareRepo,
  type JudgeSnapshot,
  MATMUL_CPU_JUDGE_FILES,
  parseCampaignYaml,
} from "./campaigns/index.ts";
import {
  executeLaneResetPlan,
  type OnLaneReset,
  validateLaneResetRequest,
} from "./door/handlers.ts";
import { getAttemptDiff } from "./door/run-data.ts";
import {
  type AABlock,
  type ArchivedSource,
  type BlockedSeed,
  BootstrapLogBuffer,
  buildGoalStepSpecs,
  buildIdeaQueueTools,
  buildReadOnlyWorkspaceTools,
  ControlShutdownDetachError,
  classifyModelTurnError,
  createAdvisorRunner,
  createCampaignEngine,
  createJudgeGeneratorModelCaller,
  createKbBridge,
  createTrialRecoveryTracker,
  type EngineAuditEntry,
  type EngineKbContext,
  type EngineKbRole,
  evaluateGoalSteps,
  evaluateGuards,
  extractCampaignExtensions,
  extractExtraMetrics,
  extractSafeManifestMeta,
  fetchAndArchiveSeeds,
  formatModelSpecLabel,
  type HarnessModelConfig,
  hasExplicitStallPauseLimit,
  hasUnpinnedCpuWorkloadOnMachine,
  type JobRunContext,
  type JobRunner,
  type JobRunResult,
  type KbBridgeRole,
  loadAgentExtensionApprovals,
  loadOfflineMode,
  MAX_ARCHIVED_SOURCES_PER_RUN,
  type PendingJudgeWaitsMap,
  type PriorSessionCompactionState,
  parseArchivedSourceFromKb,
  planResearchLanes,
  type ReadAttemptDiffInput,
  type ReadAttemptLogsInput,
  type RecordAdvisorHookInput,
  type RecordResearchHookInput,
  type ResearchArchiveOrigin,
  type ResearchArchiveSourceResult,
  type ResearchCitation,
  type ResolvedAttemptModel,
  RunLiveBuffer,
  RunSteeringRegistry,
  registerDefaultJudge,
  runAACalibration,
  runTeacherBootstrap,
  STATISTICAL_JUDGE_ID,
  type StatisticalJudgeOptions,
  sanitizeJobStepResults,
  serializeArchivedSourceForKb,
  sleepWithAbort,
  type TransientRetryConfig,
} from "./engine/index.ts";
import {
  assertSafeLocalGitPath,
  createGitCredentialStore,
  type GitPreflightCache,
} from "./git/index.ts";
import { hiddenMirrorRepoId, isHiddenMirrorRepoId } from "./git-http.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./kb/index.ts";
import {
  abortSlotTurns,
  type BootstrapSlot,
  clearSlotTurn,
  getSlotTrialDone,
  type LaneHandle,
  type LaneTopologyEntry,
  type RunCoordinatorSlot,
  registerSlotTurn,
  setSlotTrialDone,
} from "./lib/coordinator-slot.ts";
import {
  type Clock,
  createSystemClock,
  createTaskScope,
  type TaskScope,
} from "./lib/task-scope.ts";
import {
  createDashboardsPlugin,
  DASHBOARDS_PLUGIN_MANIFEST,
} from "./plugins/dashboards/src/index.ts";
import {
  createGitSyncPlugin,
  GIT_SYNC_MANIFEST,
  type GitSyncProvidedApi,
  type LiveGitSettings,
} from "./plugins/git-sync/index.ts";
import {
  createPluginSlugMutex,
  derivePluginSlugFromSource,
  loadPluginFromDisk,
  PLUGIN_SLUG_STRICT_RE,
  parseEnablePluginsEnv,
  partitionPluginSecretSettings,
  removePluginOverlay,
  resolveEffectivePluginDir,
  resolvePluginsDir,
  restorePluginSecrets,
  scrubPlaintextPluginSettingsRow,
  sealAndStripPluginSecretSettings,
  verifyRegisteredJudges,
} from "./plugins/loader.ts";
import {
  createNatsPlugin,
  NATS_PLUGIN_MANIFEST,
  type NatsPrincipalEntry,
} from "./plugins/nats/index.ts";
import { createNotebooksPlugin, NOTEBOOKS_PLUGIN_MANIFEST } from "./plugins/notebooks/src/index.ts";
import {
  createThermyPlugin,
  isEnvTruthy,
  THERMY_PLUGIN_MANIFEST,
} from "./plugins/thermy/src/index.ts";
import {
  createWebPlugin,
  WEB_PLUGIN_MANIFEST,
  type WebProvidedApi,
} from "./plugins/web/src/index.ts";
import {
  createProviderModelCache,
  createProviderStore,
  getProviderCatalogEntry,
  type ProviderAuthCoordinator,
  type ProviderModelCache,
  type ProviderStore,
} from "./providers/index.ts";
import {
  createEventReactorHost,
  type EventReactorHost,
  type ReactorCausalMeta,
} from "./record/event-reactors.ts";
import {
  type CloseablePluginSql,
  type ControlRecord,
  createEffectRouter,
  createPgSql,
  createPluginSql,
  type EffectRouter,
  type GitSyncEffect,
  migrateControlDb,
  type RouterAdvisorEffect,
  redactHiddenLiveDelta,
} from "./record/index.ts";
import type { SystemRegistryClient } from "./registries.ts";
import {
  computeRemainingResources,
  extractMachineResources,
  formatMachineResourcesSummary,
  formatRemainingResourcesSummary,
  formatRequestedResources,
  getMatchingGpuDevices,
  machineHasRemainingHeadroom,
  machineMatchesResources,
} from "./resources.ts";
import { createSecretsStore } from "./secrets.ts";
import { type ControlServer, createControlServer } from "./server.ts";
import {
  backfillLlmPerfColumns,
  createLlmExchangeStore,
  createLogIngestWriter,
  createMetricRollupWriter,
  createTelemetryQueryStore,
  type LlmExchangeStore,
  type LogIngestWriter,
  startTelemetryGcTask,
} from "./telemetry/index.ts";
import {
  commitTrialChanges,
  createJailedFs,
  createWallMicrosandboxPlugin,
  createWallOsPlugin,
  createWallToolsPlugin,
  createWorktreeManager,
  resolveBareRef,
  selectWallPlugin,
} from "./walls/index.ts";

export const CONTROL_CLOCK_TICK_MS = 5_000;
export const DEFAULT_BOOT_GRACE_MS = Math.max(60_000, DEFAULT_HEARTBEAT_TIMEOUT_MS * 2);

export type ControlWallMode = "wall-tools" | "wall-os" | "wall-microsandbox";

export type ControlRuntimeOptions = Readonly<{
  databaseUrl?: string;
  natsUrl?: string;
  natsWsUpstreamUrl?: string;
  natsUsersConfigPath?: string;
  omitJetstream?: boolean;
  dataDir?: string;
  controlRequestsDir?: string;
  secretKeyPath?: string;
  host?: string;
  port?: number;
  wallMode?: ControlWallMode;
  noAuthLoopback?: boolean;
  busCaPemPath?: string;
  publicControlUrl?: string;
  portalDistDir?: string;
  pluginsDir?: string;
  enablePlugins?: readonly string[];
  sql?: PluginSql;
  bus?: ControlBus;
  harness?: HarnessPlugin;
  wall?: WallPlugin;
  fetch?: typeof fetch;
  resolveHost?: (host: string) => Promise<readonly string[]>;
  allowLoopbackGit?: boolean;
  gitPreflightCache?: GitPreflightCache;
  registryClient?: SystemRegistryClient;
  registryFetch?: typeof fetch;
  resolveRegistryHost?: (host: string) => Promise<readonly string[]>;
  allowLoopbackRegistryForTests?: boolean;
  registryRepoRoot?: string;
  bundledRegistryPaths?: Readonly<Partial<Record<SystemRegistryKey, string | null>>>;
  controlVersion?: string;
  judgeOptions?: StatisticalJudgeOptions;
  connectRetries?: number;
  retryDelayMs?: number;
  maxAttemptsPerRun?: number;
  maxResearchConcurrency?: number;
  hillClimbBlocks?: number;
  jobTimeoutMs?: number;
  trialPollMs?: number;
  transientRetry?: TransientRetryConfig;
  autoResumeRuns?: boolean;
  clock?: Clock;
  clockTickMs?: number;
  bootGraceMs?: number;
  infraAutoRecoverBaseMs?: number;
  onLog?: (msg: string) => void;
}>;

export type ControlRuntimeHandle = Readonly<{
  server: ControlServer;
  kb: KnowledgeStore;
  url: string;
  port: number;
  dataDir: string;
  wallId: string;
  wallProof: WallSelfTestReport;
  natsUsersConfigPath: string;
  pluginHost: PluginHost;
  getAgentExtensionApprovals(): Promise<readonly AgentExtensionApprovalRecord[]>;
  isOfflineMode(): Promise<boolean>;
  activeRunIds(): readonly string[];
  drainEffects(): Promise<void>;
  close(): Promise<void>;
}>;

export type InitNatsAuthOptions = Readonly<{
  dataDir?: string;
  natsUsersConfigPath?: string;
  omitJetstream?: boolean;
  runners?: readonly NatsRunnerEntry[];
  force?: boolean;
}>;

export type InitNatsAuthResult = Readonly<{
  controlPubKey: string;
  systemPubKey: string;
  usersConfigPath: string;
}>;

export type MintLocalJoinTokenOptions = Readonly<{
  databaseUrl?: string;
  sql?: PluginSql;
  label?: string;
  ttlSeconds?: number;
  actorId?: string;
  nowMs?: number;
}>;

export type MintLocalJoinTokenResult = Readonly<{
  tokenId: string;
  token: string;
  label: string;
  expiresAt: string;
}>;

type PendingJob = {
  resolve: (res: JobResultMessage) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
};
type CachedRepo = {
  repoId: string;
  bareRepoPath: string;
  remoteUrl: string | null;
  gitCredentialId?: string | null;
  baseCommit?: string;
};
type CampaignRow = {
  campaign_id: string;
  name: string;
  mode: string;
  yaml: string;
  repo_url: string | null;
  git_credential_id?: string | null;
};

const execFileP = promisify(execFile);

async function runGitSimple(gitDir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileP(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.sshCommand=false",
      "-c",
      "protocol.ext.allow=never",
      "--git-dir",
      gitDir,
      ...args,
    ],
    { maxBuffer: 1024 * 1024 },
  );
  return stdout.trim();
}

function isNonExclusiveFractionalLease(lease?: ResourceLease): boolean {
  return (
    lease !== undefined &&
    lease.exclusive !== true &&
    lease.gpuMilliShare > 0 &&
    lease.gpuMilliShare < WHOLE_GPU_MILLI_SHARE &&
    lease.isolationMode !== "exclusive" &&
    lease.isolationMode !== "mig"
  );
}

function canAdmitExcludingJob(
  state: Pick<ControlState, "jobs">,
  machine: MachineState,
  lease: ResourceLease,
  excludeJobId?: string | readonly string[],
  externalLeases?: readonly ExternalMachineLease[],
) {
  if (!excludeJobId) return canAdmitJobOnMachine(state, machine, lease, externalLeases);
  const excluded =
    typeof excludeJobId === "string" ? new Set([excludeJobId]) : new Set(excludeJobId);
  if (excluded.size === 0) return canAdmitJobOnMachine(state, machine, lease, externalLeases);
  const filteredJobs = Object.fromEntries(
    Object.entries(state.jobs).filter(([id]) => !excluded.has(id)),
  );
  const filteredMachine = {
    ...machine,
    activeJobs: machine.activeJobs.filter((id) => !excluded.has(id)),
  };
  return canAdmitJobOnMachine({ jobs: filteredJobs }, filteredMachine, lease, externalLeases);
}

function resolvePoolDeviceIds(
  pool: ResourcePoolEntry | undefined,
  machine: MachineState,
): string[] {
  if (!pool) return [];
  const raw: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      raw.push(id);
    }
  };
  if (pool.devices?.length) {
    for (const d of pool.devices) add(d.deviceId);
  }
  if (pool.deviceIds?.length) {
    for (const id of pool.deviceIds) add(id);
  }
  if (raw.length === 0) return [];
  if (machine.devices.length === 0) return raw;
  const existing = new Set(machine.devices.map((d) => d.id));
  const matched = raw.filter((id) => existing.has(id));
  return matched.length > 0 ? matched : raw;
}

export type BuildJobResourceLeaseOptions = Readonly<{
  run: RunState | undefined;
  manifest: CampaignManifest;
  machine: MachineState;
  deviceIds: readonly string[];
  executionRole: "judge" | "worker_preview" | "baseline" | "clean_room" | "prepare";
  laneId?: string;
  poolId?: string;
  state?: Pick<ControlState, "jobs">;
  externalLeases?: readonly ExternalMachineLease[];
  excludeJobId?: string;
  /**
   * When `false`, validates static CPU pool configuration (e.g. Gate 5 `4A` `cpusetEnforceable`
   * and `1A` overlap checks) without locking a specific `cpusetCpus` slice yet, leaving
   * dynamic disjoint core selection to `scheduler.ts` `execJob` at admission time.
   * Defaults to `true`.
   */
  allocateCpuSet?: boolean;
}>;

export type BuildJobResourceLeaseResult =
  | Readonly<{ ok: true; lease: ResourceLease }>
  | Readonly<{ ok: false; reason: string; error: string; transient: boolean }>;

function poolHasExplicitCpuPin(pool: ResourcePoolEntry | undefined): boolean {
  return (
    pool !== undefined &&
    (pool.cpuSet !== undefined || pool.cpuCoreClass === "p_core" || pool.cpuCoreClass === "e_core")
  );
}

function poolWantsCpuSetAllocation(
  pool: ResourcePoolEntry | undefined,
  machine: Pick<MachineState, "devices">,
): boolean {
  if (!pool) return false;
  if (poolHasExplicitCpuPin(pool)) return true;
  return (
    pool.cpuSmtPolicy === "one_thread_per_core" &&
    getMachineCpuTopology(machine)?.cpusetEnforceable === true
  );
}

function isTransientCpuAllocationReason(
  reason: string,
  hasActiveOnMachine: boolean,
  transient?: boolean,
): boolean {
  if (transient === true || reason === "cpuset_unpinned_conflict") return true;
  return (
    hasActiveOnMachine &&
    (reason === "pool_cpu_capacity_exhausted" || reason.startsWith("insufficient_disjoint_cpus:"))
  );
}

function isPoolCpuPinnedForLease(
  run: RunState | undefined,
  manifest: CampaignManifest,
  machine: Pick<MachineState, "machineId" | "devices">,
  lease?: ResourceLease,
): boolean {
  if (!lease) return false;
  const pools = run?.config.resources?.pools ?? manifest.resources?.pools ?? [];
  if (pools.length === 0) return false;
  const pool = lease.poolId
    ? pools.find((p) => p.poolId === lease.poolId)
    : (pools.find((p) => p.machineId === machine.machineId) ?? pools.find((p) => !p.machineId));
  return poolWantsCpuSetAllocation(pool, machine);
}

function isDisjointCpuPinnedLeaseOrPool(
  run: RunState | undefined,
  manifest: CampaignManifest,
  machine: Pick<MachineState, "machineId" | "devices">,
  lease?: ResourceLease,
): boolean {
  if (!lease || lease.gpuMilliShare > 0) return false;
  if (lease.cpusetCpus !== undefined) return true;
  return isPoolCpuPinnedForLease(run, manifest, machine, lease);
}

function computePinnedPerSlotCpuCores(
  pool: ResourcePoolEntry,
  pools: readonly ResourcePoolEntry[],
  machine: Pick<MachineState, "machineId" | "devices">,
  parallelism: RunParallelismConfig | undefined,
  isWorkerPreview: boolean,
): number | undefined {
  const topo = getMachineCpuTopology(machine);
  const resolved = resolvePoolCpuSet(pool, topo);
  const resolvedCount =
    resolved.smtExclusive && topo ? resolved.physicalCores : resolved.cpus.length;
  const poolCpuBudget =
    pool.cpuCores !== undefined
      ? resolvedCount > 0
        ? Math.min(pool.cpuCores, resolvedCount)
        : pool.cpuCores
      : resolvedCount > 0
        ? resolvedCount
        : undefined;
  if (poolCpuBudget === undefined || poolCpuBudget <= 0) return undefined;
  let concurrency = 1;
  if (!isWorkerPreview && pool.role === "judge") {
    concurrency = Math.max(1, parallelism?.judgeConcurrency ?? 1);
  } else if (isLanePoolRole(pool.role)) {
    concurrency = 1;
  } else if (pool.role === "worker") {
    const workerPoolCount = Math.max(
      1,
      pools.filter(
        (p) => p.role === "worker" && (!p.machineId || p.machineId === machine.machineId),
      ).length,
    );
    concurrency = Math.max(1, Math.ceil((parallelism?.workerLanes ?? 1) / workerPoolCount));
  } else {
    concurrency = Math.max(
      1,
      (parallelism?.workerLanes ?? 1) + (parallelism?.judgeConcurrency ?? 1),
    );
  }
  return Math.max(1, Math.floor(poolCpuBudget / concurrency));
}

export function buildJobResourceLeaseResult(
  opts: BuildJobResourceLeaseOptions,
): BuildJobResourceLeaseResult {
  const { run, manifest, machine, deviceIds, executionRole, laneId, poolId } = opts;
  const gpuPool = isGpuDevicePool(manifest.device);
  const pools = run?.config.resources?.pools ?? manifest.resources?.pools ?? [];
  const parallelism = run?.config.parallelism ?? manifest.parallelism;
  const isWorkerPreview = executionRole === "worker_preview";
  const orderedPools = pools.length
    ? resolvePoolPrecedence(pools, isWorkerPreview ? { role: "worker", laneId } : { role: "judge" })
    : [];
  const hasDedicatedJudgePool = !isWorkerPreview && orderedPools.some((p) => p.role === "judge");
  const matchedPool =
    (poolId
      ? orderedPools.find(
          (p) =>
            p.poolId === poolId &&
            (!p.machineId || p.machineId === machine.machineId) &&
            (!hasDedicatedJudgePool || p.role === "judge"),
        )
      : undefined) ??
    orderedPools.find((p) => p.machineId === machine.machineId) ??
    orderedPools.find((p) => !p.machineId) ??
    orderedPools[0];

  const wantsCpuPin = poolWantsCpuSetAllocation(matchedPool, machine);
  const explicitPinRequested = poolHasExplicitCpuPin(matchedPool);
  const anyMachinePoolExplicitPin = pools.some(
    (p) => (!p.machineId || p.machineId === machine.machineId) && poolHasExplicitCpuPin(p),
  );
  if (pools.length > 0 && (wantsCpuPin || anyMachinePoolExplicitPin)) {
    const cpuVal = validateMachineCpuPools(pools, machine, { mode: manifest.mode });
    if (cpuVal.errors.length > 0) {
      const topo = getMachineCpuTopology(machine);
      const reason =
        !topo?.cpusetEnforceable && (explicitPinRequested || anyMachinePoolExplicitPin)
          ? "cpuset_unenforceable"
          : "invalid_cpu_pool";
      return {
        ok: false,
        reason,
        error: cpuVal.errors.join(" "),
        transient: false,
      };
    }
  }

  const poolDeviceIds = resolvePoolDeviceIds(matchedPool, machine);
  const effectiveDeviceIds = poolDeviceIds.length > 0 ? poolDeviceIds : [...deviceIds];
  const firstDev =
    effectiveDeviceIds.length > 0
      ? machine.devices.find((d) => d.id === effectiveDeviceIds[0])
      : undefined;
  const isMigDev = firstDev?.fractionalCapabilities?.migInstance === true;

  const demand = isWorkerPreview
    ? (parallelism?.workerDemand ?? parallelism?.experimentDemand)
    : (parallelism?.judgeDemand ?? parallelism?.experimentDemand);
  const slotRes = matchedPool
    ? computePoolSlots({
        pool: matchedPool,
        machine,
        demand,
        devicePool: manifest.device,
      })
    : undefined;
  const slotDivisor = Math.max(1, slotRes?.effectiveSlots ?? 1);
  let perSlotCpuCores: number | undefined;
  if (demand?.cpuCores !== undefined) {
    perSlotCpuCores = demand.cpuCores;
  } else if (wantsCpuPin && matchedPool) {
    perSlotCpuCores = computePinnedPerSlotCpuCores(
      matchedPool,
      pools,
      machine,
      parallelism,
      isWorkerPreview,
    );
  } else if (matchedPool?.cpuCores !== undefined) {
    perSlotCpuCores =
      slotDivisor > 1
        ? Math.max(0.25, Math.floor((matchedPool.cpuCores / slotDivisor) * 100) / 100)
        : matchedPool.cpuCores;
  }
  const perSlotMemoryMb =
    demand?.memoryMb ??
    (matchedPool?.memoryMb !== undefined
      ? slotDivisor > 1
        ? Math.max(256, Math.floor(matchedPool.memoryMb / slotDivisor))
        : matchedPool.memoryMb
      : undefined);
  const perSlotDiskMb =
    demand?.diskMb ??
    (matchedPool?.diskMb !== undefined
      ? slotDivisor > 1
        ? Math.max(256, Math.floor(matchedPool.diskMb / slotDivisor))
        : matchedPool.diskMb
      : undefined);

  let cpusetCpus: string | undefined;
  let cpuSmtExclusive: boolean | undefined;
  if (wantsCpuPin && opts.allocateCpuSet !== false && matchedPool) {
    const filteredState =
      opts.state && opts.excludeJobId
        ? {
            jobs: Object.fromEntries(
              Object.entries(opts.state.jobs).filter(([id]) => id !== opts.excludeJobId),
            ),
          }
        : opts.state;
    const alloc = allocateCpuSetForJob({
      pool: matchedPool,
      machine,
      cpuCores: perSlotCpuCores ?? 1,
      ...(filteredState ? { state: filteredState } : {}),
      ...(opts.externalLeases?.length ? { externalLeases: opts.externalLeases } : {}),
    });
    if (!alloc.ok) {
      const hasActive =
        (filteredState
          ? Object.values(filteredState.jobs).some(
              (j) => j.machineId === machine.machineId && j.status !== "finished",
            )
          : false) ||
        (opts.externalLeases?.some((ext) => ext.machineId === machine.machineId) ?? false);
      return {
        ok: false,
        reason: alloc.reason,
        error: `CPU core pinning failed for pool "${matchedPool.poolId}" on machine "${machine.machineId}": ${alloc.reason}`,
        transient: isTransientCpuAllocationReason(alloc.reason, hasActive, alloc.transient),
      };
    }
    cpusetCpus = alloc.cpusetCpus;
    cpuSmtExclusive = alloc.cpuSmtExclusive;
    if (perSlotCpuCores === undefined) {
      perSlotCpuCores = alloc.cpus.length;
    }
  }

  if (executionRole === "clean_room") {
    const cleanRoomGpuMilliShare =
      gpuPool && effectiveDeviceIds.length > 0
        ? WHOLE_GPU_MILLI_SHARE * effectiveDeviceIds.length
        : 0;
    const cleanRoomExclusive = !(cleanRoomGpuMilliShare === 0 && cpusetCpus !== undefined);
    return {
      ok: true,
      lease: {
        gpuMilliShare: cleanRoomGpuMilliShare,
        ...(perSlotCpuCores !== undefined ? { cpuCores: perSlotCpuCores } : {}),
        ...(cpusetCpus !== undefined ? { cpusetCpus } : {}),
        ...(cpuSmtExclusive !== undefined ? { cpuSmtExclusive } : {}),
        ...(perSlotMemoryMb !== undefined ? { memoryMb: perSlotMemoryMb } : {}),
        ...(perSlotDiskMb !== undefined ? { diskMb: perSlotDiskMb } : {}),
        ...(matchedPool?.poolId ? { poolId: matchedPool.poolId } : {}),
        ...(effectiveDeviceIds.length > 0 ? { deviceIds: [...effectiveDeviceIds] } : {}),
        exclusive: cleanRoomExclusive,
        ...(gpuPool && effectiveDeviceIds.length > 0
          ? { isolationMode: (isMigDev ? "mig" : "exclusive") as GpuIsolationMode }
          : {}),
      },
    };
  }

  let gpuMilliShare = 0;
  if (gpuPool && effectiveDeviceIds.length > 0) {
    if (demand?.gpuShare !== undefined) {
      gpuMilliShare = Math.max(0, toGpuMilliShare(demand.gpuShare));
    } else if (matchedPool?.devices?.length) {
      const devSpec =
        matchedPool.devices.find((d) => effectiveDeviceIds.includes(d.deviceId)) ??
        matchedPool.devices[0];
      gpuMilliShare =
        devSpec?.gpuMilliShare ??
        (devSpec?.gpuShare !== undefined
          ? toGpuMilliShare(devSpec.gpuShare)
          : WHOLE_GPU_MILLI_SHARE);
    } else if (matchedPool?.gpuShare !== undefined && matchedPool.gpuShare > 0) {
      gpuMilliShare = Math.min(WHOLE_GPU_MILLI_SHARE, toGpuMilliShare(matchedPool.gpuShare));
    } else {
      gpuMilliShare = WHOLE_GPU_MILLI_SHARE * effectiveDeviceIds.length;
    }
  }

  const isFractional = gpuMilliShare > 0 && gpuMilliShare < WHOLE_GPU_MILLI_SHARE;
  const supportsFractional = firstDev?.fractionalCapabilities?.supported === true;
  let exclusive: boolean | undefined;
  if (gpuMilliShare > 0) {
    if (
      manifest.mode === "hill_climb" &&
      !isWorkerPreview &&
      parallelism?.allowSharedJudgeTiming !== true &&
      !isMigDev
    ) {
      exclusive = true;
    } else if (
      demand?.exclusiveDevice === true ||
      gpuMilliShare >= WHOLE_GPU_MILLI_SHARE ||
      !supportsFractional
    ) {
      exclusive = true;
    } else if (isFractional) {
      exclusive = false;
    }
  } else if (cpusetCpus !== undefined) {
    exclusive = false;
  }

  let isolationMode: GpuIsolationMode | undefined;
  if (gpuMilliShare > 0) {
    if (slotRes) {
      isolationMode =
        slotRes.devices.find((d) => effectiveDeviceIds.includes(d.deviceId))?.isolationMode ??
        slotRes.devices[0]?.isolationMode;
    }
    if (!isolationMode) {
      if (exclusive || !isFractional) {
        isolationMode = isMigDev ? "mig" : "exclusive";
      } else {
        const modes = firstDev?.fractionalCapabilities?.modes ?? [];
        isolationMode = modes.includes("mig")
          ? "mig"
          : modes.includes("mps_soft")
            ? "mps_soft"
            : "unisolated_time_slice";
      }
    }
  }

  return {
    ok: true,
    lease: {
      gpuMilliShare,
      ...(perSlotCpuCores !== undefined ? { cpuCores: perSlotCpuCores } : {}),
      ...(cpusetCpus !== undefined ? { cpusetCpus } : {}),
      ...(cpuSmtExclusive !== undefined ? { cpuSmtExclusive } : {}),
      ...(perSlotMemoryMb !== undefined ? { memoryMb: perSlotMemoryMb } : {}),
      ...(perSlotDiskMb !== undefined ? { diskMb: perSlotDiskMb } : {}),
      ...(matchedPool?.poolId ? { poolId: matchedPool.poolId } : {}),
      ...(effectiveDeviceIds.length > 0 ? { deviceIds: [...effectiveDeviceIds] } : {}),
      ...(isolationMode ? { isolationMode } : {}),
      ...(exclusive !== undefined ? { exclusive } : {}),
    },
  };
}

export function buildJobResourceLease(opts: BuildJobResourceLeaseOptions): ResourceLease {
  const res = buildJobResourceLeaseResult(opts);
  if (!res.ok) {
    throw new ThermiteError(res.transient ? "CONFLICT" : "VALIDATION_ERROR", res.error);
  }
  return res.lease;
}

function computeDesiredCodeTopology(
  run: RunState,
  manifest: CampaignManifest,
): LaneTopologyEntry[] {
  const pools = run.config.resources?.pools ?? manifest.resources?.pools ?? [];
  const allocs = getMachineAllocations(run.config.resources);
  const explicitWorkerLanes =
    run.config.parallelism?.workerLanes ?? manifest.parallelism?.workerLanes;
  const lanePools = pools.filter((p) => isLanePoolRole(p.role));
  const workerOrSharedPools = pools.filter((p) => p.role === "worker" || p.role === "shared");
  const defaultCount = Math.max(
    1,
    explicitWorkerLanes ?? (lanePools.length > 0 ? lanePools.length : Math.max(allocs.length, 1)),
  );
  const count = Math.min(64, defaultCount);
  const out: LaneTopologyEntry[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    const laneId = `lane-${idx + 1}`;
    const exactPool = lanePools.find((p) => isLanePoolRole(p.role) && p.role.laneId === laneId);
    const rrPool =
      exactPool ??
      (workerOrSharedPools.length > 0
        ? workerOrSharedPools[idx % workerOrSharedPools.length]
        : undefined);
    const preferredMachineId =
      rrPool?.machineId ?? (allocs.length > 0 ? allocs[idx % allocs.length]?.machineId : undefined);
    out.push({
      laneId,
      ...(preferredMachineId ? { preferredMachineId } : {}),
      ...(rrPool?.poolId ? { poolId: rrPool.poolId } : {}),
    });
  }
  return out;
}

function buildRunHandoffV1(opts: {
  run: RunState;
  state: ControlState;
  manifest?: CampaignManifest;
  completedAt: number;
  completionReason?: string;
  gitCommitRef?: string;
}): CampaignHandoffV1 {
  const { run, state, manifest, completedAt, completionReason, gitCommitRef } = opts;
  const champAtt = run.championAttemptId ? state.attempts[run.championAttemptId] : undefined;
  const runIdeas = Object.values(state.ideas).filter((i) => i.runId === run.runId);
  const base: Record<string, unknown> = {
    schemaVersion: "thermite.handoff.v1",
    sourceRunId: run.runId,
    campaignId: run.campaignId,
    mode: run.mode,
    completedAt: Math.max(0, Math.trunc(completedAt)),
    ...(completionReason ? { completionReason } : {}),
    gitRepoUrl: `/git/runs/${run.runId}.git`,
    ...(gitCommitRef ? { gitCommitRef } : {}),
    ...(run.config.kb?.collectionId ? { kbCollectionId: run.config.kb.collectionId } : {}),
  };

  if (run.mode === "research") {
    const qs = run.researchQuestions ?? [];
    const gradedSummary = qs.length
      ? `${qs.length} research question(s); grades: ${qs.map((q) => `${q.id}=${q.grade ?? "unanswered"}`).join(", ")}`
      : `Research run "${run.runId}" completed (${Object.keys(run.hypotheses).length} hypothesis lane(s)).`;
    base.summary = gradedSummary;
    const proposedGoals = runIdeas
      .filter((i) => i.status === "queued" || i.status === "completed")
      .slice(0, 12)
      .map((i, idx) => ({
        id: `handoff-goal-${idx + 1}`,
        run: "true",
        kind: "llm" as const,
        rubric: `${i.title}${i.body ? `: ${i.body.slice(0, 500)}` : ""}`,
      }));
    if (proposedGoals.length > 0) base.proposedGoals = proposedGoals;
  } else if (run.mode === "goal") {
    base.summary = champAtt
      ? `Goal run completed with promoted champion ${champAtt.attemptId} (${champAtt.summary.slice(0, 200)}).`
      : `Goal run "${run.runId}" completed (${completionReason ?? "completed"}).`;
    if (manifest?.runtime) base.verifiedRuntime = manifest.runtime;
    const proposedOptimizations = runIdeas
      .filter((i) => i.status === "queued" || i.status === "completed")
      .map((i) => i.title.trim())
      .filter(Boolean)
      .slice(0, 20);
    if (proposedOptimizations.length > 0) base.proposedOptimizations = proposedOptimizations;
    if (champAtt) base.championAttemptId = champAtt.attemptId;
  } else {
    const championMetric = champAtt?.verdict?.metrics?.primary;
    const pctDelta = champAtt?.metricDelta ?? champAtt?.verdict?.metricDelta;
    const extra = champAtt?.verdict?.metrics?.extra;
    const infoList = manifest?.informationalMetrics ?? manifest?.tertiaryMetrics ?? [];
    const informationalMetrics: Record<string, number> = {};
    if (extra) {
      for (const spec of infoList) {
        const val = extra[spec.metric];
        if (typeof val === "number" && Number.isFinite(val)) {
          informationalMetrics[spec.metric] = val;
        }
      }
    }
    base.summary = champAtt
      ? `Hill-Climb run completed with champion ${champAtt.attemptId}${championMetric !== undefined ? ` (primary=${championMetric})` : ""}${pctDelta !== undefined ? ` (${pctDelta >= 0 ? "+" : ""}${pctDelta.toFixed(2)}%)` : ""}.`
      : `Hill-Climb run "${run.runId}" completed (${completionReason ?? "completed"}).`;
    if (champAtt) base.championAttemptId = champAtt.attemptId;
    if (typeof championMetric === "number" && Number.isFinite(championMetric)) {
      base.championMetric = championMetric;
    }
    if (typeof pctDelta === "number" && Number.isFinite(pctDelta)) {
      base.pctDelta = pctDelta;
    }
    if (Object.keys(informationalMetrics).length > 0) {
      base.informationalMetrics = informationalMetrics;
    }
  }

  return parseCampaignHandoffV1(base);
}

const CONTROL_ACTOR: ActorRef = {
  principalId: "control-runtime",
  principalKind: "operator_token",
};

function isActiveRuntimePrepareStatus(status: string | undefined): boolean {
  return status === "preparing" || status === "pulling" || status === "building";
}
const DEFAULT_AA_BLOCKS = [
  { a1: [10.0, 10.1, 9.9, 10.0], a2: [10.0, 10.05, 9.95, 10.0] },
  { a1: [10.0, 10.02, 9.98, 10.0], a2: [10.01, 9.99, 10.0, 10.0] },
  { a1: [10.0, 10.01, 9.99, 10.0], a2: [10.0, 10.0, 10.0, 10.0] },
] as const;
const WALL_MODES = new Set<ControlWallMode>(["wall-tools", "wall-os", "wall-microsandbox"]);
const SAFE_SHELL = /^[A-Za-z0-9._/:+-]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const EMPTY_EXEC_SHA256 = createHash("sha256").update(":").digest("hex");

const hasCode = (e: unknown, code: string) =>
  Boolean(e && typeof e === "object" && "code" in e && e.code === code);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const shQuote = (s: string) => (SAFE_SHELL.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
const isFile = (p: string) =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );
const sanitizeId = (raw: string, fallback: string) => {
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean && clean !== "." && !clean.includes("..") ? clean.slice(0, 64) : fallback;
};
const defaultDataDir = () => {
  const fromEnv = process.env.THERMITE_DATA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return existsSync("/var/lib/thermite") ? "/var/lib/thermite/data" : resolve(".thermite-data");
};
function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid THERMITE_PORT "${raw}"`);
  }
  return n;
}
function parseWallMode(raw: string | undefined): ControlWallMode {
  const val = (raw?.trim() || "wall-tools") as ControlWallMode;
  if (!WALL_MODES.has(val)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid THERMITE_WALL "${String(raw)}"`);
  }
  return val;
}
export function deriveWsFallbackUrl(publicUrl: string, wsPath = "/nats"): string {
  const raw = publicUrl.trim();
  const parsed = raw ? URL.parse(raw) : null;
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Invalid THERMITE_PUBLIC_URL "${publicUrl}": expected an http:// or https:// URL.`,
    );
  }
  const scheme = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const suffix = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  return `${scheme}//${parsed.host}${basePath}${suffix}`;
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((res) => {
    const onAbort = () => {
      clearTimeout(timer);
      res();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function retryStartup<T>(label: string, fn: () => Promise<T>, retries: number, ms: number) {
  let lastErr: unknown;
  const attempts = Math.max(1, retries + 1);
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) await sleep(ms);
    }
  }
  throw new ThermiteError(
    "INTERNAL",
    `Failed to connect to ${label} after ${attempts} attempt(s): ${errMsg(lastErr)}`,
  );
}
async function loadOrCreateNKey(filePath: string): Promise<{ seed: string; publicKey: string }> {
  const parse = (raw: string) => {
    const seed = raw.trim();
    const kp = fromSeed(new TextEncoder().encode(seed));
    return { seed, publicKey: kp.getPublicKey() };
  };
  try {
    return parse(await readFile(filePath, "utf8"));
  } catch (err) {
    if (!hasCode(err, "ENOENT")) throw err;
  }
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  try {
    await writeFile(filePath, `${seed}\n`, { flag: "wx", mode: 0o600 });
    await chmod(filePath, 0o600);
    return { seed, publicKey: kp.getPublicKey() };
  } catch (err) {
    if (hasCode(err, "EEXIST")) return parse(await readFile(filePath, "utf8"));
    throw err;
  }
}
async function runControlWallSelfTest(wall: WallPlugin): Promise<WallSelfTestReport> {
  const dir = await mkdtemp(join(tmpdir(), "thermite-control-wall-"));
  const [secretFile, stateDir, siblingDir] = [
    join(dir, "secret.key"),
    join(dir, "state"),
    join(dir, "sibling"),
  ];
  await mkdir(stateDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await writeFile(secretFile, `sentinel-${randomBytes(8).toString("hex")}`, { mode: 0o600 });
  await writeFile(join(siblingDir, "probe"), "sibling", "utf8");
  const srv = createServer((sock) => sock.destroy());
  const port = await new Promise<number>((res, rej) =>
    srv.once("error", rej).listen(0, "127.0.0.1", () => res((srv.address() as AddressInfo).port)),
  );
  try {
    return await wall.selfTest({
      secretFile,
      stateDir,
      siblingDir,
      blockedTcp: [{ host: "127.0.0.1", port }],
    });
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
}
async function resolveControlWall(wallMode: ControlWallMode, override?: WallPlugin) {
  if (override) {
    const avail = await override.probeAvailable();
    if (!avail.ok) {
      throw new ThermiteError("INTERNAL", `Wall "${override.id}" unavailable: ${avail.reason}`);
    }
    return override;
  }
  const list: WallPlugin[] =
    wallMode === "wall-os"
      ? [createWallOsPlugin()]
      : wallMode === "wall-microsandbox"
        ? [createWallMicrosandboxPlugin()]
        : [createWallToolsPlugin()];
  const wall = await selectWallPlugin(list, { preferredOrder: [wallMode] });
  if (!wall) throw new ThermiteError("INTERNAL", `Control wall "${wallMode}" is not available.`);
  return wall;
}
const deviceMatches = (m: MachineState, dev: string) => machineMatchesDevicePool(m, dev);
export const sortMachinesByLoad = (
  machines: readonly MachineState[],
  state: ControlState,
  excludeRunId?: string,
): MachineState[] =>
  [...machines].sort((a, b) => {
    const isoDiff = Number(isContainerIsolatedMachine(b)) - Number(isContainerIsolatedMachine(a));
    if (isoDiff !== 0) return isoDiff;
    const jobsDiff = a.activeJobs.length - b.activeJobs.length;
    if (jobsDiff !== 0) return jobsDiff;
    const remA = computeRemainingResources(a, state, excludeRunId);
    const remB = computeRemainingResources(b, state, excludeRunId);
    const reservedDiff = remA.reserved.runCount - remB.reserved.runCount;
    if (reservedDiff !== 0) return reservedDiff;
    const cpuDiff = remB.cpuCores - remA.cpuCores;
    if (cpuDiff !== 0) return cpuDiff;
    return a.machineId.localeCompare(b.machineId);
  });
export const selectEligibleMachinesForRun = (
  state: ControlState,
  device: string,
  resources?: ResourceAllocation,
  excludeRunId?: string,
): MachineState[] => {
  const pinnedIds = getPinnedMachineIds(resources);
  const allocs = getMachineAllocations(resources);
  if (allocs.length > 0) {
    const physical: Array<{ m: MachineState; alloc: MachineResourceAllocation }> = [];
    for (const alloc of allocs) {
      const m = state.machines[alloc.machineId];
      if (
        m &&
        isMachineEligible(m) &&
        deviceMatches(m, device) &&
        machineMatchesResources(m, device, alloc)
      ) {
        physical.push({ m, alloc });
      }
    }
    const allowedIds = new Set(
      filterMachinesByIsolationPreference(
        physical.map((x) => x.m),
        pinnedIds,
      ).map((m) => m.machineId),
    );
    const eligible = physical
      .filter(
        ({ m, alloc }) =>
          allowedIds.has(m.machineId) &&
          machineHasRemainingHeadroom(m, state, alloc, excludeRunId).ok,
      )
      .map((x) => x.m);
    return sortMachinesByLoad(eligible, state, excludeRunId);
  }
  const physical = Object.values(state.machines).filter(
    (m) =>
      isMachineEligible(m) &&
      deviceMatches(m, device) &&
      machineMatchesResources(m, device, resources),
  );
  const isolated = filterMachinesByIsolationPreference(physical, pinnedIds);
  const eligible = isolated.filter(
    (m) => machineHasRemainingHeadroom(m, state, resources, excludeRunId).ok,
  );
  return sortMachinesByLoad(eligible, state, excludeRunId);
};
const selectMachineForDevice = (
  state: ControlState,
  device: string,
  resources?: ResourceAllocation,
  excludeRunId?: string,
  preferredMachineId?: string,
): MachineState | undefined => {
  const eligible = selectEligibleMachinesForRun(state, device, resources, excludeRunId);
  if (preferredMachineId) {
    const pref = eligible.find((m) => m.machineId === preferredMachineId);
    if (pref) return pref;
  }
  return eligible[0];
};
function resolveDeviceIdsForMachine(
  m: MachineState,
  device: string,
  slice?: Pick<MachineResourceAllocation, "gpuCount" | "gpuMemoryMb" | "deviceIds">,
): string[] {
  if (slice?.deviceIds?.length) {
    const existing = new Set(m.devices.map((d) => d.id));
    const matched = slice.deviceIds.filter((id) => existing.has(id));
    return matched.length > 0 ? matched : [...slice.deviceIds];
  }
  const matchingDevs = m.devices.filter((d) => deviceMatchesPool(d, device));
  if (slice?.gpuCount && slice.gpuCount > 0) {
    const gpus = getMatchingGpuDevices(m, device);
    const orderedGpus = slice.gpuMemoryMb
      ? [...gpus].sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0))
      : gpus;
    return orderedGpus.slice(0, slice.gpuCount).map((d) => d.id);
  }
  if (slice?.gpuMemoryMb && isGpuDevicePool(device)) {
    const gpus = [...getMatchingGpuDevices(m, device)].sort(
      (a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0),
    );
    return gpus.length
      ? [gpus[0]?.id ?? "cpu-0"]
      : matchingDevs.length
        ? [matchingDevs[0]?.id ?? "cpu-0"]
        : [];
  }
  return matchingDevs.length ? [matchingDevs[0]?.id ?? "cpu-0"] : [];
}
function explainPinnedAllocation(
  state: ControlState,
  device: string,
  alloc: MachineResourceAllocation,
  reqDesc: string,
  excludeRunId?: string,
): string {
  const pinned = state.machines[alloc.machineId];
  if (!pinned) {
    return `Pinned runner "${alloc.machineId}" was not found. Join that runner or update run resources, then resume this run.`;
  }
  if (pinned.status !== "online" || !pinned.wallPassed || pinned.degraded) {
    return `Pinned runner "${alloc.machineId}" is not eligible (status=${pinned.status}, wallPassed=${pinned.wallPassed}, degraded=${pinned.degraded}).`;
  }
  if (!deviceMatches(pinned, device)) {
    return `Pinned runner "${alloc.machineId}" does not match device "${device}".`;
  }
  if (!machineMatchesResources(pinned, device, alloc)) {
    const avail = formatMachineResourcesSummary([pinned]) || "no hardware capacity reported";
    return `Pinned runner "${alloc.machineId}" does not satisfy requested resources (${reqDesc}); available: ${avail}.`;
  }
  const headroom = machineHasRemainingHeadroom(pinned, state, alloc, excludeRunId);
  const remText = formatRemainingResourcesSummary(headroom.remaining) || "none";
  return `Not enough free compute on pinned runner "${alloc.machineId}" for ${reqDesc} (remaining: ${remText}). Close another run, reduce requested resources, or add another machine.`;
}
export function explainNoMachine(
  state: ControlState,
  device: string,
  resources?: ResourceAllocation,
  midRun = false,
  excludeRunId?: string,
): string {
  const reqDesc = resources ? formatRequestedResources(resources) : "";
  const allocs = getMachineAllocations(resources);
  if (allocs.length === 1 && allocs[0]) {
    return explainPinnedAllocation(state, device, allocs[0], reqDesc, excludeRunId);
  }
  if (allocs.length > 1) {
    const details = allocs
      .slice(0, 4)
      .map((a) =>
        explainPinnedAllocation(
          state,
          device,
          a,
          formatRequestedResources({ machines: [a] }),
          excludeRunId,
        ),
      );
    return `None of the ${allocs.length} attached runners are eligible for "${device}": ${details.join(" | ")}`;
  }
  const eligible = Object.values(state.machines)
    .filter((m) => isMachineEligible(m) && deviceMatches(m, device))
    .sort((a, b) => a.machineId.localeCompare(b.machineId));
  if (eligible.length === 0) {
    if (!reqDesc) {
      return midRun
        ? `Runner matching "${device}" went offline or became ineligible.`
        : `No online, wall-verified runner matching "${device}" is available. Join and start a runner, then resume this run.`;
    }
    return `No online, wall-verified runner matching "${device}" is available for requested resources (${reqDesc}). Join and start a matching runner, then resume this run.`;
  }
  const physicallyMatching = reqDesc
    ? eligible.filter((m) => machineMatchesResources(m, device, resources))
    : eligible;
  if (physicallyMatching.length > 0) {
    const isolated = filterMachinesByIsolationPreference(
      physicallyMatching,
      getPinnedMachineIds(resources),
    );
    const excludedHostCount = physicallyMatching.length - isolated.length;
    const shown = isolated.length > 0 ? isolated : physicallyMatching;
    const remList = shown
      .slice(0, 4)
      .map((m) => {
        const rem = computeRemainingResources(m, state, excludeRunId);
        return `${m.machineId} (${formatRemainingResourcesSummary(rem) || "no capacity reported"})`;
      })
      .join("; ");
    const hostNote =
      excludedHostCount > 0
        ? ` (${excludedHostCount} unpinned wall-host runner${excludedHostCount === 1 ? "" : "s"} excluded while container-isolated runners match)`
        : "";
    return reqDesc
      ? `Not enough free compute on matching runners for ${reqDesc} (remaining: ${remList})${hostNote}. Close another run, reduce requested resources, or add another machine.`
      : `Waiting for free compute on matching container-isolated runners for "${device}" (remaining: ${remList})${hostNote}.`;
  }
  const availList = eligible
    .slice(0, 4)
    .map((m) => `${m.machineId} (${formatMachineResourcesSummary([m]) || "no capacity reported"})`)
    .join("; ");
  return `No online, wall-verified runner matching "${device}" satisfies requested resources (${reqDesc}). Available runners: ${availList}. Adjust requested resources or join a larger runner, then resume this run.`;
}

function expandTemplate(tpl: string, vars: Readonly<Record<string, unknown>>): string {
  return tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k: string) => {
    if (k === "out") return '"$OUT"';
    return vars[k] === undefined || vars[k] === null ? m : shQuote(String(vars[k]));
  });
}
function safeBuildCacheSeg(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "");
  const trimmed = cleaned.slice(0, maxLen).replace(/[-._]+$/g, "");
  return trimmed || fallback;
}

export type BuildCacheDomain = "w" | "j";
export const resolveBuildCacheDomain = (
  role: ExecutionRole | undefined,
): BuildCacheDomain | null =>
  role === "worker_preview" ? "w" : role === "judge" || role === "baseline" ? "j" : null;

export function buildCacheVolumeNameForEpoch(
  runId: string,
  judgeEpoch: number | string,
  slot = "default",
  domain: BuildCacheDomain = "j",
): string {
  const domTag: BuildCacheDomain = domain === "w" ? "w" : "j";
  const cacheDomainLabel = domTag === "w" ? "worker" : "judge";
  const digest = createHash("sha256")
    .update(`${runId}\0${String(judgeEpoch)}\0${cacheDomainLabel}\0${slot}`)
    .digest("hex")
    .slice(0, 12);
  const rSeg = safeBuildCacheSeg(runId, 24, "run");
  const eSeg = safeBuildCacheSeg(String(judgeEpoch), 12, "0");
  const name = `thermite-bcache-${rSeg}-e${eSeg}-${domTag}-${digest}`;
  return isSafeBuildCacheVolumeName(name) ? name : `thermite-bcache-${domTag}-${digest}`;
}

function isBuildCacheEnabledForManifest(manifest: CampaignManifest): boolean {
  const bc = manifest.runtime?.buildCache;
  if (bc?.enabled === false) return false;
  if (bc?.enabled === true) return true;
  // Gate 5 Q3: Goal build-cache is ON by default; hill-climb / others opt in explicitly.
  return manifest.mode === "goal";
}

function normalizeBuildCachePaths(manifest: CampaignManifest): readonly string[] {
  const rawPaths = manifest.runtime?.buildCache?.paths?.length
    ? manifest.runtime.buildCache.paths
    : [DEFAULT_BUILD_CACHE_MOUNT_PATH];
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const rawEntry of rawPaths) {
    const raw = rawEntry?.trim() ?? "";
    if (!raw.startsWith("/")) continue;
    const norm = raw.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    if (
      !norm ||
      norm === "/" ||
      norm === "/workspace" ||
      norm.startsWith("/workspace/") ||
      norm === "/thermite-hidden" ||
      norm.startsWith("/thermite-hidden/") ||
      seen.has(norm)
    ) {
      continue;
    }
    seen.add(norm);
    paths.push(norm);
  }
  return paths;
}

export function buildJobCacheMounts(
  manifest: CampaignManifest,
  runId: string,
  judgeEpoch: number,
  isCleanRoom: boolean,
  opts?: Readonly<{ executionRole?: ExecutionRole; hasAnyHidden?: boolean }>,
): readonly WallCacheMount[] {
  const stripCache = isCleanRoom || opts?.hasAnyHidden === true;
  const domain = resolveBuildCacheDomain(
    opts?.executionRole ?? (isCleanRoom ? "clean_room" : "judge"),
  );
  if (stripCache || !domain || !isBuildCacheEnabledForManifest(manifest)) return [];
  const normPaths = normalizeBuildCachePaths(manifest);
  const cacheDomainLabel = domain === "w" ? "worker" : "judge";
  return normPaths.map((norm, i) => {
    const slot = i === 0 ? "default" : `p${i}`;
    return {
      volumeName: buildCacheVolumeNameForEpoch(runId, judgeEpoch, slot, domain),
      mountPath: norm,
      readOnly: false,
      labels: {
        "thermite.managed": "true",
        "thermite.kind": "build_cache",
        "thermite.run_id": runId,
        "thermite.epoch": String(judgeEpoch),
        "thermite.scope": "run_epoch",
        "thermite.cache_domain": cacheDomainLabel,
      },
    };
  });
}

function buildJobDispatchRuntime(
  manifest: CampaignManifest,
  snapshot: JudgeSnapshot | null,
  controlUrl?: string,
  opts?: Readonly<{
    cleanRoom?: boolean;
    stripCache?: boolean;
    preparedImage?: string;
    hiddenArtifactMounts?: readonly CampaignRuntimeMount[];
  }>,
): JobDispatchRuntime | undefined {
  const rt = manifest.runtime;
  const stripCache = opts?.stripCache === true || opts?.cleanRoom === true;
  const cacheOn = !stripCache && isBuildCacheEnabledForManifest(manifest);
  const bc = rt?.buildCache;
  const hiddenArtifactMounts = opts?.hiddenArtifactMounts?.length
    ? opts.hiddenArtifactMounts.map((m) => ({ ...m }))
    : undefined;
  const hasAnyMounts = Boolean(rt?.mounts?.length || hiddenArtifactMounts?.length);
  const pinnedImg = opts?.preparedImage?.trim() || undefined;
  if (!rt && snapshot?.dockerfileBytes === undefined && !cacheOn && !hiddenArtifactMounts) {
    return undefined;
  }
  let mergedBuildCacheEnv: Record<string, string> | undefined;
  if (cacheOn) {
    const primaryCachePath =
      normalizeBuildCachePaths(manifest)[0] ?? DEFAULT_BUILD_CACHE_MOUNT_PATH;
    const defaultEnv = buildDefaultBuildCacheEnv(primaryCachePath);
    const runtimeEnvKeys = new Set(Object.keys(rt?.env ?? {}));
    const filteredDefaults: Record<string, string> = {};
    for (const [k, v] of Object.entries(defaultEnv)) {
      if (!runtimeEnvKeys.has(k)) filteredDefaults[k] = v;
    }
    mergedBuildCacheEnv = {
      ...filteredDefaults,
      ...(bc?.env ?? {}),
    };
  }
  return {
    ...(pinnedImg
      ? { image: pinnedImg }
      : {
          ...(rt?.image ? { image: rt.image } : {}),
          ...(rt?.dockerfile ? { dockerfile: rt.dockerfile } : {}),
          ...(snapshot?.dockerfileBytes !== undefined
            ? { dockerfileBytes: snapshot.dockerfileBytes }
            : {}),
          ...(rt?.context ? { context: rt.context } : {}),
          ...(rt?.buildArgs ? { buildArgs: { ...rt.buildArgs } } : {}),
        }),
    ...(rt?.tmpfsMb !== undefined ? { tmpfsMb: rt.tmpfsMb } : {}),
    ...(rt?.tmpfsExec !== undefined ? { tmpfsExec: rt.tmpfsExec } : {}),
    ...(rt?.maxProcs !== undefined ? { maxProcs: rt.maxProcs } : {}),
    ...(rt?.prepareTimeoutMs !== undefined ? { prepareTimeoutMs: rt.prepareTimeoutMs } : {}),
    ...(rt?.mounts?.length ? { mounts: rt.mounts.map((m) => ({ ...m })) } : {}),
    ...(hiddenArtifactMounts ? { hiddenArtifactMounts } : {}),
    ...(rt?.env ? { env: { ...rt.env } } : {}),
    ...(rt?.hostEnvAllowlist?.length ? { hostEnvAllowlist: [...rt.hostEnvAllowlist] } : {}),
    ...(cacheOn
      ? {
          buildCache: {
            enabled: true,
            ...(bc?.paths?.length ? { paths: [...bc.paths] } : {}),
            ...(mergedBuildCacheEnv && Object.keys(mergedBuildCacheEnv).length > 0
              ? { env: mergedBuildCacheEnv }
              : {}),
            ...(bc?.maxGb !== undefined ? { maxGb: bc.maxGb } : {}),
          },
        }
      : {}),
    ...(hasAnyMounts && controlUrl ? { controlUrl } : {}),
  };
}

export type ArtifactPrepTokenIssuer = (
  providerId: string,
  req: { jobId: string; machineId: string; mounts: readonly CampaignRuntimeMount[]; ttlMs: number },
) => Promise<string | null>;

async function attachArtifactPrepTokens(
  baseRuntime: JobDispatchRuntime | undefined,
  jobId: string,
  machineId: string,
  ttlMs: number,
  issueToken?: ArtifactPrepTokenIssuer,
): Promise<JobDispatchRuntime | undefined> {
  if (!baseRuntime || !issueToken) return baseRuntime;
  const allMounts = [...(baseRuntime.mounts ?? []), ...(baseRuntime.hiddenArtifactMounts ?? [])];
  const providerIds = new Set(
    allMounts.map((m) => m.provider).filter((p): p is string => Boolean(p)),
  );
  if (!providerIds.size) return baseRuntime;
  const tokens: Record<string, string> = {};
  for (const pid of providerIds) {
    const tok = await issueToken(pid, {
      jobId,
      machineId,
      mounts: allMounts.filter((m) => m.provider === pid),
      ttlMs: Math.max(60_000, ttlMs + 60_000),
    }).catch(() => null);
    if (tok) tokens[pid] = tok;
  }
  const vals = Object.values(tokens);
  return vals.length
    ? {
        ...baseRuntime,
        artifactPrepTokens: tokens,
        ...(vals.length === 1 ? { artifactPrepToken: vals[0] } : {}),
      }
    : baseRuntime;
}

const isHostAppWallMachine = (m: Pick<MachineState, "wallBoundary" | "wallPlugin">): boolean =>
  m.wallBoundary === "app" || (!m.wallBoundary && m.wallPlugin === "wall-host");

type HiddenRepoMirrorRef = Readonly<{ repoId: string; commitRef: string; mountAt?: string }>;
export type JobSecurityEnvelopeInput = Readonly<{
  jobId: string;
  runId: string;
  judgeEpoch: number;
  manifest: CampaignManifest;
  snapshot: JudgeSnapshot | null;
  targetMachine: MachineState;
  executionRole: ExecutionRole;
  isCleanRoom: boolean;
  includeHidden: boolean;
  hiddenRepoMirrored?: HiddenRepoMirrorRef | null;
  hiddenFiles?: readonly JobHiddenFileSpec[];
  timeoutMs: number;
  controlBaseUrl: string;
  preparedImage?: string;
  issueHiddenGitToken?: (o: {
    jobId: string;
    machineId: string;
    repoId: string;
    hidden: true;
    ttlMs: number;
  }) => string;
  issueArtifactPrepToken?: ArtifactPrepTokenIssuer;
}>;
export type JobSecurityEnvelopeResult =
  | Readonly<{
      ok: true;
      allowHidden: boolean;
      hasAnyHidden: boolean;
      stripCache: boolean;
      hiddenJobToken: string;
      hiddenRepo?: JobHiddenRepoSpec;
      hiddenFiles?: readonly JobHiddenFileSpec[];
      cacheMounts: readonly WallCacheMount[];
      runtime?: JobDispatchRuntime;
    }>
  | Readonly<{ ok: false; error: string }>;

export const MIN_ALPHA5_RUNNER_FEATURES_VERSION = "1.0.0-alpha.5";
const LOCAL_THERMITE_RT_TAG_RE = /^localhost\/thermite-rt:[a-f0-9]{16}$/;
const LOCAL_THERMITE_RT_TAG_LOG_RE =
  /(?:^|\s)(?:image|tag)=(localhost\/thermite-rt:[a-f0-9]{16})(?=\s|$)/;

export function checkRunnerVersionForRuntimeFeatures(
  machine: Pick<MachineState, "machineId" | "runnerVersion">,
  runtime: JobDispatchRuntime | undefined,
  opts?: Readonly<{ minVersion?: string; requiresPreparedLocalImage?: boolean }>,
): string | null {
  const rawVer = machine.runnerVersion?.trim();
  if (!rawVer) return null;
  const parsed = parseSemver(rawVer);
  if (!parsed) return null;
  const minVersion = opts?.minVersion ?? MIN_ALPHA5_RUNNER_FEATURES_VERSION;
  if (compareSemver(parsed.raw, minVersion) >= 0) return null;

  const missing: string[] = [];
  if (runtime?.hiddenArtifactMounts?.length) {
    missing.push("runtime.hiddenArtifactMounts");
  }
  if (runtime?.artifactPrepTokens && Object.keys(runtime.artifactPrepTokens).length > 1) {
    missing.push("multi-provider runtime.artifactPrepTokens");
  }
  if (
    opts?.requiresPreparedLocalImage ||
    (runtime?.image && LOCAL_THERMITE_RT_TAG_RE.test(runtime.image))
  ) {
    missing.push("prepared localhost/thermite-rt:* image tags");
  }
  if (missing.length === 0) return null;
  return `FORBIDDEN: Machine "${machine.machineId}" runs thermite-runner ${parsed.raw} (< ${minVersion}), which does not support ${missing.join(", ")}. Upgrade the runner via join.sh --upgrade before dispatching this job.`;
}

export async function buildJobSecurityEnvelope(
  i: JobSecurityEnvelopeInput,
): Promise<JobSecurityEnvelopeResult> {
  const allowHidden =
    (i.executionRole === "judge" || i.executionRole === "clean_room") &&
    (i.includeHidden || i.isCleanRoom);
  const hiddenArtifactMounts: readonly CampaignRuntimeMount[] = allowHidden
    ? (i.manifest.judge?.hidden?.mounts ?? []).map((m) => ({ ...m }))
    : [];
  if (hiddenArtifactMounts.length && i.manifest.runtime?.mounts?.length) {
    const norm = (t: string) => t.replace(/\/+$/, "") || "/";
    const pubTargets = i.manifest.runtime.mounts.map((m) => norm(m.target));
    const collision = hiddenArtifactMounts.find((hm) => {
      const ht = norm(hm.target);
      return pubTargets.some(
        (pt) =>
          ht === pt ||
          ht === "/" ||
          pt === "/" ||
          ht.startsWith(`${pt}/`) ||
          pt.startsWith(`${ht}/`),
      );
    });
    if (collision) {
      return {
        ok: false,
        error: `FORBIDDEN: Hidden judge mount target "${collision.target}" collides with runtime.mounts target.`,
      };
    }
  }
  const hiddenFiles = allowHidden && i.hiddenFiles?.length ? i.hiddenFiles : undefined;
  const wantsHiddenRepo = Boolean(allowHidden && i.hiddenRepoMirrored);
  const hasAnyHidden = wantsHiddenRepo || hiddenArtifactMounts.length > 0 || Boolean(hiddenFiles);
  if (
    hasAnyHidden &&
    isHostAppWallMachine(i.targetMachine) &&
    i.targetMachine.runtimeCapabilities?.allowHostHiddenInputs !== true
  ) {
    return {
      ok: false,
      error: `FORBIDDEN: Machine "${i.targetMachine.machineId}" runs wall-host (boundary=app) and refuses hidden judge inputs unless allowHostHiddenInputs: true is configured on the runner.`,
    };
  }
  const stripCache =
    i.isCleanRoom || hasAnyHidden || resolveBuildCacheDomain(i.executionRole) === null;
  const cacheMounts = buildJobCacheMounts(i.manifest, i.runId, i.judgeEpoch, i.isCleanRoom, {
    executionRole: i.executionRole,
    hasAnyHidden,
  });
  const baseRuntime = buildJobDispatchRuntime(i.manifest, i.snapshot, i.controlBaseUrl, {
    stripCache,
    ...(i.preparedImage ? { preparedImage: i.preparedImage } : {}),
    ...(hiddenArtifactMounts.length ? { hiddenArtifactMounts } : {}),
  });
  const preTokenCompatErr = checkRunnerVersionForRuntimeFeatures(i.targetMachine, baseRuntime);
  if (preTokenCompatErr) {
    return { ok: false, error: preTokenCompatErr };
  }
  const runtime = await attachArtifactPrepTokens(
    baseRuntime,
    i.jobId,
    i.targetMachine.machineId,
    i.timeoutMs,
    i.issueArtifactPrepToken,
  );
  const postTokenCompatErr = checkRunnerVersionForRuntimeFeatures(i.targetMachine, runtime);
  if (postTokenCompatErr) {
    return { ok: false, error: postTokenCompatErr };
  }
  let hiddenJobToken = "";
  let hiddenRepo: JobHiddenRepoSpec | undefined;
  if (wantsHiddenRepo && i.hiddenRepoMirrored && i.issueHiddenGitToken) {
    hiddenJobToken = i.issueHiddenGitToken({
      jobId: i.jobId,
      machineId: i.targetMachine.machineId,
      repoId: i.hiddenRepoMirrored.repoId,
      hidden: true,
      ttlMs: Math.max(30_000, i.timeoutMs + 15_000),
    });
    hiddenRepo = {
      repoUrl: `${i.controlBaseUrl}/git/${encodeURIComponent(i.hiddenRepoMirrored.repoId)}.git`,
      commitRef: i.hiddenRepoMirrored.commitRef,
      jobToken: hiddenJobToken,
      ...(i.hiddenRepoMirrored.mountAt ? { mountAt: i.hiddenRepoMirrored.mountAt } : {}),
    };
  }
  return {
    ok: true,
    allowHidden,
    hasAnyHidden,
    stripCache,
    hiddenJobToken,
    ...(hiddenRepo ? { hiddenRepo } : {}),
    ...(hiddenFiles ? { hiddenFiles } : {}),
    cacheMounts,
    ...(runtime ? { runtime } : {}),
  };
}

export const toKbBridgeRole = (role: EngineKbRole): KbBridgeRole | null =>
  role === "combiner" ? null : role === "advisor" || role === "judge" ? "auditor" : role;

function buildJobCommand(manifest: CampaignManifest, ctx: JobRunContext, matmulJudge: boolean) {
  const env: Record<string, string> = {
    THERMITE_JOB_ROLE: ctx.role ?? "measure",
    ...(ctx.caseName ? { THERMITE_CASE: ctx.caseName } : {}),
  };
  const buildCmd = ctx.skipBuild ? "" : manifest.build?.trim() || "";
  if (ctx.command) {
    if (ctx.rawCommand) {
      return { command: ["sh", "-c", ctx.command] as const, env };
    }
    const script = buildCmd ? `set -e; ${buildCmd} && ${ctx.command}` : ctx.command;
    return { command: ["sh", "-c", script] as const, env };
  }
  const cases = manifest.cases ?? {};
  const chosen =
    (ctx.caseName ? cases[ctx.caseName] : undefined) ??
    Object.values(cases).find((c) => !c.hidden) ??
    {};
  let runCmd = expandTemplate(manifest.run ?? "true", chosen);
  let checkCmd = ctx.skipCheck ? "" : manifest.check ? expandTemplate(manifest.check, chosen) : "";
  const setup = ["OUT=$(mktemp -d)"];
  if (matmulJudge) {
    env.THERMITE_BENCH_B64 = Buffer.from(
      MATMUL_CPU_JUDGE_FILES["bench.mjs"] ?? "",
      "utf8",
    ).toString("base64");
    env.THERMITE_CHECK_B64 = Buffer.from(
      MATMUL_CPU_JUDGE_FILES["check.mjs"] ?? "",
      "utf8",
    ).toString("base64");
    setup.push(
      "JDIR=$(mktemp -d)",
      "node -e \"const fs=require('node:fs');const d=process.argv[1];fs.writeFileSync(d+'/bench.mjs',Buffer.from(process.env.THERMITE_BENCH_B64,'base64'));fs.writeFileSync(d+'/check.mjs',Buffer.from(process.env.THERMITE_CHECK_B64,'base64'));\" \"$JDIR\"",
    );
    runCmd = runCmd.replace(/\bbench\.mjs\b/g, '"$JDIR/bench.mjs"');
    checkCmd = checkCmd.replace(/\bcheck\.mjs\b/g, '"$JDIR/check.mjs"');
  }
  const trap = matmulJudge ? 'trap \'rm -rf "$OUT" "$JDIR"\' EXIT' : "trap 'rm -rf \"$OUT\"' EXIT";
  const steps = [
    ...setup,
    ...(buildCmd ? [buildCmd] : []),
    runCmd,
    ...(checkCmd ? [checkCmd] : []),
  ];
  const script = `set -e; ${trap}; ${steps.join(" && ")}`;
  return { command: ["sh", "-c", script] as const, env };
}
function normalizeMetrics(m: MetricSamples | undefined, metric: string): MetricSamples | undefined {
  if (!m) return undefined;
  const named = m.extra?.[metric];
  return typeof named === "number" && Number.isFinite(named) && named !== m.primary
    ? { ...m, primary: named }
    : m;
}
const nonEmpty = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const modelBlock = (reason: "no_provider" | "no_model", tag: string, msg: string) =>
  new ThermiteError("CONFLICT", msg, { blockReason: reason, blockTag: tag });

export { classifyModelTurnError };

type RMO1 = {
  run: RunState;
  role: ModelRole;
  laneId?: string;
  harnessId: string;
  specOverride?: ModelSpec;
};
type RMO2 = {
  providerStore: ProviderStore;
  modelCache: ProviderModelCache;
  authCoordinator?: ProviderAuthCoordinator;
  fetch?: typeof fetch;
};
export async function resolveAttemptModel(
  opts: Readonly<RMO1 & RMO2 & { skipUnmockedProbe?: boolean }>,
): Promise<ResolvedAttemptModel> {
  const { run, role, laneId, providerStore, modelCache, authCoordinator } = opts;
  const spec = opts.specOverride ?? resolveRunModelSpec(run.config, role, laneId);
  const enabled = (await providerStore.listProviders()).filter((p) => p.enabled);
  const noProv = "No enabled model provider configured. Connect a provider in Setup, then resume.";
  if (!enabled.length) throw modelBlock("no_provider", "provider", noProv);
  const wsId = await providerStore.getWorkspaceDefaultProviderId();
  const byK = (k: string) =>
    enabled.find((p) => p.id === wsId && p.kind === k) ?? enabled.find((p) => p.kind === k);
  const provider = spec.providerId
    ? enabled.find((p) => p.id === spec.providerId)
    : spec.providerKind
      ? byK(spec.providerKind)
      : (enabled.find((p) => p.id === wsId) ?? enabled[0]);
  if (!provider) {
    const why = spec.providerId
      ? `Configured provider "${spec.providerId}" is missing or disabled.`
      : `No enabled "${spec.providerKind}" provider is configured.`;
    throw modelBlock(
      "no_provider",
      "provider",
      `${why} Select a provider in Model or Setup, then resume.`,
    );
  }
  const c = provider.config;
  const firstId = Array.isArray(c.modelIds) ? nonEmpty(c.modelIds.find((x) => nonEmpty(x))) : "";
  let modelId = nonEmpty(spec.modelId) || nonEmpty(c.defaultModel) || nonEmpty(c.model) || firstId;
  if (!modelId && !opts.skipUnmockedProbe) {
    const getC = (id: string) => providerStore.resolveCredentials(id);
    const fOpt = {
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(authCoordinator ? { authCoordinator } : {}),
    };
    const res = await modelCache.getModels(provider, getC, fOpt).catch(() => null);
    modelId = nonEmpty(res?.models[0]?.id);
  }
  if (!modelId) modelId = nonEmpty(getProviderCatalogEntry(provider.kind)?.defaultModels?.[0]);
  const noMod = `No model configured for "${provider.name}". Choose a model in the Model menu or Setup, then resume.`;
  if (!modelId) throw modelBlock("no_model", "model", noMod);
  const rawEff = spec.effort ?? (typeof c.defaultEffort === "string" ? c.defaultEffort : undefined);
  const effort = rawEff && rawEff !== "default" ? rawEff : undefined;
  const cw =
    typeof c.contextWindow === "number" && Number.isInteger(c.contextWindow) && c.contextWindow > 0
      ? c.contextWindow
      : undefined;
  const rawTemp = spec.temperature ?? c.temperature;
  const temperature =
    typeof rawTemp === "number" && Number.isFinite(rawTemp) && rawTemp >= 0 && rawTemp <= 2
      ? rawTemp
      : undefined;
  const rawTopP = spec.topP ?? c.topP;
  const topP =
    typeof rawTopP === "number" && Number.isFinite(rawTopP) && rawTopP > 0 && rawTopP <= 1
      ? rawTopP
      : undefined;
  const [maxTurns, hdrs] = [
    run.config.caps?.maxTurns,
    Object.keys(provider.headers).length ? { headers: { ...provider.headers } } : {},
  ];
  const { id, kind, name, authKind, apiShape, baseUrl } = provider;
  const provSpec = { id, kind, authKind, apiShape, ...(baseUrl && { baseUrl }), ...hdrs };
  const onCredentials: HarnessModelConfig["onCredentials"] = async (next) => {
    await providerStore.updateCredentials(id, next, { clearAuthError: true });
    modelCache.invalidate(id);
  };
  const refreshLock: HarnessModelConfig["refreshLock"] = authCoordinator
    ? (fn) => authCoordinator.withRefreshLock(id, fn)
    : undefined;
  const config: HarnessModelConfig = {
    model: {
      id: modelId,
      ...(effort && { effort }),
      ...(cw && { contextWindow: cw }),
      ...(temperature !== undefined && { temperature }),
      ...(topP !== undefined && { topP }),
    },
    provider: provSpec,
    credentials: () => providerStore.resolveCredentials(id),
    onCredentials,
    ...(refreshLock ? { refreshLock } : {}),
    limits: { ...(maxTurns ? { maxTurns } : {}), stallMs: DEFAULT_STALL_MS },
  };
  const p1 = { providerId: id, providerKind: kind, providerName: name, modelId };
  return { config, provenance: { ...p1, ...(effort && { effort }), harness: opts.harnessId } };
}

export type WorkerPromptContext = Readonly<{
  laneId?: string;
  baseCommitRef?: string;
  baseAttemptId?: string;
  cumulativeDiffStat?: string;
  claimedIdea?: IdeaState;
  enableWorkerPreview?: boolean;
  activeGoalId?: string;
  activeGoalCompeting?: boolean;
  activeIdeaId?: string;
  workerDeviceLabel?: string;
  judgeDeviceLabel?: string;
  workerProbeEnabled?: boolean;
  wipHandoff?: boolean;
  zeroActionStreak?: number;
  resolvedNeedNotes?: ReadonlyMap<string, string>;
}>;

export const ZERO_ACTION_BACKOFF_MS = [15_000, 30_000, 60_000] as const;
export const computeZeroActionBackoffMs = (s: number) =>
  s < 2 ? 0 : (ZERO_ACTION_BACKOFF_MS[Math.min(s - 2, 2)] ?? 60_000);
export const QUEUE_EMPTY_IDEATION_BACKOFF_MS = [60_000, 300_000, 900_000] as const;
export const computeQueueEmptyIdeationGapMs = (consecutive: number, baseGapMs: number) =>
  Math.max(baseGapMs, QUEUE_EMPTY_IDEATION_BACKOFF_MS[Math.min(consecutive, 2)] ?? 900_000);

export function formatRecentRunnerFeedback(
  run: RunState,
  state?: ControlState,
  laneId?: string,
  hiddenGoalIds?: ReadonlySet<string>,
  opts?: Readonly<{
    hasHiddenInputs?: boolean;
    resolvedNeedNotes?: ReadonlyMap<string, string>;
  }>,
): string[] {
  if (!state) return [];
  const curEpoch = run.judgeEpoch ?? 1;
  const jobsByAttempt = new Map<string, ControlState["jobs"][string][]>();
  for (const j of Object.values(state.jobs)) {
    if (j.runId !== run.runId || !j.attemptId || j.kind === "worker_preview") continue;
    const arr = jobsByAttempt.get(j.attemptId);
    if (arr) arr.push(j);
    else jobsByAttempt.set(j.attemptId, [j]);
  }
  const allEpoch = Object.values(state.attempts)
    .filter((a) => a.runId === run.runId && (a.judgeEpoch ?? 1) === curEpoch)
    .filter(
      (a) =>
        a.verdict !== undefined ||
        a.status === "aborted" ||
        (jobsByAttempt.get(a.attemptId)?.length ?? 0) > 0,
    );
  const laneScoped = laneId ? allEpoch.filter((a) => a.laneId === laneId) : [];
  const pool = laneScoped.length > 0 ? laneScoped : allEpoch;
  const recent = pool.slice(-4);
  if (!recent.length) return [];

  const lines = [`Recent runner feedback (Epoch ${curEpoch}):`];
  for (let i = 0; i < recent.length; i += 1) {
    const a = recent[i];
    if (!a) continue;
    const isLatest = i === recent.length - 1;
    const excerptBudget = isLatest ? 2400 : 800;
    const shortCommit = a.commitRef ? a.commitRef.slice(0, 12) : "(none)";
    const baseTag = a.parentId
      ? `base=${a.parentId}`
      : a.baseCommitRef
        ? `base=${a.baseCommitRef.slice(0, 12)}`
        : "";
    const filesTag = a.changedFiles?.length
      ? `files=[${a.changedFiles.slice(0, 10).join(", ")}${a.changedFiles.length > 10 ? ", …" : ""}]`
      : "";
    const metaParts = [baseTag, `commit=${shortCommit}`, filesTag].filter(Boolean);

    if (a.status === "aborted") {
      const reason = sanitizeJobError(a.abortedReason, 220) ?? "execution aborted";
      lines.push(
        `- ${a.attemptId} [aborted — infra/cancelled, NOT a code failure] (${metaParts.join(", ")}): ${reason}`,
      );
      if (a.summary.trim()) {
        lines.push(`  Attempt summary: ${a.summary.trim().slice(0, 220)}`);
      }
      continue;
    }

    if (a.status === "declined") {
      const holdNeed = Object.values(state.needs)
        .filter(
          (n) =>
            n.runId === run.runId &&
            n.scope.attemptId === a.attemptId &&
            (n.kind === "audit_hold" || n.kind === "audit_timeout" || n.kind === "approval"),
        )
        .at(-1);
      const isGaming = Boolean(holdNeed?.summary && /\bgaming\b/i.test(holdNeed.summary));
      const kindLabel = isGaming
        ? "declined — gaming (DO NOT reuse code)"
        : "declined — audit/owner defect";
      lines.push(`- ${a.attemptId} [${kindLabel}] (${metaParts.join(", ")})`);
      if (a.summary.trim()) {
        lines.push(`  Attempt summary: ${a.summary.trim().slice(0, 220)}`);
      }
      if (holdNeed) {
        const hasHiddenContext =
          opts?.hasHiddenInputs === true || (hiddenGoalIds !== undefined && hiddenGoalIds.size > 0);
        const opNote = opts?.resolvedNeedNotes?.get(holdNeed.needId)?.trim();
        if (hasHiddenContext && holdNeed.kind === "audit_hold") {
          if (opNote) {
            lines.push(`  Audit hold finding: ${opNote.slice(0, 500)}`);
          } else {
            const kindMatch = /^Auditor flagged ([a-z0-9_-]+)/i.exec(
              (holdNeed.summary ?? "").trim(),
            );
            const flaggedKind = kindMatch?.[1]?.toLowerCase() ?? (isGaming ? "gaming" : "defect");
            lines.push(`  Audit hold finding: Auditor flagged ${flaggedKind}; see owner review`);
          }
        } else if (holdNeed.summary) {
          lines.push(`  Audit hold finding: ${holdNeed.summary.slice(0, 500)}`);
        }
      }
      if (!isGaming) {
        lines.push(
          `  Recovery hint: inspect commit ${shortCommit} with read_attempt_diff({ attemptId: "${a.attemptId}" }) to salvage valid changes while fixing the flagged defect directly.`,
        );
      } else {
        continue;
      }
    } else {
      const verdictTag =
        a.status === "held"
          ? "held — awaiting audit/owner review"
          : a.verdict
            ? a.verdict.outcome
            : a.status;
      const header = `- ${a.attemptId} [${verdictTag}] (${metaParts.join(", ")})`;
      lines.push(header);
      if (a.summary.trim()) {
        lines.push(`  Attempt summary: ${a.summary.trim().slice(0, 240)}`);
      }
      if (a.verdict?.summary) {
        lines.push(`  Verdict: ${a.verdict.summary}`);
      }
      const reviewFindingSummary =
        a.verdict?.details &&
        typeof a.verdict.details === "object" &&
        typeof (a.verdict.details as { reviewFindingSummary?: unknown }).reviewFindingSummary ===
          "string"
          ? (a.verdict.details as { reviewFindingSummary: string }).reviewFindingSummary.trim()
          : "";
      if (reviewFindingSummary) {
        lines.push(`  Reviewer finding: ${reviewFindingSummary.slice(0, 500)}`);
      }
    }

    const jobs = jobsByAttempt.get(a.attemptId) ?? [];
    const latestJob = jobs.at(-1);
    const stepResults = (latestJob?.stepResults ?? []).filter(
      (sr) => !(sr.kind === "goal" && hiddenGoalIds?.has(sr.id)),
    );
    const hiddenFailed =
      a.verdict?.details &&
      typeof a.verdict.details === "object" &&
      (a.verdict.details as { hiddenPassed?: unknown }).hiddenPassed === false;
    if (stepResults.length > 0) {
      const matrix = stepResults
        .map((sr) => {
          const code =
            sr.outcome !== "ok" && sr.outcome !== "skipped" && sr.exitCode != null
              ? ` (exit ${sr.exitCode})`
              : "";
          return `${sr.kind}:${sr.id}=${sr.outcome}${code}`;
        })
        .join(", ");
      lines.push(`  Steps: ${matrix}`);
      const failedSteps = stepResults.filter(
        (sr) => sr.outcome !== "ok" && sr.outcome !== "skipped",
      );
      const perStepBudget = Math.max(
        300,
        Math.floor(excerptBudget / Math.max(1, Math.min(2, failedSteps.length))),
      );
      for (const sr of failedSteps.slice(0, 2)) {
        const rawDiag = sr.error ?? sr.detail;
        const excerpt = rawDiag ? sanitizeJobExcerpt(rawDiag, perStepBudget) : "";
        if (!excerpt) continue;
        lines.push(`  Error block (${sr.kind}:${sr.id}, ${sr.outcome}):`);
        for (const el of excerpt.split("\n")) {
          lines.push(`    ${el}`);
        }
      }
    } else if (!hiddenFailed && latestJob?.outcome && latestJob.outcome !== "ok") {
      const excerpt = latestJob.error ? sanitizeJobExcerpt(latestJob.error, excerptBudget) : "";
      if (excerpt) {
        lines.push(`  Job error (${latestJob.outcome}): ${excerpt}`);
      }
    }

    if (a.verdict?.details && typeof a.verdict.details === "object") {
      const detObj = a.verdict.details as {
        goalChecks?: readonly {
          goalId: string;
          passed: boolean;
          detail?: string;
          hidden?: boolean;
        }[];
        hiddenPassed?: boolean;
        hiddenFeedbackSummary?: string;
      };
      const failedChecks = (detObj.goalChecks ?? [])
        .filter((g) => !g.passed && g.detail && g.hidden !== true && !hiddenGoalIds?.has(g.goalId))
        .slice(0, 3);
      if (failedChecks.length > 0) {
        lines.push(
          `  Failed goal checks: ${failedChecks.map((c) => `${c.goalId}: ${c.detail}`).join(" | ")}`,
        );
      }
      if (detObj.hiddenPassed === false && detObj.hiddenFeedbackSummary) {
        lines.push(`  Hidden verification: ${detObj.hiddenFeedbackSummary}`);
      }
    }
  }
  return lines;
}

export function buildWorkerPrompts(
  manifest: CampaignManifest,
  run: RunState,
  attemptNum: number,
  state?: ControlState,
  extra?: WorkerPromptContext,
) {
  const editable = manifest.editable_paths.join(", ");
  const lane = extra?.laneId ? run.lanes[extra.laneId] : undefined;
  const focusGoalId =
    manifest.mode === "goal" ? (extra?.activeGoalId ?? lane?.activeGoalId) : undefined;
  const focusIdeaId =
    manifest.mode === "hill_climb"
      ? (extra?.activeIdeaId ?? extra?.claimedIdea?.ideaId ?? lane?.activeIdeaId)
      : undefined;
  const maxRegressPct = Math.round(
    (run.config.parallelism?.workerMaxRegressionPct ?? DEFAULT_WORKER_MAX_REGRESSION_PCT) * 100,
  );
  const probeHint = extra?.workerProbeEnabled
    ? " Use local search_files/read_file for code search; you may also call run_probe({ command, timeoutMs? }) for walled remote container diagnostics such as single-file compiler or GPU checks (default timeoutMs=120000 includes container checkout/boot; never satisfies the submit_attempt gate)."
    : "";
  const previewNote = extra?.enableWorkerPreview
    ? manifest.mode === "goal"
      ? ` Local bash is a lightweight virtual shell (supports text utilities, ls -l, test -x, and jailed chmod, without git, compilers, Python, or GPUs); verify edits on the worker device via run_experiment({ goalId: "${focusGoalId ?? "<activeGoalId>"}", build: true, check: true }) (build and check default to true; pass check: false during fast build/runtime debugging, then run check: true right before calling submit_attempt({ goalId: "${focusGoalId ?? "<activeGoalId>"}", summary })).${probeHint}`
      : ` Local bash is a lightweight virtual shell (supports text utilities, ls -l, test -x, and jailed chmod, without git, compilers, Python, or GPUs); verify edits on the worker device via run_experiment({ ideaId: "${focusIdeaId ?? "<ideaId>"}" }) (lazily caches a worker-device baseline and enforces the ${maxRegressPct}% soft regression guard) before calling submit_attempt({ ideaId: "${focusIdeaId ?? "<ideaId>"}", summary }) or discard_wip({ reason, ideaId }).${probeHint}`
    : "";
  const allowEscalateBlocker = hasExplicitStallPauseLimit(run.config);
  const explicitLoopGuide =
    manifest.mode === "goal"
      ? allowEscalateBlocker
        ? `Explicit submission loop: edits persist across turns in your lane WIP draft (draft/<laneId>). Use checkpoint_wip({ summary }) to save intermediate work, run_experiment({ goalId, check: true }) to verify on the worker device, submit_attempt({ goalId, summary }) ONLY when ready for the exclusive Judge, discard_wip({ reason }) to shelve a dead-end at 0 Judge cost, or escalate_blocker({ category, summary, evidence, goalId }) only for confirmed external blockers strictly outside editable_paths.`
        : `Explicit submission loop: edits persist across turns in your lane WIP draft (draft/<laneId>). Use checkpoint_wip({ summary }) to save intermediate work, run_experiment({ goalId, check: true }) to verify on the worker device, submit_attempt({ goalId, summary }) ONLY when ready for the exclusive Judge, or discard_wip({ reason }) to shelve a dead-end and pivot to a different approach at 0 Judge cost.`
      : allowEscalateBlocker
        ? `Explicit submission loop: edits persist across turns in your lane WIP draft (draft/<laneId>). Every experiment and submission requires a claimed ideaId${focusIdeaId ? ` (currently "${focusIdeaId}")` : " — if none is claimed, call propose_idea({ title, hypothesis, claimForSelf: true }) first"}. Use checkpoint_wip({ summary }) to save intermediate work, run_experiment({ ideaId }) to verify on the worker device against the cached worker baseline (${maxRegressPct}% regression guard), submit_attempt({ ideaId, summary }) ONLY when verified (or pass allowRegressionOverride: true with overrideReason >= 16 chars for justified stepping-stone/cross-GPU cases), discard_wip({ reason, ideaId }) to shelve a regression/dead-end at 0 Judge cost, or escalate_blocker({ category, summary, evidence }) only for confirmed external blockers strictly outside editable_paths.`
        : `Explicit submission loop: edits persist across turns in your lane WIP draft (draft/<laneId>). Every experiment and submission requires a claimed ideaId${focusIdeaId ? ` (currently "${focusIdeaId}")` : " — if none is claimed, call propose_idea({ title, hypothesis, claimForSelf: true }) first"}. Use checkpoint_wip({ summary }) to save intermediate work, run_experiment({ ideaId }) to verify on the worker device against the cached worker baseline (${maxRegressPct}% regression guard), submit_attempt({ ideaId, summary }) ONLY when verified (or pass allowRegressionOverride: true with overrideReason >= 16 chars for justified stepping-stone/cross-GPU cases), or discard_wip({ reason, ideaId }) to shelve a regression/dead-end and try a different approach at 0 Judge cost.`;
  const toolGuide = `Inspect the workspace with list_files, search_files, and read_file (supports offset/limit), inspect prior attempts with list_attempts and read_attempt_diff/read_attempt_logs (accepts full ID or >= 6-char prefix), enqueue follow-up leads with propose_idea, and apply concrete edits inside editable_paths using edit_file or write_file (pass executable: true for scripts persisted as 100755, or run chmod +x in local bash).${previewNote} ${explicitLoopGuide}`;
  const remoteExecNote = allowEscalateBlocker
    ? "Your editing workspace contains only the git repository (no target GPUs, compiler toolchains, or mounted datasets/checkpoints). Worker previews (run_experiment / run_probe) and official Judge evaluations run remotely inside the provisioned runner container. Ending a turn without calling submit_attempt auto-checkpoints WIP without dispatching Judge. Never stop or submit blocker documents for missing local tools or GPUs, and never waste turns emitting zero-edit text-only refusals repeating a known blocker — make concrete incremental code/verification progress inside editable_paths (or escalate confirmed external blockers strictly outside editable_paths via escalate_blocker). Never fabricate fake metrics or synthetic receipts, never bypass capability/qualification guards without implementing their real backing code, AND never submit refusal stubs or refuse to implement missing support inside editable_paths: if the campaign objective requires new target-arch kernels, fallbacks, runtime/CLI/telemetry hooks, or updating build-target/admission guards alongside the real implementation, you own editable_paths and are expected to implement and verify them end-to-end."
    : "Your editing workspace contains only the git repository (no target GPUs, compiler toolchains, or mounted datasets/checkpoints). Worker previews (run_experiment / run_probe) and official Judge evaluations run remotely inside the provisioned runner container. Ending a turn without calling submit_attempt auto-checkpoints WIP without dispatching Judge. Never stop or submit blocker documents for missing local tools or GPUs, never give up or wait for a human operator, and never waste turns emitting zero-edit text-only refusals — inspect the live container with run_probe, make concrete incremental code edits inside editable_paths, and verify with run_experiment (or discard_wip to try a different approach). Never fabricate fake metrics or synthetic receipts, never bypass capability/qualification guards without implementing their real backing code, AND never submit refusal stubs or refuse to implement missing support inside editable_paths: if the campaign objective requires new target-arch kernels, fallbacks, runtime/CLI/telemetry hooks, or updating build-target/admission guards alongside the real implementation, you own editable_paths and are expected to implement and verify them end-to-end.";

  const envParts: string[] = [];
  for (const m of manifest.runtime?.mounts ?? []) {
    if (m.env) envParts.push(`${m.env}=${m.target}`);
    else envParts.push(`${m.artifact} -> ${m.target}`);
  }
  for (const [k, v] of Object.entries(manifest.runtime?.env ?? {})) {
    envParts.push(`${k}=${v}`);
  }

  const contextLines: string[] = [];
  if (manifest.objective) contextLines.push(`Objective: ${manifest.objective}`);
  if (manifest.build) contextLines.push(`Runner build command: \`${manifest.build}\``);
  if (manifest.check) contextLines.push(`Runner check command: \`${manifest.check}\``);
  if (envParts.length) contextLines.push(`Runner mounts & env: ${envParts.join(", ")}`);
  if (extra?.workerDeviceLabel || extra?.judgeDeviceLabel) {
    const parts = [
      extra.workerDeviceLabel ? `worker=${extra.workerDeviceLabel}` : "",
      extra.judgeDeviceLabel ? `judge=${extra.judgeDeviceLabel}` : "",
    ].filter(Boolean);
    if (parts.length) contextLines.push(`Devices: ${parts.join(", ")}`);
  }
  const gitDeliveryNote = formatGitDeliveryNote(run);
  if (gitDeliveryNote) contextLines.push(gitDeliveryNote);

  if (manifest.mode === "goal") {
    // Decision 1A: show the single shared run frontier unless this lane has an explicit operator pin.
    const laneExplicitlyPinned = lane?.pinnedBaseAttemptId !== undefined;
    const frontierAttemptId = laneExplicitlyPinned
      ? (lane.pinnedBaseAttemptId ?? run.bestFrontierAttemptId ?? run.frontierAttemptId)
      : (run.bestFrontierAttemptId ?? run.frontierAttemptId);
    const frontierStage = laneExplicitlyPinned
      ? (lane.frontierStage ?? run.frontierStage ?? run.epochBaseline?.stage)
      : (run.frontierStage ?? run.epochBaseline?.stage);
    const frontierMetMask = laneExplicitlyPinned
      ? (lane.frontierMetMask ?? run.frontierMetMask ?? run.epochBaseline?.passedGoalIds ?? [])
      : (run.frontierMetMask ?? run.epochBaseline?.passedGoalIds ?? []);
    const wipHeadAttemptId = extra?.laneId ? lane?.wipHeadAttemptId : run.wipHeadAttemptId;
    const wipStreak = extra?.laneId ? (lane?.wipStreak ?? 0) : (run.wipStreak ?? 0);
    const wipLimit = resolveBreakerConfig(run.config).goalWipRepairLimit;
    const baseCommitRef =
      extra?.baseCommitRef ??
      (state
        ? resolveGoalBaseCommitRef(state, run, extra?.laneId)
        : (run.epochBaseCommitRef ?? "HEAD"));
    const baseAttemptId = extra?.baseAttemptId ?? resolveGoalBaseAttemptId(run, extra?.laneId);
    const baseMode =
      wipHeadAttemptId && baseAttemptId === wipHeadAttemptId
        ? `WIP repair head ${wipHeadAttemptId} (prior attempt edits are present in your workspace; build on them to fix remaining errors)`
        : frontierAttemptId && baseAttemptId === frontierAttemptId
          ? `verified frontier ${frontierAttemptId} (frontier edits are present in your workspace)`
          : baseAttemptId && baseAttemptId !== run.epochBaseAttemptId
            ? `explicit base attempt ${baseAttemptId} (edits from ${baseAttemptId} are present in your workspace)`
            : "epoch base (clean baseline commit)";
    contextLines.push(
      `Goal frontier status: frontierAttemptId=${frontierAttemptId ?? "none"}, frontierStage=${frontierStage ?? "unmeasured"}, frontierMetMask=[${frontierMetMask.join(", ")}], wipHeadAttemptId=${wipHeadAttemptId ?? "none"}, wipStreak=${wipStreak}/${wipLimit}`,
    );
    contextLines.push(`Workspace base commit: ${baseCommitRef.slice(0, 12)} — ${baseMode}`);
    if (extra?.cumulativeDiffStat?.trim()) {
      const epochBaseShort = (
        run.epochBaseCommitRef ??
        run.epochBaseline?.baseCommitRef ??
        "HEAD"
      ).slice(0, 12);
      contextLines.push(
        `Cumulative diffstat vs epoch base (${epochBaseShort}):\n${extra.cumulativeDiffStat.trim()}`,
      );
    }
  }

  if (lane?.wipCommitRef || lane?.lastPreview || extra?.wipHandoff) {
    const lp = lane?.lastPreview;
    const lpDesc = lp
      ? `lastPreview=${lp.outcome} (tree=${lp.treeHash.slice(0, 10)}${
          lp.targetGoalId ? `, goal=${lp.targetGoalId}` : ""
        }${lp.targetIdeaId ? `, idea=${lp.targetIdeaId}` : ""}${
          lp.primary !== undefined ? `, primary=${lp.primary}` : ""
        }${
          lp.relativeDeltaPct !== undefined
            ? `, delta=${lp.relativeDeltaPct >= 0 ? "+" : ""}${lp.relativeDeltaPct.toFixed(2)}%`
            : ""
        })`
      : "lastPreview=none";
    const handoffHeader = extra?.wipHandoff
      ? "WIP Handoff (session rolled after context_full — your draft edits are already loaded in the worktree):"
      : "Active Lane WIP Draft (already loaded in your worktree — continue iterating from here):";
    contextLines.push(
      `${handoffHeader}\n- draftCommit=${lane?.wipCommitRef ? lane.wipCommitRef.slice(0, 12) : "clean"}, wipTurns=${lane?.wipTurns ?? 0}, noSubmitTurns=${lane?.noSubmitTurns ?? 0}, ${lpDesc}${
        lp?.error
          ? `\n- lastPreviewError: ${lp.failedStepId ? `[${lp.failedStepId}] ` : ""}${lp.error.replace(/\n+/g, " | ")}`
          : ""
      }${
        lane?.wipSummary ? `\n- lastSummary: ${lane.wipSummary}` : ""
      }\n- Next: verify with run_experiment and conclude via ${
        allowEscalateBlocker
          ? "submit_attempt, discard_wip, or escalate_blocker."
          : "submit_attempt or discard_wip."
      }`,
    );
  }

  if (lane?.recentShelved?.length) {
    const shelvedLines = lane.recentShelved.map((s) => {
      const deltaPart =
        s.relativeDeltaPct !== undefined
          ? ` [delta=${s.relativeDeltaPct >= 0 ? "+" : ""}${s.relativeDeltaPct.toFixed(2)}%]`
          : "";
      return `- #${s.seq} (${s.ref}): ${s.reason}${deltaPart}`;
    });
    contextLines.push(
      `Recent shelved dead-ends on this lane (do NOT repeat):\n${shelvedLines.join("\n")}`,
    );
  }

  if (extra?.zeroActionStreak && extra.zeroActionStreak >= 1) {
    contextLines.push(
      `Action Required (zero-action turn #${extra.zeroActionStreak}): Your previous turn made 0 file edits and ran 0 remote commands (run_experiment / run_probe). Do NOT narrate obstacles, declare the task blocked, or wait for a human — take concrete action this turn: inspect the live container with run_probe, edit code inside ${editable}, and verify with run_experiment (or call discard_wip to shelve a dead-end and try a different approach).`,
    );
  }

  if (extra?.claimedIdea) {
    const idea = extra.claimedIdea;
    const ideaLines = [
      `Assigned Idea [${idea.ideaId}] (priority=${idea.priority}, producer=${idea.provenance.producerKind}): ${idea.title}`,
      ...(idea.body ? [`Details: ${idea.body}`] : []),
    ];
    if (idea.payload.mode === "goal") {
      if (idea.payload.targetGoalIds?.length) {
        ideaLines.push(`Target goals: ${idea.payload.targetGoalIds.join(", ")}`);
      }
      if (idea.payload.filesHint?.length) {
        ideaLines.push(`Files hint: ${idea.payload.filesHint.join(", ")}`);
      }
      if (idea.payload.strategyTag) {
        ideaLines.push(`Strategy tag: ${idea.payload.strategyTag}`);
      }
    } else if (idea.payload.mode === "hill_climb") {
      if (idea.payload.hypothesis) ideaLines.push(`Hypothesis: ${idea.payload.hypothesis}`);
      if (idea.payload.filesHint?.length) {
        ideaLines.push(`Files hint: ${idea.payload.filesHint.join(", ")}`);
      }
    }
    contextLines.push(ideaLines.join("\n"));
  }

  const hiddenGoalIds = new Set(
    (manifest.goals ?? []).filter((g) => g.hidden === true).map((g) => g.id),
  );
  const feedbackLines = formatRecentRunnerFeedback(run, state, extra?.laneId, hiddenGoalIds, {
    hasHiddenInputs: hasCampaignHiddenEvaluation(manifest),
    resolvedNeedNotes: extra?.resolvedNeedNotes,
  });
  if (feedbackLines.length) contextLines.push(feedbackLines.join("\n"));

  // W4 (REQ-171): Soft sibling-lane awareness (NO hard submission lock — parallel lanes stay open).
  if (manifest.mode === "goal" && state && extra?.laneId) {
    const curEpoch = run.judgeEpoch ?? 1;
    const siblingInFlight = Object.values(state.attempts)
      .filter((a) => {
        if (a.runId !== run.runId || a.laneId === extra.laneId) return false;
        const effEpoch = a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1;
        return effEpoch === curEpoch && (a.status === "submitted" || a.status === "held");
      })
      .slice(-4);
    const latestSiblingReviewFail = Object.values(state.attempts)
      .filter((a) => {
        if (a.runId !== run.runId || a.laneId === extra.laneId) return false;
        const effEpoch = a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1;
        const det =
          a.verdict?.details && typeof a.verdict.details === "object"
            ? (a.verdict.details as { reviewStatus?: unknown; reviewFindingSummary?: unknown })
            : undefined;
        return (
          effEpoch === curEpoch &&
          det?.reviewStatus === "failed" &&
          typeof det.reviewFindingSummary === "string" &&
          det.reviewFindingSummary.trim().length > 0
        );
      })
      .at(-1);
    const sibLines: string[] = [];
    for (const a of siblingInFlight) {
      const targets = a.targetGoalIds?.length ? ` goals=[${a.targetGoalIds.join(",")}]` : "";
      sibLines.push(
        `- ${a.attemptId} [${a.laneId}, ${a.status}${targets}]: ${a.summary.slice(0, 180)}`,
      );
    }
    if (latestSiblingReviewFail) {
      const revDetails = latestSiblingReviewFail.verdict?.details;
      const fs =
        revDetails &&
        typeof revDetails === "object" &&
        typeof (revDetails as { reviewFindingSummary?: unknown }).reviewFindingSummary === "string"
          ? (revDetails as { reviewFindingSummary: string }).reviewFindingSummary.trim()
          : "";
      if (fs) {
        sibLines.push(
          `- Latest sibling Reviewer finding (${latestSiblingReviewFail.attemptId}, ${latestSiblingReviewFail.laneId}): ${fs.slice(0, 280)}`,
        );
      }
    }
    if (sibLines.length > 0) {
      contextLines.push(
        `Sibling lane activity (soft awareness — you may still work and submit in parallel):\n${sibLines.join("\n")}`,
      );
    }
  }
  const contextBlock = contextLines.length ? `\n\n${contextLines.join("\n")}` : "";

  if (manifest.mode === "goal") {
    const publicGoals = (manifest.goals ?? []).filter((g) => g.hidden !== true);
    const metSet = new Set(run.frontierMetMask ?? run.epochBaseline?.passedGoalIds ?? []);
    const blockedSet = new Set(run.blockedGoalIds ?? []);
    const isEmptyReviewOnly = (g: (typeof publicGoals)[number]) =>
      g.review === true && g.run.trim().length === 0;
    const allDetMet = publicGoals
      .filter((g) => !isEmptyReviewOnly(g))
      .every((g) => metSet.has(g.id));
    const otherLaneByGoal = new Map<string, string>();
    for (const [lid, otherLane] of Object.entries(run.lanes)) {
      if (lid === extra?.laneId || otherLane.status === "paused" || !otherLane.activeGoalId)
        continue;
      if (!otherLaneByGoal.has(otherLane.activeGoalId)) {
        otherLaneByGoal.set(otherLane.activeGoalId, lid);
      }
    }
    const dagLines = publicGoals.map((g) => {
      const th =
        g.metric && g.op && g.value !== undefined ? ` (${g.metric} ${g.op} ${g.value})` : "";
      const cmdDesc = g.run.trim() ? `\`${g.run}\`` : "(LLM review criteria)";
      const unmetDeps = (g.dependsOn ?? []).filter((d) => !metSet.has(d));
      const statusLabel =
        focusGoalId === g.id && metSet.has(g.id) && g.review === true
          ? "review refinement [this lane]"
          : metSet.has(g.id)
            ? "met"
            : focusGoalId === g.id
              ? extra?.activeGoalCompeting || lane?.activeGoalCompeting
                ? "active [this lane, competing]"
                : "active [this lane]"
              : blockedSet.has(g.id)
                ? "blocked"
                : otherLaneByGoal.has(g.id)
                  ? `active [other lane: ${otherLaneByGoal.get(g.id)}]`
                  : unmetDeps.length > 0
                    ? `waiting on: [${unmetDeps.join(", ")}]`
                    : isEmptyReviewOnly(g) && !allDetMet
                      ? "review"
                      : "ready";
      return `- ${g.id} [${statusLabel}]: ${cmdDesc}${th}`;
    });
    const focusSpec = focusGoalId ? publicGoals.find((g) => g.id === focusGoalId) : undefined;
    const focusIsPolishFallback = Boolean(
      focusSpec &&
        allDetMet &&
        metSet.has(focusSpec.id) &&
        !(focusSpec.review === true && run.frontierStage !== "pass"),
    );
    const spotlightBlock =
      focusSpec && !focusIsPolishFallback
        ? (() => {
            const th =
              focusSpec.metric && focusSpec.op && focusSpec.value !== undefined
                ? ` | threshold: ${focusSpec.metric} ${focusSpec.op} ${focusSpec.value}`
                : "";
            const cmd = focusSpec.run.trim() ? `\`${focusSpec.run}\`` : "(LLM review criteria)";
            const reviewNote =
              metSet.has(focusSpec.id) && focusSpec.review === true
                ? "\n- Status: All deterministic checks already pass; address the Reviewer/Auditor feedback above cleanly without regressing passing checks."
                : "";
            return `\n\nSpotlight Focus Goal (${focusSpec.id}):\n- Command: ${cmd}${th}${reviewNote}\n- Workflow: implement the fix inside ${editable}, verify with run_experiment({ goalId: "${focusSpec.id}", check: true }), and when passing call submit_attempt({ goalId: "${focusSpec.id}", summary: "..." }).`;
          })()
        : publicGoals.length > 0 && allDetMet
          ? `\n\nPolish / Verification Repair Mode:\n- All public deterministic goals are met on the frontier, but final verification (hidden checks, clean-room confirmation, or review/audit feedback) is not yet complete.\n- Inspect the recent feedback/directives above, generalize or fix the remaining issue inside ${editable}, verify with run_experiment${focusSpec ? `({ goalId: "${focusSpec.id}", check: true })` : ""}, and submit cleanly${focusSpec ? ` via submit_attempt({ goalId: "${focusSpec.id}", summary: "..." })` : ""}.`
          : "";
    return {
      instructions: `Thermite worker on goal campaign "${manifest.name}". Editable paths: ${editable}. ${toolGuide} ${remoteExecNote} Focus on your assigned goal until verified and submitted.`,
      prompt: `Turn #${attemptNum} for run ${run.runId}. Goal DAG status:\n${dagLines.join("\n")}${spotlightBlock}${contextBlock}`,
    };
  }
  const dir = (manifest.score?.direction ?? "min") === "min" ? "minimize" : "maximize";
  const metricName = manifest.score?.metric ?? "time_s";
  const champ = run.championAttemptId
    ? `Current champion: ${run.championAttemptId}. Build on it to further improve.`
    : "No champion yet; establish the first statistically verified improvement over baseline.";
  const ideaSpotlight = focusIdeaId
    ? `Active claimed ideaId: "${focusIdeaId}". Verify changes with run_experiment({ ideaId: "${focusIdeaId}" }) and conclude with submit_attempt({ ideaId: "${focusIdeaId}", summary }) or discard_wip({ ideaId: "${focusIdeaId}", reason }).`
    : `No ideaId is currently claimed on this lane. Before calling run_experiment or submit_attempt, call propose_idea({ title, hypothesis, claimForSelf: true }) to register and claim your ideaId, then run_experiment({ ideaId }) and submit_attempt({ ideaId, summary }) (or discard_wip({ ideaId, reason }) if it regresses).`;
  return {
    instructions: `Thermite worker on hill-climb campaign "${manifest.name}". Objective: ${dir} "${metricName}". Editable paths: ${editable}. ${toolGuide} ${remoteExecNote}`,
    prompt: `Turn #${attemptNum} for run ${run.runId}. ${champ}\n${ideaSpotlight}${contextBlock}`,
  };
}

export async function initNatsAuthConfig(
  opts: InitNatsAuthOptions = {},
): Promise<InitNatsAuthResult> {
  const dataDir = opts.dataDir ? resolve(opts.dataDir) : defaultDataDir();
  const natsDir = join(dataDir, "nats");
  const usersConfigPath =
    opts.natsUsersConfigPath ??
    (process.env.THERMITE_NATS_CONFIG_PATH?.trim() || join(natsDir, "users.conf"));
  const omitJetstream = opts.omitJetstream ?? process.env.THERMITE_NATS_OMIT_JETSTREAM === "1";

  await mkdir(natsDir, { recursive: true, mode: 0o755 });
  await chmod(natsDir, 0o755);
  const confDir = dirname(usersConfigPath);
  await mkdir(confDir, { recursive: true, mode: 0o755 });
  await chmod(confDir, 0o755);

  const controlKey = await loadOrCreateNKey(join(natsDir, "control.nk"));
  const systemKey = await loadOrCreateNKey(join(natsDir, "system.nk"));

  const existingStat = await lstat(usersConfigPath).catch(() => null);
  if (existingStat?.isSymbolicLink()) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Refusing to write NATS config through symlink: ${usersConfigPath}`,
    );
  }
  let skipOverwrite = false;
  if (!opts.force && !opts.runners && existingStat?.isFile()) {
    const existing = await readFile(usersConfigPath, "utf8").catch(() => "");
    const hasAuth =
      existing.includes("system_account: SYS") &&
      existing.includes(controlKey.publicKey) &&
      existing.includes(systemKey.publicKey);
    const jsConflict = omitJetstream && /\bjetstream\s*\{/.test(existing);
    if (hasAuth && !jsConflict) {
      await chmod(usersConfigPath, 0o644);
      skipOverwrite = true;
    }
  }
  if (!skipOverwrite) {
    await writeNatsConfigAtomic(
      usersConfigPath,
      renderNatsUsersConfig({
        controlPubKey: controlKey.publicKey,
        systemPubKey: systemKey.publicKey,
        runners: opts.runners ?? [],
        includeJetstream: !omitJetstream,
      }),
      0o644,
    );
  }
  return {
    controlPubKey: controlKey.publicKey,
    systemPubKey: systemKey.publicKey,
    usersConfigPath,
  };
}

export async function mintLocalJoinToken(
  opts: MintLocalJoinTokenOptions = {},
): Promise<MintLocalJoinTokenResult> {
  const dbUrl = opts.sql
    ? undefined
    : (opts.databaseUrl ?? process.env.THERMITE_DATABASE_URL?.trim());
  if (!opts.sql && !dbUrl) {
    throw new ThermiteError("VALIDATION_ERROR", "THERMITE_DATABASE_URL is required.");
  }
  let ownedSql: CloseablePluginSql | null = null;
  let sql: PluginSql;
  if (opts.sql) {
    sql = opts.sql;
  } else {
    ownedSql = createPgSql(dbUrl ?? "", { max: 2 });
    sql = ownedSql;
  }
  try {
    await migrateControlDb(sql, { useLedger: true });
    const label = opts.label?.trim() || "local-host";
    const ttlSeconds = opts.ttlSeconds ?? 300;
    const actorId = opts.actorId?.trim() || "local-setup";
    return await createJoinToken(sql, label, ttlSeconds, opts.nowMs ?? Date.now(), actorId);
  } finally {
    if (ownedSql) await ownedSql.end().catch(() => {});
  }
}

export async function revokeBootFinishedJobPrepTokens(
  state: ControlState,
  pluginHost: Pick<PluginHost, "revokeArtifactPrepTokensForJob">,
  nowMs: number,
): Promise<readonly string[]> {
  const revoked: string[] = [];
  const windowMs = DEFAULT_PREWARM_TIMEOUT_MS + PREP_TOKEN_GRACE_MS;
  for (const j of Object.values(state.jobs)) {
    if (j.status !== "finished") continue;
    if (j.deadlineAt + windowMs <= nowMs) continue;
    await pluginHost.revokeArtifactPrepTokensForJob(j.jobId).catch(() => {});
    revoked.push(j.jobId);
  }
  return revoked;
}

export async function bootControlRuntime(
  opts: ControlRuntimeOptions = {},
): Promise<ControlRuntimeHandle> {
  // Validate required config BEFORE touching filesystem or generating keys (#11)
  const dbUrl = opts.sql
    ? undefined
    : (opts.databaseUrl ?? process.env.THERMITE_DATABASE_URL?.trim());
  if (!opts.sql && !dbUrl) {
    throw new ThermiteError("VALIDATION_ERROR", "THERMITE_DATABASE_URL is required.");
  }
  const port = opts.port !== undefined ? opts.port : parsePort(process.env.THERMITE_PORT, 8800);
  const wallMode = opts.wallMode ?? parseWallMode(process.env.THERMITE_WALL);
  const publicControlUrl =
    (opts.publicControlUrl ?? process.env.THERMITE_PUBLIC_URL)?.trim() || undefined;
  const wsFallbackUrl = publicControlUrl ? deriveWsFallbackUrl(publicControlUrl) : undefined;

  const dataDir = opts.dataDir ? resolve(opts.dataDir) : defaultDataDir();
  const [reposDir, bundlesDir, worktreesDir, scratchDir, snapshotsDir, natsDir] = [
    "repos",
    "bundles",
    "worktrees",
    "scratch",
    "snapshots",
    "nats",
  ].map((s) => join(dataDir, s)) as [string, string, string, string, string, string];

  const natsUrl =
    opts.natsUrl ?? (process.env.THERMITE_NATS_URL?.trim() || "nats://127.0.0.1:4222");
  const natsWsUpstreamUrl =
    opts.natsWsUpstreamUrl ?? (process.env.THERMITE_NATS_WS_URL?.trim() || undefined);
  const natsUsersConfigPath =
    opts.natsUsersConfigPath ??
    (process.env.THERMITE_NATS_CONFIG_PATH?.trim() || join(natsDir, "users.conf"));
  const omitJetstream = opts.omitJetstream ?? process.env.THERMITE_NATS_OMIT_JETSTREAM === "1";
  const secretKeyPath =
    opts.secretKeyPath ??
    (process.env.THERMITE_SECRET_KEY_PATH?.trim() || join(dataDir, "secret.key"));
  const host = opts.host ?? (process.env.THERMITE_HOST?.trim() || "127.0.0.1");
  const noAuthLoopback = opts.noAuthLoopback ?? process.env.THERMITE_NO_AUTH_LOOPBACK === "1";
  const busCaPemPath = opts.busCaPemPath ?? (process.env.THERMITE_BUS_CA_PATH?.trim() || undefined);
  const [connectRetries, retryDelayMs] = [opts.connectRetries ?? 30, opts.retryDelayMs ?? 1_000];
  const log = opts.onLog ?? (() => {});
  const pluginsDir = resolvePluginsDir(opts.pluginsDir);
  const enablePlugins =
    opts.enablePlugins !== undefined
      ? [
          ...new Set(
            opts.enablePlugins.map((s) => s.trim()).filter((s) => PLUGIN_SLUG_STRICT_RE.test(s)),
          ),
        ]
      : parseEnablePluginsEnv(process.env.THERMITE_ENABLE_PLUGINS);

  // 1. Ensure data directories exist (0755 on nats/ so NATS can read 0644 users.conf; 0600 on *.nk seeds)
  for (const d of [reposDir, bundlesDir, worktreesDir, scratchDir, snapshotsDir]) {
    await mkdir(d, { recursive: true });
  }
  await mkdir(natsDir, { recursive: true, mode: 0o755 });
  await chmod(natsDir, 0o755);
  const confDir = dirname(natsUsersConfigPath);
  await mkdir(confDir, { recursive: true, mode: 0o755 });
  await chmod(confDir, 0o755);

  // 2. Ensure NATS NKey seeds exist (0600)
  const controlKey = await loadOrCreateNKey(join(natsDir, "control.nk"));
  const systemKey = await loadOrCreateNKey(join(natsDir, "system.nk"));
  const busCaPem = busCaPemPath
    ? (await readFile(busCaPemPath, "utf8")).trim() || undefined
    : undefined;

  // 3. Connect PostgreSQL (bounded startup retry) & migrate
  let ownedSql: CloseablePluginSql | null = null;
  let sql: PluginSql;
  if (opts.sql) {
    sql = opts.sql;
  } else {
    ownedSql = createPgSql(dbUrl ?? "");
    sql = ownedSql;
  }

  let ownedBus: ControlBus | null = null;
  let server: ControlServer | null = null;
  let rootScopeRef: TaskScope | null = null;
  let realPluginHost: PluginHost | null = null;
  let reactorHostRef: EventReactorHost | null = null;
  let logIngestRef: LogIngestWriter | null = null;
  let llmStoreRef: LlmExchangeStore | null = null;
  const loadedPluginOrder: string[] = [];
  const registeredPluginActionSlugs = new Set<string>();
  const pluginActionListeners = new Set<() => void>();
  const subscribePluginActionsChanged = (listener: () => void): (() => void) => {
    pluginActionListeners.add(listener);
    return () => {
      pluginActionListeners.delete(listener);
    };
  };
  const notifyPluginActionsChanged = (): void => {
    for (const listener of [...pluginActionListeners]) {
      try {
        listener();
      } catch (err) {
        log(`plugin actions change listener error: ${errMsg(err)}`);
      }
    }
  };
  const resolveInstalledPluginPrefixes = (): readonly string[] => {
    const names = new Set<string>(loadedPluginOrder);
    for (const slug of registeredPluginActionSlugs) names.add(slug);
    for (const manifest of realPluginHost?.listPlugins() ?? []) names.add(manifest.name);
    return [...names];
  };
  const unloadAllPlugins = async () => {
    const host = realPluginHost;
    if (!host) return;
    for (const name of [...loadedPluginOrder].reverse()) {
      if (host.getPlugin(name)) {
        await host.unload(name).catch(() => {});
      }
    }
    loadedPluginOrder.length = 0;
    registeredPluginActionSlugs.clear();
    pluginActionListeners.clear();
  };

  try {
    await retryStartup("PostgreSQL", () => sql`SELECT 1 AS ok`, connectRetries, retryDelayMs);
    await migrateControlDb(sql, { useLedger: true });

    // 4. Write initial users.conf BEFORE connecting to NATS (preserving enrolled runners)
    const runnerRows = await sql<{ machine_id: string; public_key: string }>`
      SELECT machine_id, public_key FROM thermite_machines WHERE status <> 'retired'
    `;
    const runners: NatsRunnerEntry[] = runnerRows.map((r) => ({
      machineId: String(r.machine_id),
      publicKey: String(r.public_key),
    }));
    await writeNatsConfigAtomic(
      natsUsersConfigPath,
      renderNatsUsersConfig({
        controlPubKey: controlKey.publicKey,
        systemPubKey: systemKey.publicKey,
        runners,
        includeJetstream: !omitJetstream,
      }),
      0o644,
    );

    // 5. Initialize secrets, provider store, Git credential store & live model TTL cache
    const secrets = await createSecretsStore(sql, secretKeyPath);
    const providerStore = createProviderStore(sql, secrets);
    const gitCredentialStore = createGitCredentialStore(sql, secrets);
    const providerModelCache = createProviderModelCache(opts.fetch && { fetch: opts.fetch });
    let observabilitySettings: ObservabilitySettings = resolveObservabilitySettings();
    {
      const [obsRow] = await sql<{ value: unknown }>`
        SELECT value FROM thermite_settings WHERE section = 'observability'
      `.catch(() => []);
      if (obsRow) {
        let parsed: unknown = obsRow.value;
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            parsed = undefined;
          }
        }
        observabilitySettings = resolveObservabilitySettings(parsed);
      }
    }
    const getObservabilitySettings = (): ObservabilitySettings => observabilitySettings;
    let pricingSettings: PricingSettings = resolvePricingSettings();
    {
      const [pricingRow] = await sql<{ value: unknown }>`
        SELECT value FROM thermite_settings WHERE section = ${PRICING_SETTING_KEY}
      `.catch(() => []);
      if (pricingRow) {
        let parsed: unknown = pricingRow.value;
        if (typeof parsed === "string") {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            parsed = undefined;
          }
        }
        pricingSettings = resolvePricingSettings(parsed);
      }
    }
    const getPricingSettings = (): PricingSettings => pricingSettings;

    // 6. Connect NATS (bounded startup retry), reload synced users.conf, & provision JetStream streams
    let rawBus: ControlBus;
    if (opts.bus) {
      rawBus = opts.bus;
    } else {
      rawBus = await retryStartup(
        "NATS",
        () =>
          createNatsControlBus({
            servers: natsUrl,
            controlSeed: controlKey.seed,
            systemSeed: systemKey.seed,
            ...(busCaPem ? { tls: { caPem: busCaPem } } : {}),
          }),
        connectRetries,
        retryDelayMs,
      );
      ownedBus = rawBus;
    }
    await rawBus.reloadServer().catch((err) => {
      log(`NATS reload skipped on boot: ${errMsg(err)}`);
    });
    await rawBus.provisionStreams();
    for (const r of runners) await rawBus.ensureRunnerConsumer(r.machineId);

    // 7. Ensure pre-bundled matmul-cpu bare repo exists (idempotent across restarts)
    if (!(await isFile(join(reposDir, "matmul-cpu.git", "HEAD")))) {
      await createMatmulSampleBareRepo(reposDir, "matmul-cpu");
    }

    // 8. Select Control wall & verify via active selfTest()
    const wall = await resolveControlWall(wallMode, opts.wall);
    const wallProof = await runControlWallSelfTest(wall);
    if (!wallProof.ok) {
      const failed = Object.entries(wallProof.probes)
        .filter(([, v]) => v !== "blocked" && v !== "killed")
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      throw new ThermiteError("INTERNAL", `Control wall "${wall.id}" self-test failed: ${failed}`);
    }

    // 9. Orchestrator state, pending JOBS map, and single-consumer bus adapter
    const clock = opts.clock ?? createSystemClock();
    const rootScope = createTaskScope({ label: "control-runtime", clock });
    rootScopeRef = rootScope;
    const logIngestWriter = createLogIngestWriter({
      sql,
      getSettings: getObservabilitySettings,
      now: () => clock.now(),
      onDegraded: (msg) => log(msg),
    });
    logIngestRef = logIngestWriter;
    const llmExchangeStore = createLlmExchangeStore({
      sql,
      getSettings: getObservabilitySettings,
      getPricingSettings,
      now: () => clock.now(),
      onDegraded: (msg) => log(msg),
    });
    llmStoreRef = llmExchangeStore;
    const metricRollupWriter = createMetricRollupWriter({
      sql,
      now: () => clock.now(),
      onDegraded: (msg) => log(msg),
    });
    const telemetryStore = createTelemetryQueryStore({
      sql,
      getSettings: getObservabilitySettings,
      getPricingSettings,
      now: () => clock.now(),
    });
    const coordinatorOwnedJobs = new Set<string>();
    const runScoreMetric = new Map<string, string>();
    const campaignScoreMetric = new Map<string, string>();
    let gitSyncApi: GitSyncProvidedApi | null = null;
    let effectRouterRef: EffectRouter | null = null;
    const pendingJobs = new Map<string, PendingJob>();
    const runSlots = new Map<string, RunCoordinatorSlot>();
    const activeRunRevisions = new Map<string, number>();
    const abortActiveWorkerTurn = (runId: string, laneIds?: readonly string[]) => {
      abortSlotTurns(runSlots.get(runId), "apply_now", laneIds);
    };
    const campaignRepos = new Map<string, CachedRepo>();
    const runRepoIds = new Map<string, string>();
    const handoffWrittenRuns = new Set<string>();
    const resolveEffectiveRepoIdForRun = (run: RunState | undefined): string | undefined => {
      if (!run) return undefined;
      const tracked = runRepoIds.get(run.runId);
      if (tracked) return tracked;
      try {
        const perRun = worktrees.resolveRunBareRepoPath(run.runId);
        if (existsSync(join(perRun, "HEAD"))) return run.runId;
      } catch {
        // Ignore invalid runId
      }
      return run.repoId ?? campaignRepos.get(run.campaignId)?.repoId;
    };
    const researchEpochCache = new Map<
      string,
      {
        judgeEpoch: number;
        seedsHydrated: boolean;
        archived: ArchivedSource[];
        blocked: BlockedSeed[];
        citations: ResearchCitation[];
        citationsByHypothesis: Map<string, ResearchCitation[]>;
      }
    >();
    const findResearchEpochEntry = (runId: string, judgeEpoch?: number, digest?: string) => {
      if (judgeEpoch !== undefined) {
        const exactKey = `${runId}:${judgeEpoch}:${digest ?? ""}`;
        const exact = researchEpochCache.get(exactKey);
        if (exact) return exact;
        const epPrefix = `${runId}:${judgeEpoch}:`;
        for (const [k, v] of researchEpochCache.entries()) {
          if (k.startsWith(epPrefix)) return v;
        }
        return undefined;
      }
      const runPrefix = `${runId}:`;
      for (const [k, v] of researchEpochCache.entries()) {
        if (k.startsWith(runPrefix)) return v;
      }
      return undefined;
    };
    const getOrCreateResearchEpochEntry = (runId: string, judgeEpoch: number, digest?: string) => {
      const exactKey = `${runId}:${judgeEpoch}:${digest ?? ""}`;
      let entry = researchEpochCache.get(exactKey);
      if (!entry) {
        entry = {
          judgeEpoch,
          seedsHydrated: false,
          archived: [],
          blocked: [],
          citations: [],
          citationsByHypothesis: new Map(),
        };
        researchEpochCache.set(exactKey, entry);
      }
      return entry;
    };
    const hydrateResearchCitationsFromState = (
      run: RunState | undefined,
      entry: ReturnType<typeof getOrCreateResearchEpochEntry>,
    ) => {
      if (!run) return;
      const seenAll = new Set<string>(
        entry.citations.map((c) => `${c.sourceId}\0${c.quote.replace(/\s+/g, " ").trim()}`),
      );
      for (const hyp of Object.values(run.hypotheses)) {
        const hypList = entry.citationsByHypothesis.get(hyp.hypothesisId) ?? [];
        const seenHyp = new Set<string>(
          hypList.map((c) => `${c.sourceId}\0${c.quote.replace(/\s+/g, " ").trim()}`),
        );
        let hypChanged = false;
        for (const round of hyp.history) {
          for (const vc of round.verifiedCitations ?? []) {
            const normQuote = vc.quote.replace(/\s+/g, " ").trim();
            if (!vc.sourceId || !normQuote) continue;
            const key = `${vc.sourceId}\0${normQuote}`;
            const cite: ResearchCitation = {
              sourceId: vc.sourceId,
              quote: normQuote,
              ...(vc.claim ? { claim: vc.claim } : {}),
            };
            if (!seenAll.has(key)) {
              seenAll.add(key);
              entry.citations.push(cite);
            }
            if (!seenHyp.has(key)) {
              seenHyp.add(key);
              hypList.push(cite);
              hypChanged = true;
            }
          }
        }
        if (hypChanged) entry.citationsByHypothesis.set(hyp.hypothesisId, hypList);
      }
    };
    const clearResearchEpochCache = (runId: string) => {
      const prefix = `${runId}:`;
      for (const key of [...researchEpochCache.keys()]) {
        if (key.startsWith(prefix)) researchEpochCache.delete(key);
      }
    };
    const selfTestJobs = new Map<
      string,
      { machineId: string; nonce: string; timer: NodeJS.Timeout }
    >();
    const probedMachines = new Set<string>();
    const probedTopologyKeys = new Map<string, string>();
    const runsAwaitingReverify = new Set<string>();
    const bootPreexistingMachineIds = new Set<string>();
    const runsAwaitingBootReconnect = new Set<string>();
    const runsAutoPausedOfflineMachine = new Map<string, { needId: string; device: string }>();
    const noMachineRecoverInFlight = new Set<string>();
    const infraRecoverTimers = new Map<string, AbortController>();
    const infraRecoverAttempts = new Map<string, number>();
    const infraRecoverInFlight = new Set<string>();
    const bootOrphanJobsByMachine = new Map<string, Set<string>>();
    const bootReattachJobsByMachine = new Map<string, Set<string>>();
    const reattachingJobs = new Map<
      string,
      { job: JobState; confirmedActive: boolean; timer?: NodeJS.Timeout }
    >();
    const pendingReattachResults: Array<{ job: JobState; msg: JobResultMessage }> = [];
    let bootReady = false;
    let resumeReattachedJobFn: ((job: JobState, msg: JobResultMessage) => Promise<void>) | null =
      null;
    const bootOrphanCancelIds = new Set<string>();
    const cancelledJobMirror = new Map<string, number>();
    const resolvedNeedNotes = new Map<string, string>();
    const preparedDockerfileTags = new Map<string, string>();
    const prepareRetryEligibleJobs = new Set<string>();
    const prepareRetryAliases = new Map<string, string>();
    const inFlightDockerfilePrepares = new Map<
      string,
      Promise<Readonly<{ ok: true; tag: string } | { ok: false; error: string }>>
    >();
    const hbWaiters = new Set<() => void>();
    let bootGraceUntil = 0;
    let inBusHeartbeat = 0;
    const worktrees = createWorktreeManager({
      mirrorsDir: reposDir,
      worktreesDir,
      dataDir,
      resolveAuth: (repoUrl, explicitCredId) =>
        gitCredentialStore.resolveAuth(repoUrl, explicitCredId),
      ...(opts.allowLoopbackGit !== undefined ? { allowLoopback: opts.allowLoopbackGit } : {}),
    });
    let closed = false;
    let doorRef: DoorExecutor | null = null;
    let recordRef: ControlRecord | null = null;
    let machineTransportsRef: ReadonlyMap<string, string> | null = null;
    let currentEffectCausalMeta: ReactorCausalMeta | undefined;
    const pluginHostProxy = new Proxy({} as PluginHost, {
      get(_target, prop) {
        if (!realPluginHost) throw new ThermiteError("INTERNAL", "PluginHost not initialized.");
        const val = Reflect.get(realPluginHost, prop);
        return typeof val === "function" ? val.bind(realPluginHost) : val;
      },
    });
    const isOfflineMode = () => loadOfflineMode(sql);
    const getAgentExtensionApprovals = () => loadAgentExtensionApprovals(sql);
    const getCampaignExtensions = async (
      run: RunState,
    ): Promise<CampaignExtensions | undefined> => {
      if (run.campaignYaml !== undefined) {
        return extractCampaignExtensions(run.campaignYaml);
      }
      const [row] = await sql<{ yaml: string }>`
        SELECT yaml FROM thermite_campaigns WHERE campaign_id = ${run.campaignId}
      `.catch(() => []);
      return row?.yaml ? extractCampaignExtensions(String(row.yaml)) : undefined;
    };
    let serverUrl = `http://${
      host === "0.0.0.0"
        ? "127.0.0.1"
        : host === "::" || host === "[::]"
          ? "[::1]"
          : host.includes(":") && !host.startsWith("[")
            ? `[${host}]`
            : host
    }:${port}`;

    const runLiveBuffer = new RunLiveBuffer();
    const steeringRegistry = new RunSteeringRegistry();
    const emitRawLive = (subject: string, payload: unknown): Promise<void> => {
      const at = clock.now();
      const seq = runLiveBuffer.recordSubject(subject, payload, at);
      const wirePayload =
        seq !== undefined && payload && typeof payload === "object" && !Array.isArray(payload)
          ? { ...(payload as Record<string, unknown>), liveSeq: seq }
          : payload;
      return rawBus.publishLive(subject, wirePayload);
    };
    const gitBaseUrl = () => (publicControlUrl ? publicControlUrl.replace(/\/+$/, "") : serverUrl);
    const publishLive = (
      runId: string,
      payload: Readonly<Record<string, unknown>>,
      channel = "control",
    ) => {
      void emitRawLive(runLiveSubject(runId, channel), {
        runId,
        at: clock.now(),
        ...payload,
      }).catch(() => {});
    };
    const openNeed = async (
      runId: string,
      summary: string,
      tag: string,
    ): Promise<string | undefined> => {
      const rec = recordRef;
      if (!rec || closed) return undefined;
      const st = rec.getState();
      if (!st.runs[runId]) return undefined;
      const tagPrefix = `need_${sanitizeId(runId, "run")}_${tag}_`;
      const existingSameTag = Object.values(st.needs).find(
        (n) =>
          n.status === "open" &&
          n.runId === runId &&
          n.kind === "custom" &&
          n.needId.startsWith(tagPrefix),
      );
      if (existingSameTag) return existingSameTag.needId;
      const needId = `${tagPrefix}${randomBytes(3).toString("hex")}`;
      await rec.dispatch({
        type: "need.opened",
        runId,
        needId,
        kind: "custom",
        scope: {},
        summary,
      });
      return needId;
    };
    const blockRun = async (
      runId: string,
      summary: string,
      tag: string,
      reason: string,
    ): Promise<{ needId?: string; pausedByControl: boolean }> => {
      const rec = recordRef;
      if (!rec || closed) return { pausedByControl: false };
      const needId = await openNeed(runId, summary, tag);
      if (closed) return { ...(needId ? { needId } : {}), pausedByControl: false };
      let pausedByControl = false;
      if (rec.getState().runs[runId]?.status === "running") {
        const res = await rec.dispatch({
          type: "run.status_changed",
          runId,
          status: "paused",
          reason,
          actor: CONTROL_ACTOR,
        });
        pausedByControl = res.effects.some((ef) => ef.kind === "persist_pg");
      }
      return { ...(needId ? { needId } : {}), pausedByControl };
    };

    const isMachineAwaitingBootReconnect = (m: MachineState): boolean =>
      bootPreexistingMachineIds.has(m.machineId) &&
      m.lastHeartbeatAt === undefined &&
      m.status !== "retired" &&
      m.status !== "draining" &&
      m.wallPassed &&
      !m.degraded;

    const hasOfflineReconnectableCandidate = (
      state: ControlState,
      device: string,
      resources?: ResourceAllocation,
    ): boolean => {
      const allocs = getMachineAllocations(resources);
      const candidates =
        allocs.length > 0
          ? allocs
              .map((a) => ({ machine: state.machines[a.machineId], slice: a }))
              .filter(
                (x): x is { machine: MachineState; slice: MachineResourceAllocation } =>
                  x.machine !== undefined,
              )
          : Object.values(state.machines).map((machine) => ({ machine, slice: resources }));
      return candidates.some(
        ({ machine, slice }) =>
          machine.status === "offline" &&
          machine.wallPassed &&
          !machine.degraded &&
          deviceMatches(machine, device) &&
          machineMatchesResources(machine, device, slice),
      );
    };

    const resolveRunManifestForBootCheck = (run: RunState): CampaignManifest | undefined => {
      if (!run.campaignYaml) return undefined;
      try {
        return parseCampaignYaml(run.campaignYaml).manifest;
      } catch {
        return undefined;
      }
    };

    const runNeedsBootReconnect = (state: ControlState, run: RunState): boolean => {
      if (run.status !== "running" || run.mode === "research" || clock.now() >= bootGraceUntil) {
        return false;
      }
      const manifest = resolveRunManifestForBootCheck(run);
      const device = manifest?.device;
      const effectiveResources = run.config.resources ?? manifest?.resources;
      const allocs = getMachineAllocations(effectiveResources);
      if (allocs.length > 0) {
        const pinned = allocs
          .map((a) => ({ machine: state.machines[a.machineId], slice: a }))
          .filter(
            (x): x is { machine: MachineState; slice: MachineResourceAllocation } =>
              x.machine !== undefined &&
              (!device || deviceMatches(x.machine, device)) &&
              (!device || machineMatchesResources(x.machine, device, x.slice)),
          )
          .map((x) => x.machine);
        const awaiting = pinned.filter((m) => isMachineAwaitingBootReconnect(m));
        if (awaiting.length === 0) return false;
        const hasLiveEligible = pinned.some(
          (m) => isMachineEligible(m) && !isMachineAwaitingBootReconnect(m),
        );
        if (!hasLiveEligible) return true;
        const pools = run.config.resources?.pools ?? manifest?.resources?.pools ?? [];
        const judgePoolMachineIds = new Set(
          pools
            .filter((p) => p.role === "judge" && typeof p.machineId === "string" && p.machineId)
            .map((p) => p.machineId as string),
        );
        if (judgePoolMachineIds.size > 0) {
          const judgeMachines = pinned.filter((m) => judgePoolMachineIds.has(m.machineId));
          const hasLiveJudge = judgeMachines.some(
            (m) => isMachineEligible(m) && !isMachineAwaitingBootReconnect(m),
          );
          const hasAwaitingJudge = judgeMachines.some((m) => isMachineAwaitingBootReconnect(m));
          if (!hasLiveJudge && hasAwaitingJudge) return true;
        }
        return false;
      }
      const candidates = Object.values(state.machines).filter(
        (m) =>
          (!device || deviceMatches(m, device)) &&
          (!device || machineMatchesResources(m, device, effectiveResources)),
      );
      const hasAwaiting = candidates.some((m) => isMachineAwaitingBootReconnect(m));
      if (!hasAwaiting) return false;
      const hasLiveEligible = candidates.some(
        (m) => isMachineEligible(m) && !isMachineAwaitingBootReconnect(m),
      );
      return !hasLiveEligible;
    };

    const resumeWaitingBootReconnectRuns = (state: ControlState) => {
      if (runsAwaitingBootReconnect.size === 0 || closed) return;
      for (const rid of [...runsAwaitingBootReconnect]) {
        const r = state.runs[rid];
        if (r?.status !== "running") {
          runsAwaitingBootReconnect.delete(rid);
          continue;
        }
        if (!runNeedsBootReconnect(state, r)) {
          runsAwaitingBootReconnect.delete(rid);
          startRunLoop(rid);
        }
      }
    };

    const clearInfraRecoverTimer = (runId: string) => {
      const existing = infraRecoverTimers.get(runId);
      if (existing) {
        infraRecoverTimers.delete(runId);
        existing.abort();
      }
    };

    const scheduleAutoRecoverNoMachineRuns = (state: ControlState) => {
      if (closed || !recordRef || opts.autoResumeRuns === false) {
        return;
      }
      const rec = recordRef;
      const candidates = new Map<string, { needId: string; device: string }>();
      for (const [rid, info] of [...runsAutoPausedOfflineMachine.entries()]) {
        const run = state.runs[rid];
        const need = state.needs[info.needId];
        if (run?.status !== "paused" || need?.status !== "open") {
          runsAutoPausedOfflineMachine.delete(rid);
          continue;
        }
        candidates.set(rid, info);
      }
      // Restart-safe scan: recover persisted `_machine_` pauses even after Control restarts
      // (only when the sole open Need is a Control machine Need; never touches operator pauses).
      for (const run of Object.values(state.runs)) {
        if (run.status !== "paused" || candidates.has(run.runId)) continue;
        const openNeeds = Object.values(state.needs).filter(
          (n) => n.runId === run.runId && n.status === "open",
        );
        if (openNeeds.length !== 1) continue;
        const onlyNeed = openNeeds[0];
        if (onlyNeed?.kind !== "custom" || !onlyNeed.needId.includes("_machine_")) {
          continue;
        }
        const device = resolveRunManifestForBootCheck(run)?.device ?? "cpu";
        candidates.set(run.runId, { needId: onlyNeed.needId, device });
      }
      for (const [rid, info] of candidates.entries()) {
        if (noMachineRecoverInFlight.has(rid)) continue;
        const run = state.runs[rid];
        const need = state.needs[info.needId];
        if (run?.status !== "paused" || need?.status !== "open") continue;
        const otherOpenNeeds = Object.values(state.needs).some(
          (n) => n.runId === rid && n.status === "open" && n.needId !== info.needId,
        );
        if (otherOpenNeeds) continue;
        const eligible = selectMachineForDevice(state, info.device, run.config.resources, rid);
        if (!eligible) continue;
        runsAutoPausedOfflineMachine.delete(rid);
        noMachineRecoverInFlight.add(rid);
        void rootScope.spawn(
          `auto-recover-no-machine:${rid}`,
          async () => {
            try {
              if (closed) return;
              const liveState = rec.getState();
              const liveRun = liveState.runs[rid];
              const liveNeed = liveState.needs[info.needId];
              if (liveRun?.status !== "paused" || liveNeed?.status !== "open") {
                return;
              }
              await rec.dispatch({
                type: "need.resolved",
                runId: rid,
                needId: info.needId,
                resolution: "approve",
                note: "Runner reconnected; auto-resuming run.",
                actor: CONTROL_ACTOR,
              });
            } finally {
              noMachineRecoverInFlight.delete(rid);
            }
          },
          {
            onError: (err) => {
              if (!closed) {
                log(`auto-recover no_machine failed for run ${rid}: ${errMsg(err)}`);
              }
            },
          },
        );
      }
    };

    const scheduleAutoRecoverInfraPausedRuns = (
      state: ControlState,
      recoveryOpts?: { immediateResumeIfHealthy?: boolean },
    ) => {
      if (closed || !recordRef || opts.autoResumeRuns === false) return;
      const rec = recordRef;
      const baseMs = Math.max(50, opts.infraAutoRecoverBaseMs ?? 30_000);
      for (const run of Object.values(state.runs)) {
        const rid = run.runId;
        const openNeeds = Object.values(state.needs).filter(
          (n) => n.runId === rid && n.status === "open",
        );
        if (
          run.status !== "paused" ||
          openNeeds.length !== 1 ||
          openNeeds[0]?.kind !== "infra_paused"
        ) {
          clearInfraRecoverTimer(rid);
          if (run.status !== "paused") infraRecoverAttempts.delete(rid);
          continue;
        }
        const infraNeed = openNeeds[0];
        const device = resolveRunManifestForBootCheck(run)?.device ?? "cpu";
        const healthyMachine = selectMachineForDevice(state, device, run.config.resources, rid);
        if (healthyMachine && recoveryOpts?.immediateResumeIfHealthy) {
          clearInfraRecoverTimer(rid);
          if (infraRecoverInFlight.has(rid)) continue;
          infraRecoverInFlight.add(rid);
          void rootScope.spawn(
            `auto-recover-infra:${rid}`,
            async () => {
              try {
                if (closed) return;
                const liveState = rec.getState();
                const liveRun = liveState.runs[rid];
                const liveNeed = liveState.needs[infraNeed.needId];
                if (liveRun?.status !== "paused" || liveNeed?.status !== "open") return;
                const otherOpen = Object.values(liveState.needs).some(
                  (n) => n.runId === rid && n.status === "open" && n.needId !== infraNeed.needId,
                );
                if (otherOpen) return;
                infraRecoverAttempts.delete(rid);
                await rec.dispatch({
                  type: "need.resolved",
                  runId: rid,
                  needId: infraNeed.needId,
                  resolution: "resume",
                  note: "Runner passed wall verification; auto-resuming after infra recovery.",
                  actor: CONTROL_ACTOR,
                });
              } finally {
                infraRecoverInFlight.delete(rid);
              }
            },
            {
              onError: (err) => {
                if (!closed) {
                  log(`auto-recover infra_paused failed for run ${rid}: ${errMsg(err)}`);
                }
              },
            },
          );
          continue;
        }
        if (infraRecoverTimers.has(rid)) continue;
        const pinnedAllocs = getMachineAllocations(run.config.resources);
        const candidates =
          pinnedAllocs.length > 0
            ? pinnedAllocs
                .map((a) => state.machines[a.machineId])
                .filter((m): m is MachineState => m !== undefined)
            : Object.values(state.machines);
        const onlineDegraded = candidates.filter((m) => m.degraded && m.status === "online");
        if (!healthyMachine && onlineDegraded.length === 0) continue;
        const attempt = infraRecoverAttempts.get(rid) ?? 0;
        const delayMs = Math.min(300_000, baseMs * 2 ** Math.min(attempt, 4));
        const ac = new AbortController();
        infraRecoverTimers.set(rid, ac);
        void rootScope.spawn(
          `auto-reverify-infra:${rid}`,
          async (scopeSig) => {
            const combinedSig = AbortSignal.any([scopeSig, ac.signal]);
            const waited = await clock.sleep(delayMs, combinedSig);
            if (infraRecoverTimers.get(rid) === ac) infraRecoverTimers.delete(rid);
            if (!waited || closed || ac.signal.aborted || scopeSig.aborted) return;
            const liveState = rec.getState();
            const liveRun = liveState.runs[rid];
            const liveOpen = Object.values(liveState.needs).filter(
              (n) => n.runId === rid && n.status === "open",
            );
            if (
              liveRun?.status !== "paused" ||
              liveOpen.length !== 1 ||
              liveOpen[0]?.needId !== infraNeed.needId
            ) {
              return;
            }
            const liveDevice = resolveRunManifestForBootCheck(liveRun)?.device ?? "cpu";
            if (selectMachineForDevice(liveState, liveDevice, liveRun.config.resources, rid)) {
              scheduleAutoRecoverInfraPausedRuns(liveState, { immediateResumeIfHealthy: true });
              return;
            }
            infraRecoverAttempts.set(rid, attempt + 1);
            const liveAllocs = getMachineAllocations(liveRun.config.resources);
            const liveCands =
              liveAllocs.length > 0
                ? liveAllocs
                    .map((a) => liveState.machines[a.machineId])
                    .filter((m): m is MachineState => m !== undefined)
                : Object.values(liveState.machines);
            const toReverify = liveCands.filter((m) => m.degraded && m.status === "online");
            let queuedAny = false;
            for (const dm of toReverify) {
              try {
                await reverifyMachineWall(dm.machineId);
                queuedAny = true;
              } catch (err) {
                log(
                  `auto-reverify infra_paused failed for machine ${dm.machineId}: ${errMsg(err)}`,
                );
              }
            }
            if (!queuedAny && !closed) {
              scheduleAutoRecoverInfraPausedRuns(rec.getState());
            }
          },
          {
            onError: (err) => {
              if (infraRecoverTimers.get(rid) === ac) infraRecoverTimers.delete(rid);
              if (!closed) log(`auto-reverify infra_paused error (${rid}): ${errMsg(err)}`);
            },
          },
        );
      }
    };

    const waitForMachineDuringBootGrace = async (
      device: string,
      resources: ResourceAllocation | undefined,
      runId: string,
      preferredMid: string | undefined,
      sig: AbortSignal,
      extraGraceMs = 0,
    ): Promise<MachineState | undefined> => {
      const rec = recordRef;
      if (!rec) return undefined;
      let found = selectMachineForDevice(rec.getState(), device, resources, runId, preferredMid);
      if (found) return found;
      const deadline = Math.max(bootGraceUntil, extraGraceMs > 0 ? clock.now() + extraGraceMs : 0);
      while (
        !closed &&
        !sig.aborted &&
        clock.now() < deadline &&
        hasOfflineReconnectableCandidate(rec.getState(), device, resources)
      ) {
        const remaining = deadline - clock.now();
        if (remaining <= 0) break;
        const wakeAc = new AbortController();
        const onAbort = () => wakeAc.abort();
        const onHb = () => wakeAc.abort();
        sig.addEventListener("abort", onAbort, { once: true });
        hbWaiters.add(onHb);
        try {
          await clock.sleep(remaining, wakeAc.signal);
        } finally {
          hbWaiters.delete(onHb);
          sig.removeEventListener("abort", onAbort);
        }
        if (closed || sig.aborted) return undefined;
        found = selectMachineForDevice(rec.getState(), device, resources, runId, preferredMid);
        if (found) return found;
      }
      return selectMachineForDevice(rec.getState(), device, resources, runId, preferredMid);
    };

    const blockRunNoMachine = async (
      runId: string,
      device: string,
      resources: ResourceAllocation | undefined,
      summary: string,
    ) => {
      const rec = recordRef;
      if (!rec || closed) return;
      const stBefore = rec.getState();
      const canAutoRecover =
        opts.autoResumeRuns !== false &&
        stBefore.runs[runId]?.status === "running" &&
        hasOfflineReconnectableCandidate(stBefore, device, resources);
      const { needId, pausedByControl } = await blockRun(runId, summary, "machine", "no_machine");
      if (
        canAutoRecover &&
        pausedByControl &&
        needId &&
        !closed &&
        rec.getState().runs[runId]?.status === "paused"
      ) {
        runsAutoPausedOfflineMachine.set(runId, { needId, device });
        scheduleAutoRecoverNoMachineRuns(rec.getState());
      }
    };

    const dispatchToRunner = (
      machineId: string,
      payload: JobDispatchPayload,
      explicitOpts?: DispatchJobOptions,
    ) => {
      const lane =
        explicitOpts?.lane ??
        (recordRef?.getState().machines[machineId]?.runtimeCapabilities?.ctrlLane &&
        isControlLaneJob(payload)
          ? "ctrl"
          : "job");
      return rawBus.dispatchJob(machineId, payload, lane === "ctrl" ? { lane: "ctrl" } : undefined);
    };

    const resumeWaitingReverifyRuns = (state: ControlState) => {
      if (runsAwaitingReverify.size === 0 || closed) return;
      for (const rid of [...runsAwaitingReverify]) {
        const r = state.runs[rid];
        if (r?.status !== "running") {
          runsAwaitingReverify.delete(rid);
          continue;
        }
        const pinnedAllocs = getMachineAllocations(r.config.resources);
        const candidates =
          pinnedAllocs.length > 0
            ? pinnedAllocs
                .map((a) => state.machines[a.machineId])
                .filter((m): m is MachineState => m !== undefined)
            : Object.values(state.machines);
        const hasEligible = candidates.some((m) => isMachineEligible(m));
        const hasPendingProbe = candidates.some(
          (m) =>
            m.degraded &&
            m.status !== "retired" &&
            [...selfTestJobs.values()].some((p) => p.machineId === m.machineId),
        );
        if (hasEligible || !hasPendingProbe) {
          runsAwaitingReverify.delete(rid);
          startRunLoop(rid);
        }
      }
    };

    const probeMachineWall = async (machineId: string): Promise<void> => {
      if (closed || probedMachines.has(machineId)) return;
      probedMachines.add(machineId);
      const curM = recordRef?.getState().machines[machineId];
      if (curM?.runnerVersion) {
        probedTopologyKeys.set(machineId, `${machineId}:${curM.runnerVersion}`);
      }
      const jobId = `self_test:${machineId}:${randomBytes(4).toString("hex")}`;
      const nonce = randomBytes(16).toString("hex");
      const timer = setTimeout(() => {
        selfTestJobs.delete(jobId);
        probedMachines.delete(machineId);
        if (recordRef) resumeWaitingReverifyRuns(recordRef.getState());
      }, 20_000);
      timer.unref();
      selfTestJobs.set(jobId, { machineId, nonce, timer });
      try {
        await dispatchToRunner(machineId, {
          jobId,
          runId: "system",
          kind: "self_test",
          deviceIds: [],
          deadlineAt: clock.now() + 15_000,
          selfTestNonce: nonce,
          env: { THERMITE_SELF_TEST_NONCE: nonce },
        });
      } catch (err) {
        clearTimeout(timer);
        selfTestJobs.delete(jobId);
        probedMachines.delete(machineId);
        throw err;
      }
    };

    const reverifyMachineWall = async (
      machineId: string,
    ): Promise<{ queued: true; machineId: string }> => {
      if (closed) {
        throw new ThermiteError("CONFLICT", "Control runtime is shutting down.");
      }
      const live = recordRef?.getState().machines[machineId];
      let status: string | undefined = live?.status;
      if (!status) {
        const [row] = await sql<{ status: string }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        if (!row) {
          throw new ThermiteError("NOT_FOUND", `Machine "${machineId}" not found.`);
        }
        status = String(row.status);
      }
      if (status === "retired") {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineId}" is retired and cannot be reverified.`,
        );
      }
      for (const [jid, entry] of [...selfTestJobs.entries()]) {
        if (entry.machineId === machineId) {
          clearTimeout(entry.timer);
          selfTestJobs.delete(jid);
        }
      }
      probedMachines.delete(machineId);
      probedTopologyKeys.delete(machineId);
      await probeMachineWall(machineId);
      return { queued: true, machineId };
    };

    const pruneMachineRuntimeCache = async (
      machineId: string,
      pruneOpts?: Readonly<{
        maxCacheGb?: number;
        all?: boolean;
        scope?: "images" | "artifacts" | "build_cache" | "all";
        runId?: string;
      }>,
    ): Promise<{ queued: true; machineId: string; jobId: string }> => {
      if (closed) {
        throw new ThermiteError("CONFLICT", "Control runtime is shutting down.");
      }
      const live = recordRef?.getState().machines[machineId];
      let status: string | undefined = live?.status;
      if (!status) {
        const [row] = await sql<{ status: string }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        if (!row) {
          throw new ThermiteError("NOT_FOUND", `Machine "${machineId}" not found.`);
        }
        status = String(row.status);
      }
      if (status === "retired" || status === "offline") {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineId}" is ${status} and cannot prune runtime cache.`,
        );
      }
      const jobId = `prune_cache:${machineId}:${randomBytes(4).toString("hex")}`;
      const env: Record<string, string> = {
        ...(pruneOpts?.all ? { THERMITE_PRUNE_ALL: "1" } : {}),
        ...(pruneOpts?.maxCacheGb !== undefined
          ? { THERMITE_PRUNE_MAX_CACHE_GB: String(pruneOpts.maxCacheGb) }
          : {}),
        ...(pruneOpts?.scope ? { THERMITE_PRUNE_SCOPE: pruneOpts.scope } : {}),
        ...(pruneOpts?.runId ? { THERMITE_PRUNE_RUN_ID: pruneOpts.runId } : {}),
      };
      await dispatchToRunner(machineId, {
        jobId,
        runId: "system",
        kind: "prune_cache",
        deviceIds: [],
        deadlineAt: clock.now() + 60_000,
        ...(pruneOpts?.maxCacheGb !== undefined ? { maxCacheGb: pruneOpts.maxCacheGb } : {}),
        ...(pruneOpts?.all ? { pruneAll: true } : {}),
        ...(pruneOpts?.scope ? { pruneScope: pruneOpts.scope } : {}),
        ...(pruneOpts?.runId ? { pruneRunId: pruneOpts.runId } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      });
      return { queued: true, machineId, jobId };
    };

    const dispatchMachineArtifactOp = async (
      providerId: string,
      req: MachineArtifactOpRequest,
    ): Promise<MachineArtifactOpResult> => {
      if (closed) {
        throw new ThermiteError("CONFLICT", "Control runtime is shutting down.");
      }
      if (req.op === "set_artifact_plugins") {
        throw new ThermiteError(
          "FORBIDDEN",
          'Use "machines.set_artifact_plugins" through Door (compute:manage) to change runner artifact plugins.',
        );
      }
      const machineId = req.machineId;
      const live = recordRef?.getState().machines[machineId];
      let status: string | undefined = live?.status;
      if (!status) {
        const [row] = await sql<{ status: string }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        if (!row) {
          throw new ThermiteError("NOT_FOUND", `Machine "${machineId}" not found.`);
        }
        status = String(row.status);
      }
      if (status === "retired" || status === "offline") {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineId}" is ${status} and cannot run artifact_op "${req.op}".`,
        );
      }
      const effectiveProvider = req.providerId ?? providerId;
      const explicitJobId = req.jobId?.trim();
      const jobId = explicitJobId
        ? explicitJobId
        : req.idempotencyKey
          ? `artifact_op:${effectiveProvider}:${req.op}:${req.idempotencyKey}`
          : `artifact_op:${effectiveProvider}:${req.op}:${randomBytes(4).toString("hex")}`;
      const timeoutMs =
        req.timeoutMs ??
        (req.op === "prewarm" ? DEFAULT_PREWARM_TIMEOUT_MS : DEFAULT_ARTIFACT_OP_TIMEOUT_MS);
      const payload: JobDispatchPayload = {
        jobId,
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: clock.now() + timeoutMs,
        artifactOp: {
          providerId: effectiveProvider,
          op: req.op,
          params: req.params ?? {},
          ...(req.prepToken ? { prepToken: req.prepToken } : {}),
        },
      };
      if (req.op === "set_storage_target") {
        const ac = new AbortController();
        const waiter = waitForJobResult(jobId, machineId, timeoutMs, ac.signal);
        void waiter.catch(() => {});
        try {
          await dispatchToRunner(machineId, payload);
        } catch (err) {
          const p = pendingJobs.get(jobId);
          if (p) {
            p.cleanup();
            pendingJobs.delete(jobId);
          }
          throw err;
        }
        const res = await waiter;
        return {
          jobId,
          machineId,
          queued: false,
          outcome: res.outcome,
          ...(res.error ? { detail: sanitizeJobError(res.error) } : {}),
          ...(res.artifactOpData ? { data: res.artifactOpData } : {}),
        };
      }
      await dispatchToRunner(machineId, payload);
      return { jobId, machineId, queued: true };
    };

    const runCoreArtifactPolicyOp = async (
      machineId: string,
      op: "set_storage_target" | "set_artifact_plugins",
      params: Readonly<Record<string, unknown>>,
      noun: string,
      locked: (live: MachineState | undefined) => boolean,
    ) => {
      if (closed) throw new ThermiteError("CONFLICT", "Control runtime is shutting down.");
      const live = recordRef?.getState().machines[machineId];
      let status: string | undefined = live?.status;
      if (!status) {
        const [row] = await sql<{ status: string }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        if (!row) throw new ThermiteError("NOT_FOUND", `Machine "${machineId}" not found.`);
        status = String(row.status);
      }
      if (status === "retired" || status === "offline") {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineId}" is ${status} and cannot change ${noun}.`,
        );
      }
      if (locked(live)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Machine "${machineId}" ${noun} is locked by runner policy.`,
        );
      }
      if (live && (live.activeJobs.length > 0 || (live.reportedActiveJobs?.length ?? 0) > 0)) {
        throw new ThermiteError(
          "CONFLICT",
          `Machine "${machineId}" has active jobs; wait for them to finish before changing ${noun}.`,
        );
      }
      const jobId = `artifact_op:core:${op}:${machineId}:${randomBytes(4).toString("hex")}`;
      const ac = new AbortController();
      const waiter = waitForJobResult(jobId, machineId, 30_000, ac.signal);
      void waiter.catch(() => {});
      try {
        await dispatchToRunner(machineId, {
          jobId,
          runId: "system",
          kind: "artifact_op",
          deviceIds: [],
          deadlineAt: clock.now() + 30_000,
          artifactOp: { providerId: "core", op, params },
        });
      } catch (err) {
        const p = pendingJobs.get(jobId);
        if (p) {
          p.cleanup();
          pendingJobs.delete(jobId);
        }
        throw err;
      }
      const res = await waiter;
      return { live, res };
    };

    const syncMachineHeartbeatFromOp = async (
      machineId: string,
      res: JobResultMessage,
      fallbackCaps: (cur: MachineState) => NonNullable<MachineState["runtimeCapabilities"]>,
    ) => {
      const curMachine = recordRef?.getState().machines[machineId];
      if (!recordRef || !curMachine) return;
      await recordRef
        .dispatch({
          type: "machine.heartbeat",
          machineId,
          ...(curMachine.bootId !== undefined ? { bootId: curMachine.bootId } : {}),
          ...(curMachine.runnerVersion !== undefined
            ? { runnerVersion: curMachine.runnerVersion }
            : {}),
          devices: curMachine.telemetry,
          activeJobs: [
            ...new Set([...curMachine.activeJobs, ...(curMachine.reportedActiveJobs ?? [])]),
          ],
          runtimeCapabilities: res.runtimeCapabilities ?? fallbackCaps(curMachine),
          ...(res.artifacts !== undefined
            ? { artifacts: res.artifacts }
            : curMachine.artifacts !== undefined
              ? { artifacts: curMachine.artifacts }
              : {}),
        })
        .catch(() => {});
    };

    const setMachineArtifactStorage = async (
      machineId: string,
      artifactStorage: ArtifactStorageTarget,
    ): Promise<{
      machineId: string;
      artifactStorage: ArtifactStorageTarget;
      previousStorage?: ArtifactStorageTarget;
      updatedAt: string;
    }> => {
      const { live, res } = await runCoreArtifactPolicyOp(
        machineId,
        "set_storage_target",
        { artifactStorage },
        "artifact storage",
        (m) => m?.runtimeCapabilities?.artifactStorageLocked === true,
      );
      if (res.outcome !== "ok") {
        const errText = sanitizeJobError(res.error);
        if (
          res.errorCode === "FORBIDDEN" ||
          (errText && /locked|lockArtifactStorage|forbidden/i.test(errText))
        ) {
          throw new ThermiteError(
            "FORBIDDEN",
            errText ||
              `Artifact storage target on machine "${machineId}" is locked by runner policy.`,
          );
        }
        if (
          res.errorCode === "CONFLICT" ||
          (errText && /active job|active ref|in use|busy|conflict/i.test(errText))
        ) {
          throw new ThermiteError(
            "CONFLICT",
            errText || `Machine "${machineId}" has active jobs; cannot switch artifact storage.`,
          );
        }
        throw new ThermiteError(
          "INTERNAL",
          errText ||
            `Runner "${machineId}" failed to update artifact storage target (${res.outcome}).`,
        );
      }
      const prevFromRunner = res.artifactOpData?.previousStorage;
      const resolvedPrev =
        prevFromRunner === "container_volume" || prevFromRunner === "runner_host"
          ? prevFromRunner
          : live?.runtimeCapabilities?.artifactStorage;
      await syncMachineHeartbeatFromOp(machineId, res, (cur) => ({
        ...(cur.runtimeCapabilities ?? {}),
        artifactStorage,
      }));
      return {
        machineId,
        artifactStorage,
        ...(resolvedPrev ? { previousStorage: resolvedPrev } : {}),
        updatedAt: new Date(clock.now()).toISOString(),
      };
    };

    const setMachineArtifactPlugins = async (
      machineId: string,
      artifactPlugins: readonly string[],
    ): Promise<{
      machineId: string;
      artifactPlugins: string[];
      previousArtifactPlugins?: string[];
      availableArtifactProviders?: string[];
      updatedAt: string;
    }> => {
      const requested = [...new Set(artifactPlugins)];
      const { live, res } = await runCoreArtifactPolicyOp(
        machineId,
        "set_artifact_plugins",
        { artifactPlugins: requested },
        "artifact plugins",
        (m) => m?.runtimeCapabilities?.artifactPluginsLocked === true,
      );
      if (res.outcome !== "ok") {
        const errText = sanitizeJobError(res.error);
        if (errText && /unsupported artifact_op|unknown artifact_op/i.test(errText)) {
          throw new ThermiteError(
            "CONFLICT",
            `Runner "${machineId}" is running an older version that does not support live artifact plugin updates. Upgrade the runner with "join.sh --upgrade" and retry.`,
          );
        }
        if (
          res.errorCode === "FORBIDDEN" ||
          (errText && /locked|lockArtifactPlugins|forbidden/i.test(errText))
        ) {
          throw new ThermiteError(
            "FORBIDDEN",
            errText ||
              `Artifact provider plugins on machine "${machineId}" are locked by runner policy.`,
          );
        }
        if (
          res.errorCode === "NOT_FOUND" ||
          (errText && /not installed|not found/i.test(errText))
        ) {
          throw new ThermiteError(
            "NOT_FOUND",
            errText ||
              `One or more requested artifact plugins are not installed on machine "${machineId}".`,
          );
        }
        if (
          res.errorCode === "CONFLICT" ||
          (errText && /active job|active ref|in use|busy|conflict/i.test(errText))
        ) {
          throw new ThermiteError(
            "CONFLICT",
            errText || `Machine "${machineId}" has active jobs; cannot update artifact plugins.`,
          );
        }
        if (res.errorCode === "INVALID_INPUT") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            errText || `Invalid artifactPlugins list for machine "${machineId}".`,
          );
        }
        throw new ThermiteError(
          "INTERNAL",
          errText || `Runner "${machineId}" failed to update artifact plugins (${res.outcome}).`,
        );
      }
      const toStrList = (v: unknown): string[] | undefined =>
        Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v] : undefined;
      const resolvedPlugins =
        toStrList(res.artifactOpData?.artifactPlugins) ??
        (res.runtimeCapabilities?.artifactProviders
          ? [...res.runtimeCapabilities.artifactProviders]
          : requested);
      const resolvedPrev =
        toStrList(res.artifactOpData?.previousArtifactPlugins) ??
        (live?.runtimeCapabilities?.artifactProviders
          ? [...live.runtimeCapabilities.artifactProviders]
          : undefined);
      const resolvedAvail =
        toStrList(res.artifactOpData?.availableArtifactProviders) ??
        (res.runtimeCapabilities?.availableArtifactProviders
          ? [...res.runtimeCapabilities.availableArtifactProviders]
          : live?.runtimeCapabilities?.availableArtifactProviders
            ? [...live.runtimeCapabilities.availableArtifactProviders]
            : undefined);
      await syncMachineHeartbeatFromOp(machineId, res, (cur) => ({
        ...(cur.runtimeCapabilities ?? {}),
        artifactProviders: resolvedPlugins,
        ...(resolvedAvail !== undefined ? { availableArtifactProviders: resolvedAvail } : {}),
      }));
      return {
        machineId,
        artifactPlugins: resolvedPlugins,
        ...(resolvedPrev !== undefined ? { previousArtifactPlugins: resolvedPrev } : {}),
        ...(resolvedAvail !== undefined ? { availableArtifactProviders: resolvedAvail } : {}),
        updatedAt: new Date(clock.now()).toISOString(),
      };
    };

    const handleJobResult = async (msg: JobResultMessage) => {
      const pending = pendingJobs.get(msg.jobId);
      if (pending) {
        pending.cleanup();
        pendingJobs.delete(msg.jobId);
        pending.resolve(msg);
      }
      // W5 (REQ-172): Check for durable re-attached pre-restart Judge / Clean-Room / Baseline job.
      if (!pending && !selfTestJobs.has(msg.jobId) && recordRef && !closed) {
        const reattachEntry = reattachingJobs.get(msg.jobId);
        const earlyStateJob =
          !reattachEntry && !bootReady && !coordinatorOwnedJobs.has(msg.jobId)
            ? recordRef.getState().jobs[msg.jobId]
            : undefined;
        const durableJob =
          reattachEntry?.job ??
          (earlyStateJob &&
          earlyStateJob.status === "running" &&
          earlyStateJob.evalContinuation !== undefined &&
          !earlyStateJob.jobId.startsWith("preview:") &&
          earlyStateJob.kind !== "worker_preview" &&
          earlyStateJob.executionRole !== "worker_preview"
            ? earlyStateJob
            : undefined);
        if (durableJob) {
          if (reattachEntry?.timer) clearTimeout(reattachEntry.timer);
          reattachingJobs.delete(msg.jobId);
          bootReattachJobsByMachine.get(durableJob.machineId)?.delete(msg.jobId);
          if (bootReady && resumeReattachedJobFn) {
            void resumeReattachedJobFn(durableJob, msg).catch((err) => {
              if (!closed) {
                log(`re-attached job ${msg.jobId} continuation failed: ${errMsg(err)}`);
              }
            });
          } else {
            pendingReattachResults.push({ job: durableJob, msg });
          }
          return;
        }
      }
      const probe = selfTestJobs.get(msg.jobId);
      if (probe && probe.machineId === msg.machineId && recordRef && !closed) {
        clearTimeout(probe.timer);
        selfTestJobs.delete(msg.jobId);
        const digest = typeof msg.artifactsDigest === "string" ? msg.artifactsDigest.trim() : "";
        const validDigest =
          HEX64_RE.test(digest) && digest !== EMPTY_SHA256 && digest !== EMPTY_EXEC_SHA256;
        const echoedNonce = typeof msg.selfTestNonce === "string" ? msg.selfTestNonce.trim() : "";
        const validNonce = echoedNonce.length > 0 && echoedNonce === probe.nonce;
        const passed = msg.outcome === "ok" && validDigest && validNonce;
        if (!passed) probedMachines.delete(msg.machineId);
        const proofDigest = validDigest ? digest : `invalid:${msg.jobId}`;
        const errText = sanitizeJobError(msg.error);
        const detail = passed
          ? "runner active wall selfTest verified"
          : !validNonce
            ? `self_test nonce mismatch or missing${errText ? `: ${errText}` : ""}`
            : validDigest
              ? `self_test outcome=${msg.outcome}${errText ? `: ${errText}` : ""}`
              : `self_test missing valid 64-hex wall proof digest${errText ? `: ${errText}` : ""}`;
        if (msg.devices && msg.devices.length > 0) {
          await sql`
            UPDATE thermite_machines
            SET wall_passed = ${passed},
                devices = ${JSON.stringify(msg.devices)}::jsonb,
                status = CASE WHEN ${passed} AND status NOT IN ('draining', 'retired') THEN 'online' ELSE status END,
                updated_at = NOW()
            WHERE machine_id = ${msg.machineId}
          `.catch(() => {});
        } else {
          await sql`
            UPDATE thermite_machines
            SET wall_passed = ${passed},
                status = CASE WHEN ${passed} AND status NOT IN ('draining', 'retired') THEN 'online' ELSE status END,
                updated_at = NOW()
            WHERE machine_id = ${msg.machineId}
          `.catch(() => {});
        }
        const cleanRunnerVersion =
          typeof msg.runnerVersion === "string" ? msg.runnerVersion.trim() : "";
        if (passed) {
          const curM = recordRef.getState().machines[msg.machineId];
          const effVer = cleanRunnerVersion || curM?.runnerVersion || "";
          if (effVer) {
            probedTopologyKeys.set(msg.machineId, `${msg.machineId}:${effVer}`);
          }
        }
        await recordRef
          .dispatch({
            type: "machine.wall_checked",
            machineId: msg.machineId,
            passed,
            proofDigest,
            detail,
            ...(cleanRunnerVersion && cleanRunnerVersion.length <= 64
              ? { runnerVersion: cleanRunnerVersion }
              : {}),
            ...(msg.devices !== undefined && msg.devices.length > 0
              ? { devices: msg.devices }
              : {}),
            ...(msg.deviceProbes !== undefined ? { deviceProbes: msg.deviceProbes } : {}),
            ...(msg.runtimeCapabilities !== undefined
              ? { runtimeCapabilities: msg.runtimeCapabilities }
              : {}),
            ...(msg.artifacts !== undefined ? { artifacts: msg.artifacts } : {}),
            ...(msg.wallBoundary !== undefined ? { wallBoundary: msg.wallBoundary } : {}),
          })
          .catch((err) => {
            if (!closed) {
              log(`machine.wall_checked dispatch failed for ${msg.machineId}: ${errMsg(err)}`);
            }
          });
        return;
      }
      if (
        recordRef &&
        !closed &&
        (msg.runtimeCapabilities !== undefined || msg.artifacts !== undefined)
      ) {
        const m = recordRef.getState().machines[msg.machineId];
        if (m) {
          await recordRef
            .dispatch({
              type: "machine.heartbeat",
              machineId: msg.machineId,
              ...(m.bootId !== undefined ? { bootId: m.bootId } : {}),
              ...(m.runnerVersion !== undefined ? { runnerVersion: m.runnerVersion } : {}),
              devices: m.telemetry,
              activeJobs: [...new Set([...m.activeJobs, ...(m.reportedActiveJobs ?? [])])],
              ...(msg.runtimeCapabilities !== undefined
                ? { runtimeCapabilities: msg.runtimeCapabilities }
                : m.runtimeCapabilities !== undefined
                  ? { runtimeCapabilities: m.runtimeCapabilities }
                  : {}),
              ...(msg.artifacts !== undefined
                ? { artifacts: msg.artifacts }
                : m.artifacts !== undefined
                  ? { artifacts: m.artifacts }
                  : {}),
            })
            .catch(() => {});
        }
      }
    };

    const serverBus: ControlBus = {
      provisionStreams: () => rawBus.provisionStreams(),
      ensureRunnerConsumer: (id) => rawBus.ensureRunnerConsumer(id),
      ...(rawBus.deleteRunnerConsumer
        ? {
            deleteRunnerConsumer: (id: string) =>
              rawBus.deleteRunnerConsumer ? rawBus.deleteRunnerConsumer(id) : Promise.resolve(),
          }
        : {}),
      publishEvent: (s, p, o) => rawBus.publishEvent(s, p, o),
      dispatchJob: (mId, job, dOpts) => dispatchToRunner(mId, job, dOpts),
      cancelJob: (mId, jId, r) => rawBus.cancelJob(mId, jId, r),
      publishLive: (s, p) => emitRawLive(s, p),
      subscribeJobResults: (handler) =>
        rawBus.subscribeJobResults(async (msg) => {
          const willAutoReprepare =
            msg.outcome === "crash_infra" &&
            msg.errorCode === "RUNTIME_PREPARE_REQUIRED" &&
            prepareRetryEligibleJobs.delete(msg.jobId);
          if (!willAutoReprepare) {
            const canonicalId = prepareRetryAliases.get(msg.jobId);
            if (canonicalId) prepareRetryAliases.delete(msg.jobId);
            await handler(canonicalId ? { ...msg, jobId: canonicalId } : msg);
          }
          await handleJobResult(msg);
        }),
      subscribeHeartbeats: (handler) =>
        rawBus.subscribeHeartbeats(async (hb: MachineHeartbeatMessage) => {
          inBusHeartbeat += 1;
          try {
            const prevMachine = recordRef?.getState().machines[hb.machineId];
            const prevRunnerVersion = prevMachine?.runnerVersion;
            const prevBootId = prevMachine?.bootId;
            await handler(hb);
            for (const wake of [...hbWaiters]) wake();
            if (recordRef && !closed) {
              // W5 (REQ-172): Reconcile durable re-attachable pre-restart jobs WITHOUT sending control_restarted!
              const reattachSet = bootReattachJobsByMachine.get(hb.machineId);
              if (reattachSet) {
                bootReattachJobsByMachine.delete(hb.machineId);
                const reported = new Set(hb.activeJobs ?? []);
                for (const jid of reattachSet) {
                  const entry = reattachingJobs.get(jid);
                  if (!entry) continue;
                  const curJob = recordRef.getState().jobs[jid];
                  if (!curJob || curJob.status === "finished") {
                    if (entry.timer) clearTimeout(entry.timer);
                    reattachingJobs.delete(jid);
                    continue;
                  }
                  if (reported.has(jid)) {
                    entry.confirmedActive = true;
                    const remainMs = Math.min(
                      2_147_483_647,
                      Math.max(10_000, curJob.deadlineAt - clock.now()),
                    );
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.timer = setTimeout(() => {
                      const live = reattachingJobs.get(jid);
                      if (!live || closed || !recordRef) return;
                      reattachingJobs.delete(jid);
                      void rawBus.cancelJob(hb.machineId, jid, "timeout").catch(() => {});
                      void recordRef
                        .dispatch({
                          type: "job.finished",
                          jobId: jid,
                          runId: curJob.runId,
                          machineId: hb.machineId,
                          outcome: "timeout",
                          error: "Re-attached job timed out after Control restart",
                        })
                        .catch(() => {});
                    }, remainMs);
                    log(
                      `Re-attached active pre-restart ${curJob.evalContinuation?.stage ?? "judge"} job ${jid} on ${hb.machineId}`,
                    );
                  } else {
                    // Wait briefly in case a JetStream JobResultMessage is concurrently in delivery.
                    const settleTimer = setTimeout(() => {
                      const live = reattachingJobs.get(jid);
                      if (!live || live.confirmedActive || closed || !recordRef) return;
                      reattachingJobs.delete(jid);
                      const freshJob = recordRef.getState().jobs[jid];
                      if (!freshJob || freshJob.status === "finished") return;
                      void recordRef
                        .dispatch({
                          type: "job.finished",
                          jobId: jid,
                          runId: freshJob.runId,
                          machineId: hb.machineId,
                          outcome: "cancelled",
                          error: "orphaned_across_control_restart",
                        })
                        .catch(() => {});
                    }, 150);
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.timer = settleTimer;
                  }
                }
              }
              const orphans = bootOrphanJobsByMachine.get(hb.machineId);
              if (orphans) {
                bootOrphanJobsByMachine.delete(hb.machineId);
                const reported = new Set(hb.activeJobs ?? []);
                for (const jid of orphans) {
                  const curJob = recordRef.getState().jobs[jid];
                  if (!curJob || curJob.status === "finished") continue;
                  if (reported.has(jid)) {
                    bootOrphanCancelIds.add(jid);
                    cancelledJobMirror.set(jid, clock.now());
                    void rawBus.cancelJob(hb.machineId, jid, "control_restarted").catch(() => {});
                  } else {
                    await recordRef
                      .dispatch({
                        type: "job.finished",
                        jobId: jid,
                        runId: curJob.runId,
                        machineId: hb.machineId,
                        outcome: "cancelled",
                        error: "orphaned_across_control_restart",
                      })
                      .catch((err) => {
                        if (!closed) {
                          log(
                            `boot orphan job.finished dispatch failed for ${jid}: ${errMsg(err)}`,
                          );
                        }
                      });
                  }
                }
              }
              if (hb.activeJobs?.length) {
                const stJobs = recordRef.getState().jobs;
                const nowTs = clock.now();
                for (const jid of hb.activeJobs) {
                  const curJob = stJobs[jid];
                  if (!curJob) {
                    // Cancel orphaned preview:* jobs (e.g. from prior Control process before restart)
                    if (jid.startsWith("preview:") && !pendingJobs.has(jid)) {
                      const lastSent = cancelledJobMirror.get(jid) ?? 0;
                      if (nowTs - lastSent >= 4_000) {
                        cancelledJobMirror.set(jid, nowTs);
                        void rawBus
                          .cancelJob(hb.machineId, jid, "orphaned_worker_preview")
                          .catch(() => {});
                      }
                    }
                    continue;
                  }
                  if (curJob.status === "finished") {
                    bootOrphanCancelIds.delete(jid);
                  }
                  const isOrphanCancel = bootOrphanCancelIds.has(jid);
                  if (
                    !isOrphanCancel &&
                    curJob.status !== "cancelling" &&
                    curJob.status !== "finished"
                  ) {
                    continue;
                  }
                  const lastSent = cancelledJobMirror.get(jid) ?? 0;
                  if (nowTs - lastSent >= 4_000) {
                    cancelledJobMirror.set(jid, nowTs);
                    void rawBus
                      .cancelJob(
                        hb.machineId,
                        jid,
                        curJob.status === "finished"
                          ? "already_finished"
                          : isOrphanCancel
                            ? "control_restarted"
                            : "cancel_mirror",
                      )
                      .catch(() => {});
                  }
                }
                if (cancelledJobMirror.size > 512) {
                  for (const [k, ts] of cancelledJobMirror) {
                    if (nowTs - ts > 300_000) cancelledJobMirror.delete(k);
                  }
                }
              }
              const postHbState = recordRef.getState();
              resumeWaitingBootReconnectRuns(postHbState);
              scheduleAutoRecoverNoMachineRuns(postHbState);
              scheduleAutoRecoverInfraPausedRuns(postHbState);
            }
            const m = recordRef?.getState().machines[hb.machineId];
            if (m && m.status === "online") {
              const runnerVersionChanged = Boolean(
                m.runnerVersion && m.runnerVersion !== prevRunnerVersion,
              );
              const bootIdChanged = Boolean(m.bootId && prevBootId && m.bootId !== prevBootId);
              const missingCpuTopology = m.devices.some(
                (d) => canonicalDevicePool(d.kind) === "cpu" && !d.cpuTopology,
              );
              const probeKey = m.runnerVersion ? `${hb.machineId}:${m.runnerVersion}` : null;
              const lastProbedKey = probedTopologyKeys.get(hb.machineId);
              const needsTopologyReprobe =
                runnerVersionChanged ||
                (missingCpuTopology &&
                  (bootIdChanged || (probeKey !== null && lastProbedKey !== probeKey)));
              if (!m.wallPassed) {
                if (probeKey) probedTopologyKeys.set(hb.machineId, probeKey);
                void probeMachineWall(hb.machineId).catch(() => {});
              } else if (needsTopologyReprobe) {
                for (const [jid, entry] of [...selfTestJobs.entries()]) {
                  if (entry.machineId === hb.machineId) {
                    clearTimeout(entry.timer);
                    selfTestJobs.delete(jid);
                  }
                }
                probedMachines.delete(hb.machineId);
                if (probeKey) probedTopologyKeys.set(hb.machineId, probeKey);
                void probeMachineWall(hb.machineId).catch(() => {});
              }
            }
          } finally {
            inBusHeartbeat -= 1;
          }
        }),
      subscribeLive: (pat, h) => rawBus.subscribeLive(pat, h),
      reloadServer: () => rawBus.reloadServer(),
      syncUsersConfig: (o) => rawBus.syncUsersConfig(o),
      ...(rawBus.natsAdmin ? { natsAdmin: rawBus.natsAdmin } : {}),
      ...(rawBus.notebookBus ? { notebookBus: rawBus.notebookBus } : {}),
      close: () => rawBus.close(),
    };

    const sharedPendingJudgeWaits: PendingJudgeWaitsMap = new Map();
    const devicesDrained = (machineId: string, deviceIds: readonly string[]): boolean => {
      const m = recordRef?.getState().machines[machineId];
      if (!m) return false;
      const ids = deviceIds.length ? deviceIds : m.telemetry.map((t) => t.id);
      return ids.every((id) => m.telemetry.find((t) => t.id === id)?.drained !== false);
    };

    const waitForDevicesDrained = async (
      machineId: string,
      deviceIds: readonly string[],
      signal: AbortSignal,
      maxWaitMs = 6_000,
    ): Promise<boolean> => {
      if (devicesDrained(machineId, deviceIds)) return true;
      if (signal.aborted || closed) return false;
      return new Promise<boolean>((res) => {
        const done = (drained: boolean) => {
          clearTimeout(timer);
          hbWaiters.delete(onHb);
          signal.removeEventListener("abort", onAbort);
          res(drained);
        };
        const onAbort = () => done(devicesDrained(machineId, deviceIds));
        const onHb = () => {
          if (devicesDrained(machineId, deviceIds)) done(true);
          else if (closed) done(false);
        };
        const timer = setTimeout(() => done(devicesDrained(machineId, deviceIds)), maxWaitMs);
        hbWaiters.add(onHb);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const waitForJobResult = (
      jobId: string,
      machineId: string,
      timeoutMs: number,
      signal: AbortSignal,
      detachOnShutdown = false,
    ): Promise<JobResultMessage> =>
      new Promise<JobResultMessage>((res, rej) => {
        const onAbort = () => {
          cleanup();
          pendingJobs.delete(jobId);
          if (closed && detachOnShutdown) {
            // W5 (REQ-172): Graceful Control shutdown detaches durable jobs without cancelling the runner!
            rej(new ControlShutdownDetachError(jobId));
            return;
          }
          void rawBus.cancelJob(machineId, jobId, "run_stopped").catch(() => {});
          rej(new ThermiteError("CONFLICT", `Job "${jobId}" cancelled because run stopped.`));
        };
        const timer = setTimeout(
          () => {
            cleanup();
            pendingJobs.delete(jobId);
            void rawBus.cancelJob(machineId, jobId, "timeout").catch(() => {});
            res({ jobId, machineId, outcome: "timeout" });
          },
          Math.min(2_147_483_647, Math.max(50, Math.trunc(timeoutMs))),
        );
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        pendingJobs.set(jobId, { resolve: res, reject: rej, cleanup });
      });

    const dropPendingJob = (jobId: string) => {
      const p = pendingJobs.get(jobId);
      if (p) {
        p.cleanup();
        pendingJobs.delete(jobId);
      }
    };
    const assertSafeLocalRepoUrl = async (rawUrl: string | undefined): Promise<void> => {
      const trimmed = rawUrl?.trim();
      if (!trimmed) return;
      const v = validateSafeRepoUrl(trimmed);
      if (!v.ok) throw new ThermiteError("VALIDATION_ERROR", v.error);
      if (v.parsed.transport === "local") await assertSafeLocalGitPath(trimmed, { dataDir });
    };
    const dockerfilePrepKey = (runId: string, epoch: number, mid: string, df: string) =>
      `${runId}\0${epoch}\0${mid}\0${createHash("sha256").update(df).digest("hex").slice(0, 16)}`;
    const issuePrepTokenFromHost: ArtifactPrepTokenIssuer = async (pid, req) =>
      realPluginHost ? realPluginHost.issueArtifactPrepToken(pid, req) : null;

    type PrepareMachineArgs = Readonly<{
      jobId: string;
      runId: string;
      judgeEpoch: number;
      machine: MachineState;
      deviceIds: readonly string[];
      repoId: string;
      commitRef: string;
      manifest: CampaignManifest;
      snapshot: JudgeSnapshot;
      timeoutMs: number;
      signal: AbortSignal;
    }>;
    const runMachinePrepareForEpoch = async (
      p: PrepareMachineArgs,
    ): Promise<Readonly<{ res: JobResultMessage; tag: string }>> => {
      const [srv, rec] = [server, recordRef];
      if (!srv || !rec) throw new ThermiteError("INTERNAL", "Control server not initialized.");
      let [prepToken, capturedTag] = ["", ""];
      const unsub = srv.logIngestWriter.subscribe((frame) => {
        if (frame.jobId !== p.jobId || !frame.message) return;
        const m = LOCAL_THERMITE_RT_TAG_LOG_RE.exec(frame.message);
        if (m?.[1]) capturedTag = m[1];
      });
      try {
        // LOCKED Q4B: prepare jobs NEVER receive judge.hidden.mounts or build caches.
        const prepRtBase = await attachArtifactPrepTokens(
          buildJobDispatchRuntime(p.manifest, p.snapshot, gitBaseUrl(), { stripCache: true }),
          p.jobId,
          p.machine.machineId,
          p.timeoutMs,
          realPluginHost ? issuePrepTokenFromHost : undefined,
        );
        const prepCompatErr = checkRunnerVersionForRuntimeFeatures(p.machine, prepRtBase, {
          requiresPreparedLocalImage:
            p.snapshot.dockerfileBytes !== undefined &&
            !p.manifest.runtime?.image?.trim() &&
            isContainerIsolatedMachine(p.machine),
        });
        if (prepCompatErr) {
          return {
            res: {
              jobId: p.jobId,
              runId: p.runId,
              machineId: p.machine.machineId,
              outcome: "invalid",
              error: prepCompatErr,
            },
            tag: "",
          };
        }
        prepToken = srv.jobTokens.issue({
          jobId: p.jobId,
          machineId: p.machine.machineId,
          repoId: p.repoId,
          executionRole: "prepare",
          ttlMs: Math.max(30_000, p.timeoutMs + 15_000),
        });
        const deadlineAt = clock.now() + p.timeoutMs;
        const prepPayload: JobDispatchPayload = {
          jobId: p.jobId,
          runId: p.runId,
          laneId: "prepare-runtime",
          deviceIds: [],
          kind: "experiment",
          executionRole: "prepare",
          commitRef: p.commitRef,
          deadlineAt,
          repoUrl: `${gitBaseUrl()}/git/${encodeURIComponent(p.repoId)}.git`,
          jobToken: prepToken,
          command: ["true"],
          ...(prepRtBase ? { runtime: { ...prepRtBase, prepareTimeoutMs: p.timeoutMs } } : {}),
          env: { THERMITE_JOB_ROLE: "prepare_runtime" },
        };
        coordinatorOwnedJobs.add(p.jobId);
        await rec
          .dispatch({
            type: "job.dispatched",
            jobId: p.jobId,
            runId: p.runId,
            laneId: "prepare-runtime",
            machineId: p.machine.machineId,
            deviceIds: [],
            kind: "experiment",
            executionRole: "prepare",
            deadlineAt,
          })
          .catch(() => {});
        const waiter = waitForJobResult(p.jobId, p.machine.machineId, p.timeoutMs, p.signal);
        void waiter.catch(() => {});
        try {
          await dispatchToRunner(p.machine.machineId, prepPayload);
        } catch (err) {
          dropPendingJob(p.jobId);
          throw err;
        }
        const res = await waiter;
        const structuredTag =
          typeof res.runtimeImageTag === "string" ? res.runtimeImageTag.trim() : "";
        const resolvedTag =
          (structuredTag && LOCAL_THERMITE_RT_TAG_RE.test(structuredTag) ? structuredTag : "") ||
          capturedTag;
        if (
          res.outcome === "ok" &&
          p.snapshot.dockerfileBytes !== undefined &&
          resolvedTag !== ""
        ) {
          preparedDockerfileTags.set(
            dockerfilePrepKey(
              p.runId,
              p.judgeEpoch,
              p.machine.machineId,
              p.snapshot.dockerfileBytes,
            ),
            resolvedTag,
          );
        }
        return { res, tag: resolvedTag };
      } finally {
        unsub();
        coordinatorOwnedJobs.delete(p.jobId);
        if (prepToken) srv.jobTokens.revoke(prepToken);
        await realPluginHost?.revokeArtifactPrepTokensForJob(p.jobId).catch(() => {});
      }
    };

    const ensureMachineDockerfilePrepared = async (
      p: Omit<PrepareMachineArgs, "jobId" | "commitRef" | "snapshot"> &
        Readonly<{ epochBaseCommitRef: string; snapshot: JudgeSnapshot | null; force?: boolean }>,
    ): Promise<Readonly<{ ok: true; image?: string } | { ok: false; error: string }>> => {
      if (
        !p.snapshot?.dockerfileBytes ||
        p.manifest.runtime?.image?.trim() ||
        !isContainerIsolatedMachine(p.machine)
      ) {
        return { ok: true };
      }
      const key = dockerfilePrepKey(
        p.runId,
        p.judgeEpoch,
        p.machine.machineId,
        p.snapshot.dockerfileBytes,
      );
      if (p.force) preparedDockerfileTags.delete(key);
      else if (preparedDockerfileTags.has(key)) {
        const cached = preparedDockerfileTags.get(key) || undefined;
        return { ok: true, ...(cached ? { image: cached } : {}) };
      }
      let inflight = inFlightDockerfilePrepares.get(key);
      if (!inflight) {
        const snap = p.snapshot;
        inflight = (async () => {
          const prepTimeoutMs =
            opts.jobTimeoutMs ??
            Math.max(
              MIN_UPFRONT_PREPARE_TIMEOUT_MS,
              p.manifest.runtime?.prepareTimeoutMs ?? p.timeoutMs,
            );
          const { res, tag } = await runMachinePrepareForEpoch({
            ...p,
            jobId: `job:${p.runId}:prep_${p.judgeEpoch}_${p.machine.machineId}_${randomBytes(3).toString("hex")}`,
            commitRef: p.epochBaseCommitRef,
            snapshot: snap,
            timeoutMs: prepTimeoutMs,
          });
          if (res.outcome === "ok" && recordRef) {
            const curRun = recordRef.getState().runs[p.runId];
            const prevPrep = curRun?.runtimePrepare;
            if (
              prevPrep?.status === "preparing" &&
              (prevPrep.judgeEpoch === undefined || prevPrep.judgeEpoch === p.judgeEpoch)
            ) {
              const resolvedDigest = res.runtimeImageDigest ?? prevPrep.imageDigest;
              const resolvedCacheHit = res.runtimeCacheHit ?? prevPrep.cacheHit;
              const resolvedStorage =
                p.machine.runtimeCapabilities?.artifactStorage ?? prevPrep.storageTarget;
              await recordRef
                .dispatch({
                  type: "run.runtime_prepare_updated",
                  runId: p.runId,
                  status: "ready",
                  stage: "ready",
                  machineId: p.machine.machineId,
                  judgeEpoch: p.judgeEpoch,
                  clearPendingArtifactSync: false,
                  ...(tag ? { image: tag } : prevPrep.image ? { image: prevPrep.image } : {}),
                  ...(resolvedDigest ? { imageDigest: resolvedDigest } : {}),
                  ...(resolvedCacheHit !== undefined ? { cacheHit: resolvedCacheHit } : {}),
                  ...(resolvedStorage ? { storageTarget: resolvedStorage } : {}),
                  ...(prevPrep.artifacts ? { artifacts: [...prevPrep.artifacts] } : {}),
                  detail: `Prepared runtime for Epoch ${p.judgeEpoch} on ${p.machine.machineId}.`,
                })
                .catch(() => {});
            }
          }
          return res.outcome === "ok"
            ? { ok: true as const, tag }
            : {
                ok: false as const,
                error:
                  sanitizeJobError(res.error) ||
                  `Epoch Dockerfile prepare failed (${res.outcome}) on machine "${p.machine.machineId}".`,
              };
        })().finally(() => inFlightDockerfilePrepares.delete(key));
        inFlightDockerfilePrepares.set(key, inflight);
      }
      const out = await inflight;
      return out.ok ? { ok: true, ...(out.tag ? { image: out.tag } : {}) } : out;
    };

    const dispatchEnvelopedJob = async (
      p: Readonly<{
        job: JobSpec;
        jobId: string;
        runId: string;
        judgeEpoch: number;
        targetMachine: MachineState;
        deviceIds: readonly string[];
        executionRole: ExecutionRole;
        isCleanRoom: boolean;
        includeHidden: boolean;
        finalLease: ResourceLease;
        limits: JobDispatchLimits;
        timeoutMs: number;
        manifest: CampaignManifest;
        snapshot: JudgeSnapshot | null;
        repoId?: string;
        epochBaseCommitRef?: string;
        commitRef?: string;
        hiddenRepoMirrored?: HiddenRepoMirrorRef | null;
        hiddenFiles?: readonly JobHiddenFileSpec[];
        command?: readonly string[];
        steps?: JobDispatchPayload["steps"];
        env: Readonly<Record<string, string>>;
        signal: AbortSignal;
        detachOnShutdown?: boolean;
        keepTokensOnClose?: () => boolean;
        beforeDispatch?: () => Promise<
          boolean | { ok: false; outcome: "cancelled" | "crash_infra" | "invalid"; error?: string }
        >;
        subscribeLog?: (wireJobId: string) => (() => void) | null;
      }>,
    ): Promise<
      | Readonly<{ ok: true; result: JobResultMessage }>
      | Readonly<{ ok: false; outcome: "invalid" | "crash_infra" | "cancelled"; error?: string }>
    > => {
      const srv = server;
      if (!srv) throw new ThermiteError("INTERNAL", "Control server not initialized.");
      const [targetMid, controlBase] = [p.targetMachine.machineId, gitBaseUrl()];
      const repoUrl = p.repoId ? `${controlBase}/git/${encodeURIComponent(p.repoId)}.git` : "";
      const allowArtifactUpload = p.executionRole === "judge" || p.executionRole === "clean_room";
      const {
        cacheMounts: _c,
        hiddenRepo: _r,
        hiddenMounts: _m,
        hiddenFiles: _f,
        ...jobRest
      } = p.job;
      const canAutoPrepare =
        Boolean(p.repoId && p.epochBaseCommitRef) &&
        p.executionRole !== "prepare" &&
        p.snapshot?.dockerfileBytes !== undefined &&
        !p.manifest.runtime?.image?.trim() &&
        isContainerIsolatedMachine(p.targetMachine);
      let [jobToken, hiddenJobToken, activeWireJobId] = ["", "", p.jobId];
      const issuedWireJobIds = new Set<string>();
      try {
        for (let prepTry = 0; prepTry < 2; prepTry += 1) {
          const wireJobId = prepTry === 0 ? p.jobId : `${p.jobId}_r${prepTry}`;
          activeWireJobId = wireJobId;
          issuedWireJobIds.add(wireJobId);
          let preparedImage: string | undefined;
          if (canAutoPrepare && p.repoId && p.epochBaseCommitRef) {
            const prePrepCompatErr = checkRunnerVersionForRuntimeFeatures(
              p.targetMachine,
              undefined,
              { requiresPreparedLocalImage: true },
            );
            if (prePrepCompatErr) {
              return { ok: false, outcome: "invalid", error: prePrepCompatErr };
            }
            const prepOut = await ensureMachineDockerfilePrepared({
              ...p,
              machine: p.targetMachine,
              repoId: p.repoId,
              epochBaseCommitRef: p.epochBaseCommitRef,
              force: prepTry > 0,
            });
            if (!prepOut.ok) return { ok: false, outcome: "crash_infra", error: prepOut.error };
            preparedImage = prepOut.image;
          }
          if (jobToken) {
            srv.jobTokens.revoke(jobToken);
            jobToken = "";
          }
          if (hiddenJobToken) {
            srv.jobTokens.revoke(hiddenJobToken);
            hiddenJobToken = "";
          }
          const envRes = await buildJobSecurityEnvelope({
            ...p,
            jobId: wireJobId,
            controlBaseUrl: controlBase,
            ...(preparedImage ? { preparedImage } : {}),
            issueHiddenGitToken: (t) => srv.jobTokens.issue({ ...t, jobId: p.jobId }),
            issueArtifactPrepToken: realPluginHost ? issuePrepTokenFromHost : undefined,
          });
          if (!envRes.ok) return { ok: false, outcome: "invalid", error: envRes.error };
          hiddenJobToken = envRes.hiddenJobToken;
          if (p.repoId) {
            jobToken = srv.jobTokens.issue({
              jobId: p.jobId,
              machineId: targetMid,
              repoId: p.repoId,
              executionRole: p.executionRole,
              ttlMs: Math.max(30_000, p.timeoutMs + 15_000),
            });
          }
          const payload: JobDispatchPayload = {
            ...jobRest,
            jobId: wireJobId,
            deviceIds: p.deviceIds,
            deadlineAt: clock.now() + p.timeoutMs,
            executionRole: p.executionRole,
            cleanRoom: p.isCleanRoom,
            resourceLease: p.finalLease,
            ...(envRes.cacheMounts.length ? { cacheMounts: envRes.cacheMounts } : {}),
            ...(envRes.hiddenRepo ? { hiddenRepo: envRes.hiddenRepo } : {}),
            ...(envRes.hiddenFiles ? { hiddenFiles: envRes.hiddenFiles } : {}),
            ...(p.commitRef ? { commitRef: p.commitRef } : {}),
            ...(repoUrl ? { repoUrl } : {}),
            ...(allowArtifactUpload
              ? {
                  controlUrl: controlBase,
                  artifactUploadUrl: `${controlBase}/v1/jobs/${encodeURIComponent(p.jobId)}/artifacts`,
                }
              : {}),
            ...(jobToken ? { jobToken } : {}),
            ...(p.command ? { command: p.command } : {}),
            ...(p.steps?.length ? { steps: p.steps } : {}),
            ...(envRes.runtime ? { runtime: envRes.runtime } : {}),
            env: p.env,
            limits: p.limits,
          };
          const unsub = p.subscribeLog?.(wireJobId);
          const waiter = waitForJobResult(
            wireJobId,
            targetMid,
            p.timeoutMs,
            p.signal,
            p.detachOnShutdown === true,
          );
          void waiter.catch(() => {});
          let res: JobResultMessage;
          try {
            if (p.beforeDispatch) {
              const pre = await p.beforeDispatch();
              if (pre === false) {
                dropPendingJob(wireJobId);
                return { ok: false, outcome: "cancelled" };
              }
              if (pre !== true) {
                dropPendingJob(wireJobId);
                return {
                  ok: false,
                  outcome: pre.outcome,
                  ...(pre.error ? { error: pre.error } : {}),
                };
              }
            }
            if (prepTry === 0 && canAutoPrepare) prepareRetryEligibleJobs.add(wireJobId);
            if (prepTry > 0) prepareRetryAliases.set(wireJobId, p.jobId);
            try {
              await rawBus.dispatchJob(targetMid, payload);
            } catch (err) {
              prepareRetryEligibleJobs.delete(wireJobId);
              prepareRetryAliases.delete(wireJobId);
              dropPendingJob(wireJobId);
              throw err;
            }
            res = await waiter;
          } finally {
            prepareRetryEligibleJobs.delete(wireJobId);
            prepareRetryAliases.delete(wireJobId);
            unsub?.();
          }
          if (
            prepTry === 0 &&
            canAutoPrepare &&
            res.outcome === "crash_infra" &&
            res.errorCode === "RUNTIME_PREPARE_REQUIRED"
          ) {
            continue;
          }
          return { ok: true, result: res };
        }
        return { ok: false, outcome: "crash_infra", error: "Runtime prepare retry exhausted." };
      } catch (err) {
        dropPendingJob(activeWireJobId);
        throw err;
      } finally {
        if (!p.keepTokensOnClose?.()) {
          if (jobToken) srv.jobTokens.revoke(jobToken);
          if (hiddenJobToken) srv.jobTokens.revoke(hiddenJobToken);
          for (const jid of issuedWireJobIds) {
            await realPluginHost?.revokeArtifactPrepTokensForJob(jid).catch(() => {});
          }
        }
      }
    };

    const resolveRepo = async (
      c: CampaignRow | undefined,
      m: CampaignManifest,
      pinnedRepoId?: string,
      run?: RunState,
    ): Promise<CachedRepo | null> => {
      const remoteUrl = run?.remoteUrl?.trim() || c?.repo_url?.trim() || m.repo?.trim() || null;
      const cid = run?.campaignId ?? c?.campaign_id ?? pinnedRepoId ?? "repo";
      const gitCredentialId = c?.git_credential_id ?? null;
      if (remoteUrl) {
        await assertSafeLocalRepoUrl(remoteUrl);
        if (run) {
          const effMode: RunGitMode =
            run.gitMode === "remote_push" ? "remote_push" : "internal_mirror";
          const hasRunAttempts = Object.values(recordRef?.getState().attempts ?? {}).some(
            (a) => a.runId === run.runId,
          );
          const ensured = await worktrees.ensureRunRepo({
            mode: effMode,
            runId: run.runId,
            remoteUrl,
            campaignId: run.campaignId,
            gitCredentialId,
            ...(m.baseRef ? { baseRef: m.baseRef, forceUpdateHead: !hasRunAttempts } : {}),
            ...(opts.allowLoopbackGit !== undefined
              ? { allowLoopback: opts.allowLoopbackGit }
              : {}),
          });
          const entry: CachedRepo = {
            repoId: ensured.repoId,
            bareRepoPath: ensured.bareRepoPath,
            remoteUrl,
            gitCredentialId,
            baseCommit: ensured.baseCommit,
          };
          runRepoIds.set(run.runId, ensured.repoId);
          if (c) campaignRepos.set(c.campaign_id, entry);
          return entry;
        }
        const repoId = pinnedRepoId
          ? sanitizeId(pinnedRepoId, cid)
          : sanitizeId(m.name || cid, cid);
        const mirrored = await worktrees.ensureBareMirror(repoId, remoteUrl, {
          gitCredentialId,
          ...(opts.allowLoopbackGit !== undefined ? { allowLoopback: opts.allowLoopbackGit } : {}),
        });
        const entry: CachedRepo = {
          repoId,
          bareRepoPath: mirrored.mirrorDir,
          remoteUrl,
          gitCredentialId,
        };
        if (c) campaignRepos.set(c.campaign_id, entry);
        return entry;
      }
      const ids: string[] = [];
      const addId = (raw: string) => {
        const s = sanitizeId(raw, "");
        if (s && !ids.includes(s)) ids.push(s);
      };
      if (pinnedRepoId) {
        addId(pinnedRepoId);
        if (pinnedRepoId.startsWith("matmul-cpu")) addId("matmul-cpu");
      }
      const slug = sanitizeId(m.name, "");
      if (slug) {
        addId(slug);
        if (slug.startsWith("matmul-cpu")) addId("matmul-cpu");
      }
      for (const repoId of ids) {
        const bareRepoPath = join(reposDir, `${repoId}.git`);
        if (await isFile(join(bareRepoPath, "HEAD"))) {
          const entry: CachedRepo = { repoId, bareRepoPath, remoteUrl: null };
          if (run) runRepoIds.set(run.runId, repoId);
          if (c) campaignRepos.set(c.campaign_id, entry);
          return entry;
        }
      }
      if (run) {
        const ensured = await worktrees.ensureRunRepo({
          mode: "internal_managed",
          runId: run.runId,
          campaignId: run.campaignId,
          campaignYaml: run.campaignYaml ?? c?.yaml ?? "",
          readme: `# ${m.name || run.campaignId}\n\nAuto-initialized internal managed repository for ${run.mode} run \`${run.runId}\`.\n`,
        });
        const entry: CachedRepo = {
          repoId: ensured.repoId,
          bareRepoPath: ensured.bareRepoPath,
          remoteUrl: null,
        };
        runRepoIds.set(run.runId, ensured.repoId);
        if (c) campaignRepos.set(c.campaign_id, entry);
        return entry;
      }
      return null;
    };

    const resolvePinnedEpochBaseCommitRef = (
      run: Pick<RunState, "epochBaseCommitRef" | "epochBaseline" | "judgeEpoch"> | undefined,
    ): string | undefined => {
      if (!run) return undefined;
      if (run.epochBaseCommitRef && run.epochBaseCommitRef !== "HEAD") {
        return run.epochBaseCommitRef;
      }
      const curEpoch = run.judgeEpoch ?? 1;
      const bl = run.epochBaseline;
      if (bl && bl.judgeEpoch === curEpoch && bl.baseCommitRef && bl.baseCommitRef !== "HEAD") {
        return bl.baseCommitRef;
      }
      return undefined;
    };

    const resolveBaseCommitForRepo = async (
      repo: CachedRepo,
      manifest: CampaignManifest,
      pinnedCommitRef?: string,
    ): Promise<string> => {
      if (pinnedCommitRef && pinnedCommitRef !== "HEAD") return pinnedCommitRef;
      if (manifest.baseRef) {
        if (repo.baseCommit) return repo.baseCommit;
        const resolved = await resolveBareRef(repo.bareRepoPath, manifest.baseRef);
        if (!resolved) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Base ref "${manifest.baseRef}" was not found in repository "${repo.repoId}".`,
          );
        }
        return resolved.commitSha;
      }
      if (repo.baseCommit) return repo.baseCommit;
      return (await worktrees.resolveCommitSha(repo.repoId, "HEAD").catch(() => null)) || "HEAD";
    };

    const commitFilesToRunRepo = async (
      runId: string,
      repoId: string,
      bareRepoPath: string,
      files: Readonly<Record<string, string>>,
      message: string,
    ): Promise<string> => {
      const trialId = `out_${sanitizeId(runId.slice(-12), "run")}_${randomBytes(4).toString("hex")}`;
      const wt = await worktrees.createTrialWorktree({ repoId, trialId, ref: "HEAD" });
      try {
        const wtRoot = resolve(wt.worktreeDir);
        for (const [relPath, content] of Object.entries(files)) {
          const normalized = relPath.replace(/^\/+/, "");
          if (!normalized || normalized.includes("..") || normalized.includes("\0")) continue;
          const dest = resolve(wtRoot, normalized);
          if (!dest.startsWith(`${wtRoot}/`)) continue;
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, content, "utf8");
        }
        const committed = await commitTrialChanges(wt.worktreeDir, {
          editablePaths: ["**"],
          message,
        });
        const symRef = await runGitSimple(bareRepoPath, ["symbolic-ref", "HEAD"]).catch(() => "");
        const branchRef = symRef.startsWith("refs/heads/") ? symRef : "refs/heads/main";
        await runGitSimple(bareRepoPath, ["update-ref", branchRef, committed.commitRef]);
        await worktrees
          .pinAttemptRef(
            repoId,
            runId,
            `output_${randomBytes(3).toString("hex")}`,
            committed.commitRef,
          )
          .catch(() => undefined);
        return committed.commitRef;
      } finally {
        await wt.destroy();
      }
    };

    const kb = createKnowledgeStore({
      sql,
      pluginHost: pluginHostProxy,
      bus: serverBus,
      dataDir,
    });
    const kbBridge = createKbBridge(kb);
    const persistArchivedResearchSource = async (
      run: RunState,
      source: ArchivedSource,
      judgeEpoch: number,
      origin: ResearchArchiveOrigin,
    ) => {
      await kbBridge.recordResearchArtifact({
        collectionId: run.config.kb?.collectionId,
        campaignId: run.campaignId,
        runId: run.runId,
        kind: "source",
        ref: `source:${source.sourceId}`,
        title: source.title || source.url,
        content: serializeArchivedSourceForKb(source),
        meta: {
          sourceId: source.sourceId,
          url: source.url,
          sha256: source.sha256,
          bytes: source.bytes,
          fetchedAt: source.fetchedAt,
          judgeEpoch,
          origin,
          ...(source.contentType ? { contentType: source.contentType } : {}),
          ...(source.ext ? { ext: source.ext } : {}),
        },
      });
    };
    const admitArchivedResearchSource = async (
      run: RunState,
      source: ArchivedSource,
      origin: "web_fetch" | "web_research",
    ): Promise<ResearchArchiveSourceResult> => {
      const judgeEpoch = run.judgeEpoch ?? 1;
      const entry = getOrCreateResearchEpochEntry(run.runId, judgeEpoch, run.judgeContractDigest);
      if (entry.archived.some((s) => s.sourceId === source.sourceId)) {
        return { sourceId: source.sourceId, added: false };
      }
      if (entry.archived.length >= MAX_ARCHIVED_SOURCES_PER_RUN) {
        return { capacityReached: true };
      }
      entry.archived.push(source);
      const blockedIdx = entry.blocked.findIndex((b) => b.url === source.url);
      if (blockedIdx >= 0) entry.blocked.splice(blockedIdx, 1);
      await persistArchivedResearchSource(run, source, judgeEpoch, origin);
      return { sourceId: source.sourceId, added: true };
    };
    const hydrateArchivedResearchSourcesFromKb = async (
      runId: string,
      judgeEpoch: number,
    ): Promise<ArchivedSource[]> => {
      try {
        const rows = await sql<{
          ref: string;
          title: string;
          meta: unknown;
          updated_at: unknown;
          content: string;
        }>`
          SELECT i.ref, i.title, i.meta, i.updated_at, COALESCE(b.content, v.body, '') AS content
          FROM kb_items i
          LEFT JOIN kb_versions v ON v.item_id = i.id AND v.version = i.version
          LEFT JOIN kb_blobs b ON b.sha256 = i.blob_sha256
          WHERE i.run_id = ${runId} AND i.slot = 'records' AND i.kind = 'source'
          ORDER BY i.id ASC
          LIMIT ${MAX_ARCHIVED_SOURCES_PER_RUN}
        `;
        const out: ArchivedSource[] = [];
        const seenIds = new Set<string>();
        for (const row of rows) {
          const metaObj =
            typeof row.meta === "string"
              ? (() => {
                  try {
                    const p: unknown = JSON.parse(row.meta);
                    return p && typeof p === "object" && !Array.isArray(p)
                      ? (p as Record<string, unknown>)
                      : {};
                  } catch {
                    return {};
                  }
                })()
              : row.meta && typeof row.meta === "object" && !Array.isArray(row.meta)
                ? (row.meta as Record<string, unknown>)
                : {};
          const rowEpoch =
            typeof metaObj.judgeEpoch === "number" && Number.isFinite(metaObj.judgeEpoch)
              ? Math.trunc(metaObj.judgeEpoch)
              : undefined;
          if (rowEpoch !== undefined && rowEpoch !== judgeEpoch) continue;
          if (rowEpoch === undefined && judgeEpoch !== 1) continue;
          const parsed = parseArchivedSourceFromKb({
            ref: row.ref,
            title: row.title,
            content: row.content,
            meta: metaObj,
            updatedAt: row.updated_at,
          });
          if (!parsed || seenIds.has(parsed.sourceId)) continue;
          seenIds.add(parsed.sourceId);
          out.push(parsed);
        }
        return out;
      } catch {
        // Hydrating prior archived sources is best-effort; fallback re-fetches configured seeds.
        return [];
      }
    };
    const bootstrapLogBuffer = new BootstrapLogBuffer();
    const bootstrapSlots = new Map<string, BootstrapSlot>();
    const laneSessionGen = new Map<string, number>();
    const laneCompaction = new Map<string, PriorSessionCompactionState>();
    const wipHandoffLanes = new Set<string>();
    const laneResetBarrier = new Map<string, Promise<void>>();
    const laneResetAbort = new Map<string, string>();
    const resetShelvedWip = new Map<string, LaneShelvedWip>();
    const zeroWakeAcs = new Map<string, AbortController>();
    const queueEmptyState = new Map<string, { n: number; at: number; t: Map<string, string> }>();
    const laneResetLocks = new Map<string, Promise<void>>();
    const delPfx = (
      c: { keys(): IterableIterator<string>; delete(k: string): boolean },
      p: string,
    ) => {
      for (const k of [...c.keys()]) if (k.startsWith(p)) c.delete(k);
    };
    const clearLaneCompaction = (runId: string, laneId?: string) =>
      delPfx(laneCompaction, laneId ? `${runId}:${laneId}:` : `${runId}:`);
    const wakeZero = (rid: string, lid: string | undefined, rsn: string) => {
      for (const [k, ac] of zeroWakeAcs)
        if (lid ? k === `${rid}:${lid}` : k.startsWith(`${rid}:`)) ac.abort(rsn);
    };
    const getLaneSessionGen = (runId: string, laneId: string): number => {
      const k = `${runId}:${laneId}`;
      const mem = laneSessionGen.get(k) ?? 0;
      const persisted = recordRef?.getState().runs[runId]?.lanes[laneId]?.sessionGen ?? 0;
      const effective = Math.max(mem, persisted);
      if (effective > mem) laneSessionGen.set(k, effective);
      return effective;
    };
    const bumpLaneSessionGen = (runId: string, laneId: string): number => {
      const k = `${runId}:${laneId}`;
      const next = getLaneSessionGen(runId, laneId) + 1;
      laneSessionGen.set(k, next);
      clearLaneCompaction(runId, laneId);
      const recNow = recordRef;
      const runNow = recNow?.getState().runs[runId];
      if (recNow && runNow && !isTerminalRun(runNow)) {
        void recNow
          .dispatch({
            type: "lane.wip_updated",
            runId,
            laneId,
            sessionGen: next,
          })
          .catch(() => undefined);
      }
      return next;
    };
    const clearRunSessionGens = (runId: string) => {
      const pfx = `${runId}:`;
      for (const c of [laneSessionGen, laneCompaction, resetShelvedWip, zeroWakeAcs])
        delPfx(c, pfx);
      for (const c of [wipHandoffLanes, laneResetAbort]) delPfx(c, pfx);
      queueEmptyState.delete(runId);
    };
    const getHiddenGoalIdsForRun = (
      runId: string | undefined,
      state: ControlState,
    ): ReadonlySet<string> => {
      if (!runId) return new Set();
      const r = state.runs[runId];
      if (!r?.campaignYaml) return new Set();
      try {
        const parsed = parseCampaignYaml(r.campaignYaml);
        const ids = (parsed.manifest?.goals ?? [])
          .filter((g) => g.hidden === true)
          .map((g) => g.id);
        return new Set(ids);
      } catch {
        return new Set();
      }
    };
    const isHiddenLogEntry = (
      entry: {
        stepId?: string | null;
        jobId?: string | null;
        meta?: Readonly<Record<string, unknown>>;
      },
      hiddenIds: ReadonlySet<string>,
      stNow: ControlState,
    ): boolean => {
      if (entry.stepId && (hiddenIds.has(entry.stepId) || entry.stepId.startsWith("hidden:"))) {
        return true;
      }
      if (entry.meta?.jobKind === "held_out") return true;
      if (entry.jobId) {
        const job = stNow.jobs[entry.jobId];
        if (job?.goalId && hiddenIds.has(job.goalId)) return true;
        if (entry.jobId.includes("held_out") || /:eb_\d+_ho_/.test(entry.jobId)) return true;
      }
      return false;
    };
    const makeAttemptReadHelpers = (rec: ControlRecord) => ({
      readAttemptDiff: async (input: ReadAttemptDiffInput) =>
        getAttemptDiff({
          sql,
          record: rec,
          reposDir,
          runId: input.runId,
          attemptId: input.attemptId,
          ...(input.compareTo ? { compareTo: input.compareTo } : {}),
        }),
      readAttemptLogs: async (input: ReadAttemptLogsInput) => {
        const stNow = rec.getState();
        const hiddenIds = input.excludeHiddenSteps
          ? getHiddenGoalIdsForRun(input.runId, stNow)
          : new Set<string>();
        if (
          input.excludeHiddenSteps &&
          input.stepId &&
          (hiddenIds.has(input.stepId) || input.stepId.startsWith("hidden:"))
        ) {
          return {
            runId: input.runId,
            attemptId: input.attemptId,
            entries: [],
            nextCursor: null,
            totalMatched: 0,
          };
        }
        const res = await telemetryStore.getAttemptLogs(
          {
            runId: input.runId,
            attemptId: input.attemptId,
            ...(input.stepId ? { stepId: input.stepId } : {}),
            ...(input.stream ? { stream: input.stream } : {}),
            ...(input.tailLines !== undefined ? { tailLines: input.tailLines } : {}),
            limit: input.tailLines ?? 120,
            includeAgentTrace: false,
          },
          {
            unrestricted: false,
            allowedRunIds: [input.runId],
            allowedCampaignIds: [],
            allowAudit: false,
          },
        );
        if (!input.excludeHiddenSteps) return res;
        return {
          ...res,
          entries: res.entries.filter((e) => !isHiddenLogEntry(e, hiddenIds, stNow)),
        };
      },
    });
    const makeAdvisorExtras = (rec: ControlRecord) => {
      const attemptRead = makeAttemptReadHelpers(rec);
      return {
        getState: () => rec.getState(),
        workerWallId: wall.id,
        readAttemptDiff: attemptRead.readAttemptDiff,
        readAttemptLogs: attemptRead.readAttemptLogs,
        getResearchEvidence: (run: RunState, hypothesisId: string) => {
          const entry = findResearchEpochEntry(
            run.runId,
            run.judgeEpoch ?? 1,
            run.judgeContractDigest,
          );
          if (!entry) return null;
          return {
            archived: entry.archived,
            citations: entry.citationsByHypothesis.get(hypothesisId) ?? [],
          };
        },
        archiveResearchSource: (
          run: RunState,
          source: ArchivedSource,
          origin: "web_fetch" | "web_research",
        ) => admitArchivedResearchSource(rec.getState().runs[run.runId] ?? run, source, origin),
        buildWorkspaceTools: async (
          run: RunState,
          targetAttempt: ControlState["attempts"][string] | undefined,
          _signal?: AbortSignal,
          wsOpts?: Readonly<{ role?: "teacher" | "reviewer" | "auditor"; targetLaneId?: string }>,
        ) => {
          const repoId = resolveEffectiveRepoIdForRun(run);
          if (!repoId) return null;
          const stNow = rec.getState();
          const latestRun = stNow.runs[run.runId] ?? run;
          const fallbackRef =
            targetAttempt?.commitRef ??
            resolveGoalBaseCommitRef(stNow, latestRun) ??
            latestRun.epochBaseCommitRef ??
            "HEAD";
          const fallbackLabel = targetAttempt
            ? `attempt ${targetAttempt.attemptId}`
            : latestRun.frontierAttemptId
              ? `frontier ${latestRun.frontierAttemptId}`
              : latestRun.championAttemptId
                ? `champion ${latestRun.championAttemptId}`
                : latestRun.epochBaseCommitRef
                  ? "epoch base"
                  : "HEAD";

          let chosenRef = fallbackRef;
          let chosenLabel = fallbackLabel;
          let triedWip = false;

          // Reviewer and Auditor stay strictly pinned to the immutable submitted candidate;
          // only Teacher checks out an active worker lane's live WIP draft when unambiguous.
          if (wsOpts?.role === "teacher") {
            const wipLanes = Object.values(latestRun.lanes).filter(
              (l) =>
                isConfiguredWorkerLaneId(latestRun, l.laneId) && Boolean(l.wipCommitRef?.trim()),
            );
            const targetedLane = wsOpts.targetLaneId
              ? wipLanes.find((l) => l.laneId === wsOpts.targetLaneId)
              : undefined;
            const pickedLane = targetedLane ?? (wipLanes.length === 1 ? wipLanes[0] : undefined);
            if (pickedLane?.wipCommitRef) {
              chosenRef = pickedLane.wipCommitRef;
              chosenLabel = `${pickedLane.laneId} live WIP draft`;
              triedWip = true;
            }
          }

          const trialId = `adv-${sanitizeId(run.runId.slice(-8), "r")}-${randomBytes(4).toString("hex")}`;
          let wt: Awaited<ReturnType<typeof worktrees.createTrialWorktree>>;
          try {
            wt = await worktrees.createTrialWorktree({ repoId, trialId, ref: chosenRef });
          } catch (err) {
            if (!triedWip || chosenRef === fallbackRef) throw err;
            chosenRef = fallbackRef;
            chosenLabel = fallbackLabel;
            wt = await worktrees.createTrialWorktree({ repoId, trialId, ref: fallbackRef });
          }
          const jfs = createJailedFs(wt.worktreeDir);
          const roZone: Zone = {
            id: trialId,
            workspaceDir: wt.worktreeDir,
            readFile: jfs.readFile,
            writeFile: async () => {
              throw new ThermiteError("FORBIDDEN", "Advisor workspace is read-only.");
            },
            editFile: async () => {
              throw new ThermiteError("FORBIDDEN", "Advisor workspace is read-only.");
            },
            listFiles: jfs.listFiles,
            searchFiles: jfs.searchFiles,
            destroy: () => wt.destroy(),
          };
          return {
            tools: buildReadOnlyWorkspaceTools(roZone),
            cleanup: () => wt.destroy(),
            snapshotRef: chosenRef,
            snapshotLabel: chosenLabel,
          };
        },
        readWipDiff: async (run: RunState, laneId: string) => {
          const stNow = rec.getState();
          const latestRun = stNow.runs[run.runId] ?? run;
          const cleanLaneId = laneId.trim();
          if (!cleanLaneId || !isConfiguredWorkerLaneId(latestRun, cleanLaneId)) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              `Lane "${laneId}" is not a configured worker lane on run "${latestRun.runId}".`,
            );
          }
          const lane = latestRun.lanes[cleanLaneId];
          const wipRef = lane?.wipCommitRef?.trim();
          const baseRef =
            lane?.wipBaseCommitRef?.trim() ||
            resolveGoalBaseCommitRef(stNow, latestRun, cleanLaneId) ||
            latestRun.epochBaseCommitRef ||
            "HEAD";
          const meta = {
            laneId: cleanLaneId,
            baseRef,
            ...(wipRef ? { wipRef } : {}),
            ...(lane?.activeGoalId ? { activeGoalId: lane.activeGoalId } : {}),
            ...(lane?.activeIdeaId ? { activeIdeaId: lane.activeIdeaId } : {}),
          };
          if (!wipRef) {
            return { ...meta, clean: true, diff: "" };
          }
          const repoId = resolveEffectiveRepoIdForRun(latestRun);
          if (!repoId) {
            return { ...meta, clean: true, diff: "" };
          }
          const diff = (await worktrees.readUnifiedDiff(repoId, baseRef, wipRef, 24_576)) ?? "";
          return { ...meta, clean: diff.length === 0, diff };
        },
        readLanePreviewLogs: async (input: {
          runId: string;
          laneId: string;
          stepId?: string;
          stream?: "stdout" | "stderr";
          tailLines?: number;
        }) => {
          const stNow = rec.getState();
          const latestRun = stNow.runs[input.runId];
          const cleanLaneId = input.laneId.trim();
          if (!latestRun || !cleanLaneId || !isConfiguredWorkerLaneId(latestRun, cleanLaneId)) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              `Lane "${input.laneId}" is not a configured worker lane on run "${input.runId}".`,
            );
          }
          const hiddenIds = getHiddenGoalIdsForRun(input.runId, stNow);
          if (input.stepId && (hiddenIds.has(input.stepId) || input.stepId.startsWith("hidden:"))) {
            return { laneId: cleanLaneId, entries: [], truncated: false };
          }
          const limit = Math.min(500, Math.max(1, Math.trunc(input.tailLines ?? 120)));
          const lane = latestRun.lanes[cleanLaneId];
          const latestPreviewJob = Object.values(stNow.jobs)
            .filter(
              (j) =>
                j.runId === input.runId && j.laneId === cleanLaneId && j.kind === "worker_preview",
            )
            .at(-1);
          const res = await telemetryStore.queryLogs(
            {
              runId: input.runId,
              laneId: cleanLaneId,
              sources: ["attempt_log"],
              order: "desc",
              limit,
              includeHistogram: false,
              ...(input.stepId ? { stepId: input.stepId } : {}),
              ...(input.stream ? { streams: [input.stream] } : {}),
            },
            {
              unrestricted: false,
              allowedRunIds: [input.runId],
              allowedCampaignIds: [],
              allowAudit: false,
            },
          );
          const chronological = res.entries
            .filter((e) => !isHiddenLogEntry(e, hiddenIds, stNow))
            .reverse()
            .map((e) => ({
              atMs: e.atMs,
              stream: e.stream,
              level: e.level,
              ...(e.jobId ? { jobId: e.jobId } : {}),
              ...(e.attemptId ? { attemptId: e.attemptId } : {}),
              ...(e.stepId ? { stepId: e.stepId } : {}),
              message: e.message,
            }));
          return {
            laneId: cleanLaneId,
            ...(latestPreviewJob ? { latestPreviewJobId: latestPreviewJob.jobId } : {}),
            ...(lane?.lastPreview ? { lastPreview: lane.lastPreview } : {}),
            entries: chronological,
            truncated: Boolean(res.nextCursor) || Boolean(res.truncatedStreams?.length),
          };
        },
        buildIdeaTools: (
          run: RunState,
          role: "teacher" | "reviewer" | "auditor",
          targetId?: string,
        ) =>
          buildIdeaQueueTools({
            run,
            producerKind: role,
            producerId: role,
            sourceAttemptId: targetId,
            getState: () => rec.getState(),
            dispatch: (ev) => rec.dispatch(ev),
          }),
        getCumulativeDiff: async (
          run: RunState,
          attempt: ControlState["attempts"][string],
        ): Promise<string | null> => {
          const repoId = run.repoId ?? campaignRepos.get(run.campaignId)?.repoId;
          if (!repoId || !attempt.commitRef) return null;
          const epochBase =
            run.epochBaseCommitRef ?? run.epochBaseline?.baseCommitRef ?? attempt.baseCommitRef;
          if (!epochBase) return null;
          return worktrees.readUnifiedDiff(repoId, epochBase, attempt.commitRef, 32_768);
        },
        getCumulativeDiffStat: async (
          run: RunState,
          attempt: ControlState["attempts"][string],
        ): Promise<string | null> => {
          const repoId = run.repoId ?? campaignRepos.get(run.campaignId)?.repoId;
          if (!repoId || !attempt.commitRef) return null;
          const epochBase =
            run.epochBaseCommitRef ?? run.epochBaseline?.baseCommitRef ?? attempt.baseCommitRef;
          if (!epochBase) return null;
          return worktrees.diffStat(repoId, epochBase, attempt.commitRef).catch(() => null);
        },
        getAttemptStepDiagnostics: async (
          run: RunState,
          attempt: ControlState["attempts"][string],
        ): Promise<string | null> => {
          const stNow = rec.getState();
          const hiddenIds = getHiddenGoalIdsForRun(run.runId, stNow);
          const attJobs = Object.values(stNow.jobs).filter(
            (j) =>
              j.runId === run.runId &&
              j.attemptId === attempt.attemptId &&
              j.kind !== "worker_preview",
          );
          const latest = attJobs.at(-1);
          if (!latest?.stepResults?.length) return null;
          const lines: string[] = [];
          for (const sr of latest.stepResults) {
            if (sr.kind === "goal" && hiddenIds.has(sr.id)) continue;
            const errText = sr.error ?? sr.detail;
            lines.push(
              `- ${sr.kind}:${sr.id} outcome=${sr.outcome}${sr.exitCode != null ? ` exit=${sr.exitCode}` : ""}${errText ? ` — ${sanitizeJobExcerpt(errText, 600)}` : ""}`,
            );
          }
          return lines.length ? lines.join("\n") : null;
        },
        getHiddenEvidence: async (
          run: RunState,
          attempt: ControlState["attempts"][string],
        ): Promise<string | null> => {
          const stNow = rec.getState();
          const hiddenIds = getHiddenGoalIdsForRun(run.runId, stNow);
          if (hiddenIds.size === 0) return null;
          const attJobs = Object.values(stNow.jobs).filter(
            (j) =>
              j.runId === run.runId &&
              j.attemptId === attempt.attemptId &&
              (j.executionRole === "clean_room" || j.executionRole === "judge"),
          );
          const latest = attJobs.at(-1);
          const lines: string[] = [];
          for (const sr of latest?.stepResults ?? []) {
            if (sr.kind === "goal" && hiddenIds.has(sr.id)) {
              const errText = sr.error ?? sr.detail;
              lines.push(
                `- hidden:${sr.id} outcome=${sr.outcome}${sr.exitCode != null ? ` exit=${sr.exitCode}` : ""}${errText ? ` — ${sanitizeJobExcerpt(errText, 600)}` : ""}`,
              );
            }
          }
          return lines.length ? lines.join("\n") : null;
        },
      };
    };

    const kbToolsForRole = (ctx: EngineKbContext) => {
      const bridgeRole = toKbBridgeRole(ctx.role);
      if (!bridgeRole) return [];
      return kbBridge.buildKbTools({
        runId: ctx.run.runId,
        campaignId: ctx.run.campaignId,
        mode: ctx.run.mode,
        collectionId: ctx.run.config.kb?.collectionId,
        readableCollections: ctx.run.config.kb?.readableCollections,
        ownRunOnly: ctx.run.config.kb?.ownRunOnly,
        role: bridgeRole,
        laneId: ctx.laneId,
        attemptId: ctx.attemptId,
        run: ctx.run,
      });
    };
    const kbBriefForRole = async (ctx: EngineKbContext) => {
      const bridgeRole = toKbBridgeRole(ctx.role);
      if (!bridgeRole) return undefined;
      const text = await kbBridge.buildRoleBriefSection({
        runId: ctx.run.runId,
        campaignId: ctx.run.campaignId,
        mode: ctx.run.mode,
        collectionId: ctx.run.config.kb?.collectionId,
        readableCollections: ctx.run.config.kb?.readableCollections,
        ownRunOnly: ctx.run.config.kb?.ownRunOnly,
        role: bridgeRole,
        laneId: ctx.laneId,
        attemptId: ctx.attemptId,
        run: ctx.run,
      });
      return text || undefined;
    };
    type HarnessDeltaBuf = {
      kind: "text_delta" | "reasoning_delta";
      text: string;
      atMs: number;
      runId: string;
      campaignId: string | null;
      attemptId: string | null;
      laneId: string | null;
      role: string;
    };
    const harnessDeltaBuffers = new Map<string, HarnessDeltaBuf>();
    const harnessToolStartMs = new Map<string, number>();
    const MAX_HARNESS_TOOL_START_ENTRIES = 2_048;
    const recordToolStart = (sessionId: string, callId: string, atMs: number) => {
      if (!callId) return;
      const key = `${sessionId}\0${callId}`;
      if (
        !harnessToolStartMs.has(key) &&
        harnessToolStartMs.size >= MAX_HARNESS_TOOL_START_ENTRIES
      ) {
        const oldest = harnessToolStartMs.keys().next().value;
        if (oldest !== undefined) harnessToolStartMs.delete(oldest);
      }
      harnessToolStartMs.set(key, atMs);
    };
    const clearSessionToolStarts = (sessionId: string) => {
      const prefix = `${sessionId}\0`;
      for (const key of [...harnessToolStartMs.keys()]) {
        if (key.startsWith(prefix)) harnessToolStartMs.delete(key);
      }
    };
    const pushHarnessTrace = (
      sessionId: string,
      info: {
        runId: string;
        campaignId: string | null;
        attemptId: string | null;
        laneId: string | null;
        role: string;
      },
      text: string,
      level: LogLevel,
      atMs: number,
      extraMeta?: Record<string, unknown>,
    ) => {
      if (!text) return;
      logIngestWriter.push({
        streamId: `session:${sessionId}`,
        source: "agent_trace",
        stream: "trace",
        level,
        runId: info.runId,
        campaignId: info.campaignId,
        attemptId: info.attemptId,
        laneId: info.laneId,
        text,
        atMs,
        maxBytes: DEFAULT_AGENT_TRACE_TURN_MAX_BYTES,
        meta: { role: info.role, sessionId, ...(extraMeta ?? {}) },
      });
    };
    const flushHarnessDelta = (sessionId: string) => {
      const buf = harnessDeltaBuffers.get(sessionId);
      if (!buf) return;
      harnessDeltaBuffers.delete(sessionId);
      if (!buf.text) return;
      const label = buf.kind === "reasoning_delta" ? "reasoning" : "text";
      pushHarnessTrace(sessionId, buf, `[${buf.role}:${label}] ${buf.text}`, "info", buf.atMs, {
        evType: label,
      });
    };
    const recordHarnessTraceEvent = (runId: string, ev: AttributedHarnessEvent) => {
      const sessionId = ev.sessionId || `run-${runId}`;
      const campaignId = recordRef?.getState().runs[runId]?.campaignId ?? null;
      const info = {
        runId,
        campaignId,
        attemptId: ev.attemptId ?? null,
        laneId: ev.laneId ?? null,
        role: ev.role,
      };
      const atMs = clock.now();
      if (ev.type === "text_delta" || ev.type === "reasoning_delta") {
        const cur = harnessDeltaBuffers.get(sessionId);
        if (cur && cur.kind !== ev.type) {
          flushHarnessDelta(sessionId);
        }
        const next = harnessDeltaBuffers.get(sessionId);
        if (!next) {
          harnessDeltaBuffers.set(sessionId, {
            kind: ev.type,
            text: ev.delta,
            atMs,
            ...info,
          });
        } else {
          next.text += ev.delta;
        }
        if ((harnessDeltaBuffers.get(sessionId)?.text.length ?? 0) >= 4_096) {
          flushHarnessDelta(sessionId);
        }
        return;
      }
      flushHarnessDelta(sessionId);
      if (ev.type === "tool_start") {
        recordToolStart(sessionId, ev.callId, atMs);
        const preview = ev.inputPreview ? ` ${ev.inputPreview}` : "";
        pushHarnessTrace(
          sessionId,
          info,
          `[${ev.role}] tool_start ${ev.name}${preview}`,
          "info",
          atMs,
          {
            evType: "tool_start",
            callId: ev.callId,
            toolName: ev.name,
          },
        );
      } else if (ev.type === "tool_end") {
        const startKey = `${sessionId}\0${ev.callId}`;
        const startedAt = ev.callId ? harnessToolStartMs.get(startKey) : undefined;
        if (startedAt !== undefined) harnessToolStartMs.delete(startKey);
        const durationMs = startedAt !== undefined ? Math.max(0, atMs - startedAt) : undefined;
        const errTag = ev.isError ? " (error)" : "";
        const preview = ev.outputPreview ? ` ${ev.outputPreview}` : "";
        pushHarnessTrace(
          sessionId,
          info,
          `[${ev.role}] tool_end ${ev.name}${errTag}${preview}`,
          ev.isError ? "error" : "info",
          atMs,
          {
            evType: "tool_end",
            callId: ev.callId,
            toolName: ev.name,
            isError: Boolean(ev.isError),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        );
      } else if (ev.type === "model_usage") {
        const u = ev.usage;
        const modelPart = u.modelId ? ` (${u.modelId})` : "";
        pushHarnessTrace(
          sessionId,
          info,
          `[${ev.role}] model_usage ${u.tokensIn} in / ${u.tokensOut} out${modelPart}`,
          "debug",
          atMs,
          {
            evType: "model_usage",
            ...(u.calls != null ? { calls: u.calls } : {}),
            ...(u.modelId ? { modelId: u.modelId } : {}),
            ...(u.effort ? { effort: u.effort } : {}),
            tokensIn: u.tokensIn,
            tokensOut: u.tokensOut,
            ...(u.cachedIn != null ? { cacheReadTokens: u.cachedIn } : {}),
            ...(u.cacheWriteIn != null ? { cacheWriteTokens: u.cacheWriteIn } : {}),
            ...(u.costUsd != null ? { costUsd: u.costUsd } : {}),
            ...(u.serverCompletionMs != null ? { serverCompletionMs: u.serverCompletionMs } : {}),
          },
        );
      } else if (ev.type === "compacted") {
        const tok =
          ev.tokensBefore !== undefined ? ` ${ev.tokensBefore}->${ev.tokensAfter ?? "?"} tok` : "";
        const sum = ev.summary ? `: ${ev.summary}` : "";
        pushHarnessTrace(sessionId, info, `[${ev.role}] compacted${tok}${sum}`, "info", atMs, {
          evType: "compacted",
          ...(ev.tokensBefore !== undefined ? { tokensBefore: ev.tokensBefore } : {}),
          ...(ev.tokensAfter !== undefined ? { tokensAfter: ev.tokensAfter } : {}),
        });
      } else if (ev.type === "provider_wait") {
        const until = ev.untilIso ? ` (until ${ev.untilIso})` : "";
        pushHarnessTrace(
          sessionId,
          info,
          `[${ev.role}] provider_wait ${ev.reason}${until}`.trim(),
          "warn",
          atMs,
          {
            evType: "provider_wait",
            ...(ev.untilIso ? { untilIso: ev.untilIso } : {}),
            ...(ev.reason ? { reason: ev.reason } : {}),
          },
        );
      } else if (ev.type === "turn_end") {
        clearSessionToolStarts(sessionId);
        const errPart = ev.error ? ` error=${ev.error}` : "";
        pushHarnessTrace(
          sessionId,
          info,
          `[${ev.role}] turn_end stop=${ev.stopReason}${errPart}`,
          ev.stopReason === "error" ? "error" : "info",
          atMs,
          {
            evType: "turn_end",
            stopReason: ev.stopReason,
            ...(ev.error ? { error: ev.error } : {}),
          },
        );
        void logIngestWriter
          .markStreamOutcome(`session:${sessionId}`, ev.stopReason, atMs)
          .catch(() => {});
      }
    };

    const makeHarness = (runId: string, forwardLiveEvents = true): HarnessPlugin => {
      if (opts.harness) {
        if (!forwardLiveEvents) return opts.harness;
        const injected = opts.harness;
        const liveSubject = runLiveSubject(runId, "harness");
        return {
          ...injected,
          supportsAuth: (k) => injected.supportsAuth(k),
          openSession: async (spec) => {
            const sess = await injected.openSession(spec);
            const attr = {
              sessionId: sess.sessionId,
              role: spec.role,
              ...(spec.laneId !== undefined ? { laneId: spec.laneId } : {}),
              ...(spec.attemptId !== undefined ? { attemptId: spec.attemptId } : {}),
            };
            return {
              ...sess,
              runTurn(input, turnOpts) {
                const inner = sess.runTurn(input, turnOpts);
                return (async function* () {
                  for await (const ev of inner) {
                    const attributed = { ...ev, ...attr } as AttributedHarnessEvent;
                    recordHarnessTraceEvent(runId, attributed);
                    await emitRawLive(liveSubject, attributed).catch(() => {});
                    yield ev;
                  }
                })();
              },
              steer: (text, id) => sess.steer(text, id),
              cancel: (reason) => sess.cancel(reason),
              close: () => sess.close(),
            };
          },
        };
      }
      const campaignId = recordRef?.getState().runs[runId]?.campaignId;
      const base = createLibfxHarnessPlugin({
        runId,
        ...(campaignId ? { campaignId } : {}),
        scratchDir: join(scratchDir, sanitizeId(runId, "run")),
        fetch: opts.fetch,
        getModelSubscriptionCostWithApiPricing: () =>
          getPricingSettings().modelSubscriptionCostWithApiPricing,
        onLlmExchange: (exchange) => {
          llmExchangeStore.record(exchange);
          metricRollupWriter.recordLlmExchange({
            runId: exchange.runId,
            campaignId: exchange.campaignId ?? null,
            startedAtMs: exchange.startedAtMs,
            tokensIn: exchange.tokensIn,
            tokensOut: exchange.tokensOut,
            costUsd: exchange.costUsd ?? null,
            durationMs: exchange.durationMs,
          });
        },
        ...(forwardLiveEvents
          ? {
              onLiveEvent: (subj, ev) => {
                recordHarnessTraceEvent(runId, ev);
                return emitRawLive(subj, ev).catch(() => {});
              },
            }
          : {}),
      });
      return {
        ...base,
        openSession: (spec) =>
          base.openSession({
            ...spec,
            persistence: spec.persistence ?? createPgHarnessPersistence(sql, spec.sessionId),
          }),
      };
    };

    const runBootstrapCoordinator = async (runId: string, signal: AbortSignal): Promise<void> => {
      const [rec, srv] = [recordRef, server];
      if (!rec || !srv || signal.aborted || closed) return;
      const initialRun = rec.getState().runs[runId];
      if (initialRun?.status !== "bootstrapping") return;

      const harness = makeHarness(runId, false);
      await runTeacherBootstrap(
        {
          record: rec,
          pluginHost: realPluginHost ?? pluginHostProxy,
          harness,
          wall,
          worktrees,
          resolveModel: (req) =>
            resolveAttemptModel({
              run: rec.getState().runs[req.runId] ?? initialRun,
              role: req.role,
              laneId: req.laneId,
              specOverride: req.specOverride,
              harnessId: harness.id,
              providerStore,
              modelCache: srv.providerModelCache,
              authCoordinator: srv.providerAuthCoordinator,
              fetch: opts.fetch,
              skipUnmockedProbe: Boolean(opts.harness && !opts.fetch),
            }),
          scratchRoot: scratchDir,
          getCampaignYaml: async (campaignId) => {
            const runSnap = rec.getState().runs[runId]?.campaignYaml;
            const [row] = await sql<{
              yaml: string;
              repo_url: string | null;
              git_credential_id: string | null;
            }>`
              SELECT yaml, repo_url, git_credential_id FROM thermite_campaigns WHERE campaign_id = ${campaignId}
            `;
            if (runSnap !== undefined) {
              return {
                yaml: runSnap,
                repoUrl: row?.repo_url ?? null,
                gitCredentialId: row?.git_credential_id ?? null,
              };
            }
            return row
              ? {
                  yaml: String(row.yaml ?? ""),
                  repoUrl: row.repo_url,
                  gitCredentialId: row.git_credential_id ?? null,
                }
              : null;
          },
          resolveRepoSource: async (campaignId, manifest, repoUrl, gitCredentialId) => {
            const liveRun = rec.getState().runs[runId] ?? initialRun;
            const cached = await resolveRepo(
              {
                campaign_id: campaignId,
                name: manifest.name,
                mode: manifest.mode,
                yaml: "",
                repo_url: repoUrl ?? null,
                git_credential_id: gitCredentialId ?? null,
              },
              manifest,
              liveRun.repoId,
              liveRun,
            );
            if (!cached) return null;
            const ref =
              cached.baseCommit ??
              (manifest.baseRef ? await resolveBaseCommitForRepo(cached, manifest) : undefined);
            return {
              repoId: cached.repoId,
              ...(ref ? { ref } : {}),
              gitCredentialId: cached.gitCredentialId ?? null,
            };
          },
          publishLive,
          logBuffer: bootstrapLogBuffer,
          logIngestWriter,
          now: () => clock.now(),
          kbToolsForRole,
          kbBriefForRole,
          getAgentExtensionApprovals,
          isOfflineMode,
        },
        runId,
        signal,
      );
    };

    const startBootstrapLoop = (runId: string) => {
      if (closed) return;
      const existing = bootstrapSlots.get(runId);
      if (existing && existing.state !== "idle") {
        if (existing.state === "draining") existing.restartAfterDrain = true;
        return;
      }
      const scope = rootScope.fork(`bootstrap:${runId}`);
      const slot: BootstrapSlot = {
        state: "running",
        scope,
        restartQueued: false,
        done: Promise.resolve(),
      };
      const done = runBootstrapCoordinator(runId, scope.signal)
        .catch((err) => {
          if (!scope.signal.aborted && !closed) {
            log(`run ${runId} bootstrap error: ${errMsg(err)}`);
          }
        })
        .finally(async () => {
          await scope.close("bootstrap_exit").catch(() => {});
          const cur = bootstrapSlots.get(runId);
          let shouldRestart = false;
          if (cur && cur.state !== "idle" && cur.scope === scope) {
            shouldRestart = cur.state === "draining" ? cur.restartAfterDrain : cur.restartQueued;
            bootstrapSlots.delete(runId);
          }
          if (
            !closed &&
            shouldRestart &&
            recordRef?.getState().runs[runId]?.status === "bootstrapping"
          ) {
            bootstrapLogBuffer.clear(runId);
            startBootstrapLoop(runId);
          }
        });
      slot.done = done;
      bootstrapSlots.set(runId, slot);
    };
    const stopBootstrapLoop = (runId: string, reason: string, restartAfterDrain = false) => {
      const existing = bootstrapSlots.get(runId);
      if (!existing || existing.state === "idle") return;
      if (existing.state === "draining") {
        existing.restartAfterDrain = restartAfterDrain;
        return;
      }
      bootstrapSlots.set(runId, {
        state: "draining",
        scope: existing.scope,
        restartAfterDrain,
        done: existing.done,
      });
      void existing.scope.close(reason);
    };

    const runCoordinator = async (runId: string, runScope: TaskScope): Promise<void> => {
      const signal = runScope.signal;
      const [rec, srv] = [recordRef, server];
      if (!rec || !srv || signal.aborted || closed) return;
      const initialRun = rec.getState().runs[runId];
      if (initialRun?.status !== "running") return;

      const [campaign] = await sql<CampaignRow>`
        SELECT campaign_id, name, mode, yaml, repo_url, git_credential_id
        FROM thermite_campaigns WHERE campaign_id = ${initialRun.campaignId}
      `;
      if (!campaign && initialRun.campaignYaml === undefined) {
        const summary = `Campaign "${initialRun.campaignId}" not found.`;
        publishLive(runId, { type: "control.blocked", reason: "missing_campaign", summary });
        await blockRun(runId, summary, "campaign", "missing_campaign");
        return;
      }
      const effectiveInitialYaml =
        initialRun.campaignYaml !== undefined
          ? initialRun.campaignYaml
          : String(campaign?.yaml ?? "");
      const parsed = parseCampaignYaml(effectiveInitialYaml);
      if (!parsed.valid || !parsed.manifest) {
        const summary = `Invalid thermite.yaml: ${parsed.errors.join("; ")}`;
        publishLive(runId, { type: "control.blocked", reason: "invalid_yaml", summary });
        await blockRun(runId, summary, "yaml", "invalid_yaml");
        return;
      }
      const epochManifest = parsed.manifest;
      let activeRevision = initialRun.campaignRevision ?? 0;
      let activeManifest = epochManifest;
      const inFlightLaneRevisions = new Map<string, number>();
      const syncActiveCampaignRevision = () => {
        if (inFlightLaneRevisions.size > 0) {
          activeRunRevisions.set(runId, Math.min(...inFlightLaneRevisions.values()));
        } else {
          activeRunRevisions.set(runId, activeRevision);
        }
      };
      syncActiveCampaignRevision();
      const coordinatorEpoch = initialRun.judgeEpoch ?? 1;
      const coordinatorDigest = initialRun.judgeContractDigest;
      const emitStartupStage = async (stage: RunStartupStage, detail?: string): Promise<void> => {
        if (signal.aborted || closed) return;
        await rec
          .dispatch({
            type: "run.startup_updated",
            runId,
            stage,
            epoch: coordinatorEpoch,
            ...(detail ? { detail } : {}),
          })
          .catch(() => {});
      };
      const refreshManifest = (curRun: RunState): CampaignManifest | null => {
        const curRev = curRun.campaignRevision ?? 0;
        if (curRev !== activeRevision && curRun.campaignYaml !== undefined) {
          const reparsed = parseCampaignYaml(curRun.campaignYaml);
          if (!reparsed.valid || !reparsed.manifest) return null;
          activeRevision = curRev;
          activeManifest = reparsed.manifest;
          syncActiveCampaignRevision();
        }
        return activeManifest;
      };
      const getSystem1ConfigForRun = (r: RunState) => {
        if (!r.campaignYaml) return undefined;
        try {
          return parseCampaignYaml(r.campaignYaml).manifest?.judge?.system1;
        } catch {
          return undefined;
        }
      };

      const handleModelBlock = async (err: unknown, attemptId?: string): Promise<boolean> => {
        const d =
          isThermiteError(err) && err.details && typeof err.details === "object"
            ? (err.details as Record<string, unknown>)
            : null;
        const br = typeof d?.blockReason === "string" ? d.blockReason : "";
        const c = br ? null : classifyModelTurnError(err);
        const reason = br || c?.reason || "";
        if (!reason) return false;
        const tag = br ? String(d?.blockTag ?? "model") : (c?.tag ?? "model");
        const prov = d?.model as AttemptModelProvenance | undefined;
        const pn = prov?.providerName ?? prov?.providerKind ?? "the provider";
        const summary = br
          ? errMsg(err)
          : reason === "provider_auth"
            ? `Provider auth failed for ${pn} (${errMsg(err)}). Update credentials in Setup or switch providers, then resume.`
            : reason === "bad_request"
              ? `Request to ${prov?.modelId ?? "selected model"} was rejected by ${pn} (${errMsg(err)}). Check model settings or switch models, then resume.`
              : `Model ${prov?.modelId ?? "selected model"} was rejected by ${pn} (${errMsg(err)}). Switch to an available model to continue without restarting this run.`;
        const extra = { ...(attemptId && { attemptId }), ...(prov && { model: prov }) };
        if (reason === "provider_auth" && prov?.providerId) {
          await srv.providerAuthCoordinator
            ?.recordFailure(prov.providerId, err)
            .catch(() => undefined);
          srv.providerModelCache.invalidate(prov.providerId);
        }
        publishLive(runId, { type: "control.blocked", reason, ...extra, summary });
        await blockRun(runId, summary, tag, reason);
        return true;
      };

      if (!(await providerStore.listProviders()).some((p) => p.enabled)) {
        const summary =
          "No enabled model provider configured. Connect a provider in Setup, then resume this run.";
        publishLive(runId, { type: "control.blocked", reason: "no_provider", summary });
        await blockRun(runId, summary, "provider", "no_provider");
        return;
      }

      const harness = makeHarness(runId, true);

      const onTurnDone = (rid: string, lid?: string, turnSignal?: AbortSignal) => {
        clearSlotTurn(runSlots.get(rid), lid, turnSignal);
      };
      const resolveModel = (req: {
        runId: string;
        role: ModelRole;
        laneId?: string;
        specOverride?: ModelSpec;
      }) =>
        resolveAttemptModel({
          run: rec.getState().runs[req.runId] ?? initialRun,
          role: req.role,
          laneId: req.laneId,
          specOverride: req.specOverride,
          harnessId: harness.id,
          providerStore,
          modelCache: srv.providerModelCache,
          authCoordinator: srv.providerAuthCoordinator,
          fetch: opts.fetch,
          skipUnmockedProbe: Boolean(opts.harness && !opts.fetch),
        });
      const advisorRunner = createAdvisorRunner({
        harness,
        resolveModel,
        dispatch: (ev) => rec.dispatch(ev),
        now: () => clock.now(),
        runSignal: signal,
        publishLive,
        kbToolsForRole,
        kbBriefForRole,
        steering: steeringRegistry,
        pluginHost: realPluginHost ?? pluginHostProxy,
        getSystem1Config: getSystem1ConfigForRun,
        getAgentExtensionApprovals,
        isOfflineMode,
        getCampaignExtensions,
        ...makeAdvisorExtras(rec),
      });
      const onRecordAdvisor = async (input: RecordAdvisorHookInput) => {
        // Defense-in-depth: never write raw auditor evidence to worker-readable KB.
        if (input.role === "auditor") return;
        const curRun = rec.getState().runs[input.runId];
        if (!curRun) return;
        await kbBridge.recordAdvisorOutcome({
          collectionId: curRun.config.kb?.collectionId,
          campaignId: curRun.campaignId,
          runId: input.runId,
          role: input.role,
          targetId: input.targetId,
          finding: input.finding,
          directives: input.directives,
        });
      };
      const { readAttemptDiff, readAttemptLogs } = makeAttemptReadHelpers(rec);
      const onRecordResearch = async (input: RecordResearchHookInput) => {
        const curRun = rec.getState().runs[input.runId];
        if (!curRun) return;
        const collectionId = curRun.config.kb?.collectionId;
        const curEpoch = curRun.judgeEpoch ?? 1;
        for (const s of input.archived) {
          await kbBridge.recordResearchArtifact({
            collectionId,
            campaignId: curRun.campaignId,
            runId: input.runId,
            kind: "source",
            ref: `source:${s.sourceId}`,
            title: s.title || s.url,
            content: serializeArchivedSourceForKb(s),
            meta: {
              sourceId: s.sourceId,
              url: s.url,
              sha256: s.sha256,
              bytes: s.bytes,
              fetchedAt: s.fetchedAt,
              judgeEpoch: curEpoch,
              ...(s.contentType ? { contentType: s.contentType } : {}),
              ...(s.ext ? { ext: s.ext } : {}),
            },
          });
        }
        await kbBridge.recordResearchArtifact({
          collectionId,
          campaignId: curRun.campaignId,
          runId: input.runId,
          kind: "doc",
          ref: `report:${input.attemptId}`,
          title: `Research report: ${input.topic}`,
          content: input.report,
          outcome: input.verdict.outcome,
          meta: {
            attemptId: input.attemptId,
            topic: input.topic,
            verifiedCitations: input.verifiedCitations.length,
            archivedSources: input.archived.length,
          },
        });
      };
      const recordEngineAudit = async (entry: EngineAuditEntry) => {
        await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date(clock.now()).toISOString()},${entry.action},${entry.capability},${entry.principalId},${entry.principalKind},${entry.grantId ?? null},${entry.ok},${entry.errorCode ?? null},${JSON.stringify(entry.scope ?? {})}::jsonb)`;
      };
      const listAttemptArtifacts = async (rid: string, aid: string) => {
        const items = await srv.attemptArtifacts.listForAttempt(rid, aid);
        return items.map((item) => ({
          name: item.name,
          bytes: item.bytes,
          readText: async () => {
            const blob = await srv.attemptArtifacts.readForAttempt(rid, aid, item.name);
            return blob ? blob.data.toString("utf8") : "";
          },
        }));
      };
      const callJudgeGeneratorModel = createJudgeGeneratorModelCaller({
        harness: makeHarness(runId, false),
        modelConfig: resolveModel,
        campaignId: initialRun.campaignId,
        llmExchangeStore,
        now: () => clock.now(),
      });
      const engineHooks = {
        now: () => clock.now(),
        modelConfig: resolveModel,
        onAdvisor: advisorRunner.onAdvisor,
        kbToolsForRole,
        kbBriefForRole,
        onRecordAdvisor,
        onRecordResearch,
        readAttemptDiff,
        readAttemptLogs,
        recordAudit: recordEngineAudit,
        getAgentExtensionApprovals,
        isOfflineMode,
        getCampaignExtensions,
        listAttemptArtifacts,
        callJudgeGeneratorModel,
        runSignal: signal,
        getTurnSignal: (rid: string, lid?: string) => {
          const ac = registerSlotTurn(runSlots.get(rid), lid);
          const rsn = lid && ac ? laneResetAbort.get(`${rid}:${lid}`) : undefined;
          if (rsn && ac) ac.abort(rsn);
          return ac?.signal;
        },
        onTurnDone,
        steering: steeringRegistry,
        effectsManagedByRecord: true,
        awaitPendingAudit: (rid: string, aid: string) =>
          effectRouterRef ? effectRouterRef.awaitPendingAudit(rid, aid) : Promise.resolve(),
        awaitPendingAdvisor: (
          rid: string,
          role: "teacher" | "auditor" | "reviewer",
          tid: string,
        ) =>
          effectRouterRef ? effectRouterRef.awaitPendingAdvisor(rid, role, tid) : Promise.resolve(),
        pendingJudgeWaits: sharedPendingJudgeWaits,
      };

      let needsCoordinatorRestart = false;
      const epochModeReqs = resolveModeRuntimeRequirements(
        epochManifest.mode,
        realPluginHost?.campaigns.get(epochManifest.mode),
      );
      if (epochModeReqs.devicePolicy === "none") {
        const engine = createCampaignEngine({
          record: rec,
          pluginHost: pluginHostProxy,
          harness,
          wall,
          worktrees,
          runJob: async () => ({ outcome: "ok" }),
          ...engineHooks,
          scratchRoot: scratchDir,
        });
        publishLive(runId, { type: "control.started", mode: "research" });
        const pendingResBase = rec.getState().runs[runId]?.epochBaseline;
        const needsResBase = Boolean(
          pendingResBase &&
            (pendingResBase.status === "pending" || pendingResBase.status === "failed") &&
            pendingResBase.judgeEpoch === coordinatorEpoch,
        );
        const epochSeeds = getOrCreateResearchEpochEntry(
          runId,
          coordinatorEpoch,
          coordinatorDigest,
        );
        if (!epochSeeds.seedsHydrated) {
          if ((activeManifest.seeds?.length ?? 0) > 0 || needsResBase) {
            await emitStartupStage(
              "running_baseline",
              `Archiving ${activeManifest.seeds?.length ?? 0} research seed source(s).`,
            );
          }
          try {
            const persisted = await hydrateArchivedResearchSourcesFromKb(runId, coordinatorEpoch);
            for (const ps of persisted) {
              if (
                epochSeeds.archived.length < MAX_ARCHIVED_SOURCES_PER_RUN &&
                !epochSeeds.archived.some((existing) => existing.sourceId === ps.sourceId)
              ) {
                epochSeeds.archived.push(ps);
              }
            }
            const alreadyArchivedUrls = new Set(epochSeeds.archived.map((s) => s.url));
            const missingSeeds = (activeManifest.seeds ?? []).filter(
              (u) => !alreadyArchivedUrls.has(u),
            );
            const fetched =
              missingSeeds.length > 0
                ? await fetchAndArchiveSeeds(missingSeeds, {
                    ...(opts.fetch ? { fetch: opts.fetch } : {}),
                    ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
                    signal,
                    now: () => clock.now(),
                  })
                : { archived: [] as ArchivedSource[], blocked: [] as BlockedSeed[] };
            const curRunForPersist = rec.getState().runs[runId] ?? initialRun;
            for (const s of fetched.archived) {
              if (
                epochSeeds.archived.length < MAX_ARCHIVED_SOURCES_PER_RUN &&
                !epochSeeds.archived.some((existing) => existing.sourceId === s.sourceId)
              ) {
                epochSeeds.archived.push(s);
              }
              await persistArchivedResearchSource(curRunForPersist, s, coordinatorEpoch, "seed");
            }
            const finalArchivedUrls = new Set(epochSeeds.archived.map((s) => s.url));
            epochSeeds.blocked = fetched.blocked.filter((b) => !finalArchivedUrls.has(b.url));
            hydrateResearchCitationsFromState(curRunForPersist, epochSeeds);
            epochSeeds.seedsHydrated = true;
            if (needsResBase && pendingResBase) {
              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef: pendingResBase.baseCommitRef || "HEAD",
                status: "measured",
                ...(coordinatorDigest ? { judgeDigest: coordinatorDigest } : {}),
                metrics: {
                  sourcesArchived: epochSeeds.archived.length,
                  sourcesBlocked: epochSeeds.blocked.length,
                },
                detail: `Re-archived ${epochSeeds.archived.length} seed(s) (${epochSeeds.blocked.length} blocked)`,
              });
            }
          } catch (err) {
            if (needsResBase && pendingResBase) {
              const detail = `Research epoch baseline failed: ${errMsg(err)}`;
              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef: pendingResBase.baseCommitRef || "HEAD",
                status: "failed",
                ...(coordinatorDigest ? { judgeDigest: coordinatorDigest } : {}),
                detail,
              });
              publishLive(runId, {
                type: "control.blocked",
                reason: "epoch_baseline_failed",
                summary: detail,
              });
              await blockRun(runId, detail, "epoch_baseline", "epoch_baseline_failed");
              return;
            }
            if (!signal.aborted && !closed) throw err;
            return;
          }
        } else if (needsResBase && pendingResBase) {
          await rec.dispatch({
            type: "run.epoch_baseline_recorded",
            runId,
            judgeEpoch: coordinatorEpoch,
            campaignRevision: activeRevision,
            baseCommitRef: pendingResBase.baseCommitRef || "HEAD",
            status: "measured",
            ...(coordinatorDigest ? { judgeDigest: coordinatorDigest } : {}),
            metrics: {
              sourcesArchived: epochSeeds.archived.length,
              sourcesBlocked: epochSeeds.blocked.length,
            },
            detail: `Re-archived ${epochSeeds.archived.length} seed(s) (${epochSeeds.blocked.length} blocked)`,
          });
        }

        const fallbackResStartedAt = initialRun.startedAt ?? clock.now();
        let resSpendUntrackedWarned = false;
        const checkResearchBudget = async (): Promise<
          "max_spend_reached" | "max_duration_reached" | null
        > => {
          const cur = rec.getState().runs[runId];
          if (!cur) return null;
          const maxSpendUsd = cur.config.caps?.maxSpendUsd;
          if (maxSpendUsd !== undefined) {
            const u = cur.usage;
            if (u && u.costUsd !== null && u.costUsd >= maxSpendUsd) return "max_spend_reached";
            if (u && u.calls > 0 && u.costUsd === null && !resSpendUntrackedWarned) {
              resSpendUntrackedWarned = true;
              publishLive(runId, {
                type: "control.spend_untracked_warning",
                maxSpendUsd,
                calls: u.calls,
                summary: `Run has maxSpendUsd=$${maxSpendUsd} configured, but provider usage has no costUsd pricing.`,
              });
            }
          }
          const maxDurationMs = cur.config.caps?.maxDurationMs;
          if (
            maxDurationMs !== undefined &&
            clock.now() - (cur.startedAt ?? fallbackResStartedAt) >= maxDurationMs
          ) {
            return "max_duration_reached";
          }
          return null;
        };

        if (activeManifest.repo?.trim() || campaign?.repo_url?.trim()) {
          await emitStartupStage(
            "mirroring_repo",
            "Preparing optional research repository mirror.",
          );
        }
        const researchRepo = await resolveRepo(
          campaign,
          activeManifest,
          initialRun.repoId,
          initialRun,
        ).catch(() => null);
        const computeDesiredResearchTopology = (
          r: RunState,
          mf: CampaignManifest,
        ): LaneTopologyEntry[] => {
          if (r.researchProgressClock?.wrapUpRequestedAt !== undefined) {
            return [];
          }
          const planned = planResearchLanes(mf, r.config, r.researchQuestions);
          const explicit = r.config.parallelism?.workerLanes ?? mf.parallelism?.workerLanes;
          const desiredCount = Math.max(
            1,
            Math.min(
              64,
              explicit ?? Math.min(Math.max(1, planned.length), opts.maxResearchConcurrency ?? 4),
            ),
          );
          return Array.from({ length: desiredCount }, (_, idx) => ({
            laneId: planned[idx]?.laneId ?? `hyp-${idx + 1}`,
          }));
        };
        const laneHandles = new Map<string, LaneHandle>();
        const claimedHypotheses = new Set<string>();
        const laneErrors: unknown[] = [];
        let budgetReason: "max_spend_reached" | "max_duration_reached" | null = null;
        let wakeResearch: (() => void) | null = null;
        const notifyResearch = () => {
          const fn = wakeResearch;
          wakeResearch = null;
          fn?.();
        };
        const waitForResearchWake = (ms: number, sig: AbortSignal): Promise<void> =>
          new Promise<void>((res) => {
            if (sig.aborted || closed) {
              res();
              return;
            }
            const done = () => {
              clearTimeout(timer);
              sig.removeEventListener("abort", done);
              if (wakeResearch === done) wakeResearch = null;
              res();
            };
            const timer = setTimeout(done, Math.max(20, ms));
            wakeResearch = done;
            sig.addEventListener("abort", done, { once: true });
          });

        const getPendingResearchLanes = (r: RunState, mf: CampaignManifest) => {
          const planned = planResearchLanes(mf, r.config, r.researchQuestions);
          const qById = new Map((r.researchQuestions ?? []).map((q) => [q.id, q]));
          const defaultTarget = r.researchTargetGrade ?? mf.research?.targetGrade ?? "solid";
          return planned.filter((lane) => {
            const h = r.hypotheses[lane.hypothesisId];
            if (h?.status === "stalled" || h?.status === "settled") return false;
            const qSpec = lane.questionId ? qById.get(lane.questionId) : undefined;
            if (qSpec?.grade) {
              const target = qSpec.targetGrade ?? defaultTarget;
              const rank: Record<string, number> = {
                unanswered: 0,
                minimal: 1,
                solid: 2,
                thorough: 3,
                verified: 4,
              };
              if ((rank[qSpec.grade] ?? 0) >= (rank[target] ?? 2)) return false;
            }
            return true;
          });
        };

        const runResearchWorkerLane = async (
          laneId: string,
          handle: LaneHandle,
          laneScope: TaskScope,
        ) => {
          const laneSignal = laneScope.signal;
          const laneNumMatch = /(\d+)$/.exec(laneId);
          const preferredIdx = laneNumMatch ? Math.max(0, Number(laneNumMatch[1]) - 1) : 0;
          while (!handle.draining && !laneSignal.aborted && !signal.aborted && !closed) {
            const curRun = rec.getState().runs[runId];
            if (curRun?.status !== "running") break;
            if (curRun.researchProgressClock?.wrapUpRequestedAt !== undefined) break;
            if (
              (curRun.judgeEpoch ?? 1) !== coordinatorEpoch ||
              (coordinatorDigest !== undefined &&
                curRun.judgeContractDigest !== undefined &&
                curRun.judgeContractDigest !== coordinatorDigest)
            ) {
              needsCoordinatorRestart = true;
              break;
            }
            const curManifest = refreshManifest(curRun) ?? activeManifest;
            const bReason = await checkResearchBudget();
            if (bReason) {
              budgetReason = bReason;
              break;
            }
            const pendingLanes = getPendingResearchLanes(curRun, curManifest);
            if (pendingLanes.length === 0) break;
            const allPlanned = planResearchLanes(
              curManifest,
              curRun.config,
              curRun.researchQuestions,
            );
            const exactLane = allPlanned.find((l) => l.laneId === laneId);
            const preferredLane = exactLane ?? allPlanned[preferredIdx];
            const picked =
              (preferredLane &&
              pendingLanes.some((l) => l.hypothesisId === preferredLane.hypothesisId) &&
              !claimedHypotheses.has(preferredLane.hypothesisId)
                ? preferredLane
                : undefined) ?? pendingLanes.find((l) => !claimedHypotheses.has(l.hypothesisId));
            if (!picked) {
              await waitForResearchWake(opts.trialPollMs ?? 150, laneSignal);
              continue;
            }
            claimedHypotheses.add(picked.hypothesisId);
            try {
              const curTopic = curManifest.objective ?? curManifest.topic ?? curManifest.name;
              const specOverride =
                picked.modelKey && picked.modelKey !== picked.laneId
                  ? curRun.config.models?.lanes?.[picked.modelKey]
                  : undefined;
              await engine.runResearchLane({
                runId,
                topic: curTopic,
                lane: picked,
                archived: epochSeeds.archived,
                archiveSource: (source, origin) =>
                  admitArchivedResearchSource(rec.getState().runs[runId] ?? curRun, source, origin),
                instructions: `Research "${curTopic}" using archived sources and record verbatim citations.`,
                allowAgentProposedQuestions: curManifest.research?.allowAgentProposedQuestions,
                runSignal: laneSignal,
                campaignRevision: activeRevision,
                judgeEpoch: coordinatorEpoch,
                judgeDigest: coordinatorDigest,
                ...(specOverride ? { specOverride } : {}),
                onCitation: (citation, hypothesisId) => {
                  epochSeeds.citations.push(citation);
                  const list = epochSeeds.citationsByHypothesis.get(hypothesisId) ?? [];
                  list.push(citation);
                  epochSeeds.citationsByHypothesis.set(hypothesisId, list);
                },
                shouldStop: async () => {
                  if (handle.draining || laneSignal.aborted || signal.aborted || closed)
                    return true;
                  const rNow = rec.getState().runs[runId];
                  if (rNow?.status !== "running") return true;
                  if (rNow.researchProgressClock?.wrapUpRequestedAt !== undefined) return true;
                  if ((rNow.judgeEpoch ?? 1) !== coordinatorEpoch) return true;
                  const br = await checkResearchBudget();
                  if (br) {
                    budgetReason = br;
                    return true;
                  }
                  return false;
                },
              });
            } catch (err) {
              if (!handle.draining && !laneSignal.aborted && !signal.aborted && !closed) {
                laneErrors.push(err);
                break;
              }
            } finally {
              claimedHypotheses.delete(picked.hypothesisId);
              notifyResearch();
            }
          }
        };

        const spawnResearchLane = (
          laneId: string,
          preferredMachineId?: string,
          poolId?: string,
        ): boolean => {
          if (runScope.closed || signal.aborted || closed) return false;
          const existing = laneHandles.get(laneId);
          if (existing) {
            if (existing.draining) {
              existing.draining = false;
              existing.preferredMachineId = preferredMachineId;
              existing.poolId = poolId;
              notifyResearch();
              return true;
            }
            return false;
          }
          const curRun = rec.getState().runs[runId];
          if (curRun?.status !== "running" || curRun.lanes[laneId]?.status === "paused") {
            return false;
          }
          const laneScope = runScope.fork(`research:${laneId}`);
          const handle: LaneHandle = {
            laneId,
            ...(preferredMachineId ? { preferredMachineId } : {}),
            ...(poolId ? { poolId } : {}),
            draining: false,
            laneScope,
            done: Promise.resolve(),
          };
          laneHandles.set(laneId, handle);
          handle.done = runResearchWorkerLane(laneId, handle, laneScope).finally(async () => {
            clearSlotTurn(runSlots.get(runId), laneId);
            if (laneHandles.get(laneId) === handle) laneHandles.delete(laneId);
            await laneScope.close("research_lane_exit").catch(() => {});
            notifyResearch();
          });
          return true;
        };

        const initialResearchTopology = computeDesiredResearchTopology(initialRun, activeManifest);
        const reconcileResearchTopology = (
          nextRun: RunState,
          applyMode: ModelApplyMode = "next_attempt",
        ) => {
          if (runScope.closed || signal.aborted || closed || nextRun.status !== "running") return;
          const curMf = refreshManifest(nextRun) ?? activeManifest;
          const nextTopo = computeDesiredResearchTopology(nextRun, curMf);
          const curSlotRef = runSlots.get(runId);
          if (curSlotRef && curSlotRef.state === "running" && curSlotRef.runScope === runScope) {
            curSlotRef.topology = nextTopo;
          }
          const desiredById = new Map(nextTopo.map((e) => [e.laneId, e]));
          for (const [lid, handle] of laneHandles) {
            const desired = desiredById.get(lid);
            if (desired) {
              handle.draining = false;
              handle.preferredMachineId = desired.preferredMachineId;
              handle.poolId = desired.poolId;
            } else {
              handle.draining = true;
              if (applyMode === "apply_now") {
                handle.activeTurn?.abort("lane_removed");
                void handle.laneScope.close("lane_removed").catch(() => {});
              }
            }
          }
          for (const entry of nextTopo) {
            if (!laneHandles.has(entry.laneId)) {
              spawnResearchLane(entry.laneId, entry.preferredMachineId, entry.poolId);
            }
          }
          notifyResearch();
        };

        await emitStartupStage("ready");
        if (signal.aborted || closed) return;
        const curResSlot = runSlots.get(runId);
        const pendingResReconcile =
          curResSlot && curResSlot.state === "preparing" && curResSlot.runScope === runScope
            ? curResSlot.pendingReconcile
            : undefined;
        if (curResSlot && curResSlot.state === "preparing" && curResSlot.runScope === runScope) {
          runSlots.set(runId, {
            state: "running",
            epoch: coordinatorEpoch,
            runScope,
            lanes: laneHandles,
            fallbackTurns: curResSlot.fallbackTurns,
            topology: initialResearchTopology,
            spawnLane: spawnResearchLane,
            reconcileTopology: reconcileResearchTopology,
            restartQueued: curResSlot.restartQueued,
            done: curResSlot.done,
          });
        }

        try {
          for (const entry of initialResearchTopology) {
            spawnResearchLane(entry.laneId, entry.preferredMachineId, entry.poolId);
          }
          if (pendingResReconcile) {
            reconcileResearchTopology(
              rec.getState().runs[runId] ?? initialRun,
              pendingResReconcile.applyMode,
            );
          }

          while (!signal.aborted && !closed) {
            if (laneHandles.size > 0) {
              await Promise.allSettled([...laneHandles.values()].map((h) => h.done));
            }
            if (signal.aborted || closed) return;
            if (laneErrors.length > 0) {
              const firstErr = laneErrors[0];
              if (!(await handleModelBlock(firstErr))) {
                const detail = `Research lane error: ${errMsg(firstErr)}`;
                publishLive(runId, {
                  type: "control.blocked",
                  reason: "research_lane_error",
                  summary: detail,
                });
                await blockRun(runId, detail, "research_error", "research_lane_error");
              }
              return;
            }
            if (needsCoordinatorRestart || budgetReason) break;
            const curRun = rec.getState().runs[runId];
            if (curRun?.status !== "running") return;
            if (curRun.researchProgressClock?.wrapUpRequestedAt !== undefined) break;
            const curMf = refreshManifest(curRun) ?? activeManifest;
            const bNow = await checkResearchBudget();
            if (bNow) {
              budgetReason = bNow;
              break;
            }
            const remaining = getPendingResearchLanes(curRun, curMf);
            if (remaining.length > 0) {
              reconcileResearchTopology(curRun, "next_attempt");
              if (laneHandles.size === 0) break;
              continue;
            }
            const minDur = curRun.researchProgressClock?.minDurationMs;
            if (minDur !== undefined && minDur > 0) {
              const wrapEval = canWrapUpResearch(rec.getState(), curRun, clock.now());
              if (
                !wrapEval.canWrapUp &&
                curRun.researchProgressClock?.wrapUpRequestedAt === undefined
              ) {
                await waitForResearchWake(
                  Math.min(opts.trialPollMs ?? 200, Math.max(50, wrapEval.minDurationRemainingMs)),
                  signal,
                );
                continue;
              }
            }
            break;
          }

          if (signal.aborted || closed || needsCoordinatorRestart) return;
          if (budgetReason) {
            if (rec.getState().runs[runId]?.status === "running") {
              await rec.dispatch({
                type: "run.status_changed",
                runId,
                status: "completed",
                reason: budgetReason,
                actor: CONTROL_ACTOR,
              });
            }
            return;
          }

          const postRun = rec.getState().runs[runId];
          if (postRun?.status !== "running") return;
          const postMf = refreshManifest(postRun) ?? activeManifest;
          const allPostLanes = planResearchLanes(postMf, postRun.config, postRun.researchQuestions);
          const anyStalled =
            postRun.researchProgressClock?.wrapUpRequestedAt === undefined &&
            allPostLanes.some((l) => postRun.hypotheses[l.hypothesisId]?.status === "stalled");
          if (anyStalled) {
            // Stay running while open research_oscillation Need(s) await owner resume or dismiss.
            return;
          }

          const synthQuestions = postRun.researchQuestions?.length
            ? postRun.researchQuestions
            : normalizeManifestResearchQuestions(postMf);
          const synthTopic = postMf.objective ?? postMf.topic ?? postMf.name;
          hydrateResearchCitationsFromState(postRun, epochSeeds);
          const wrapUpReason = postRun.researchProgressClock?.wrapUpReason;
          const completionReason =
            wrapUpReason === "operator_requested"
              ? "operator_wrap_up"
              : wrapUpReason === "no_progress_cooldown"
                ? "no_progress_cooldown"
                : "research_completed";
          const draftHandoff = buildRunHandoffV1({
            run: postRun,
            state: rec.getState(),
            manifest: postMf,
            completedAt: clock.now(),
            completionReason,
          });
          const synthRes = await engine.runResearchSynthesis({
            runId,
            topic: synthTopic,
            ...(postMf.thesis ? { thesis: postMf.thesis } : {}),
            questions: synthQuestions.length ? synthQuestions : [synthTopic],
            archived: epochSeeds.archived,
            blocked: epochSeeds.blocked,
            citations: epochSeeds.citations,
            archiveSource: (source, origin) =>
              admitArchivedResearchSource(rec.getState().runs[runId] ?? postRun, source, origin),
            runSignal: signal,
            campaignRevision: activeRevision,
            judgeEpoch: coordinatorEpoch,
            judgeDigest: coordinatorDigest,
            handoff: draftHandoff,
            ...(researchRepo
              ? {
                  commitFilesToRunRepo: async (
                    files: Readonly<Record<string, string>>,
                    message: string,
                  ) => {
                    const sha = await commitFilesToRunRepo(
                      runId,
                      researchRepo.repoId,
                      researchRepo.bareRepoPath,
                      files,
                      message,
                    );
                    handoffWrittenRuns.add(runId);
                    return sha;
                  },
                }
              : {}),
          });
          if (synthRes.abortedBySwitch || signal.aborted || closed) return;
          publishLive(runId, {
            type: "control.completed",
            mode: "research",
            verdict: synthRes.verdict?.outcome ?? "fail",
            ...(synthRes.commitRef ? { gitCommitRef: synthRes.commitRef } : {}),
          });
          clearResearchEpochCache(runId);
          if (!signal.aborted && rec.getState().runs[runId]?.status === "running") {
            await rec.dispatch({
              type: "run.status_changed",
              runId,
              status: "completed",
              reason: completionReason,
              actor: CONTROL_ACTOR,
            });
          }
        } catch (err) {
          if (!signal.aborted && !closed && !(await handleModelBlock(err))) {
            const detail = `Research synthesis error: ${errMsg(err)}`;
            publishLive(runId, {
              type: "control.blocked",
              reason: "research_error",
              summary: detail,
            });
            await blockRun(runId, detail, "research_error", "research_error");
          }
        } finally {
          onTurnDone(runId);
          if (needsCoordinatorRestart && !signal.aborted && !closed) {
            const cur = runSlots.get(runId);
            if (cur && cur.state === "running" && cur.runScope === runScope) {
              cur.restartQueued = true;
            }
          }
        }
        return;
      }

      const initialPools =
        initialRun.config.resources?.pools ?? epochManifest.resources?.pools ?? [];
      const judgePreferredMid = initialPools.length
        ? resolvePoolPrecedence(initialPools, { role: "judge" }).find((p) => p.machineId)?.machineId
        : undefined;
      await emitStartupStage(
        "waiting_machine",
        `Waiting for an eligible ${epochManifest.device} machine.`,
      );
      const machine = await waitForMachineDuringBootGrace(
        epochManifest.device,
        initialRun.config.resources,
        runId,
        judgePreferredMid,
        signal,
      );
      if (signal.aborted || closed) return;
      if (!machine) {
        const summary = explainNoMachine(
          rec.getState(),
          epochManifest.device,
          initialRun.config.resources,
          false,
          runId,
        );
        publishLive(runId, {
          type: "control.blocked",
          reason: "no_machine",
          device: epochManifest.device,
          summary,
        });
        await blockRunNoMachine(runId, epochManifest.device, initialRun.config.resources, summary);
        return;
      }
      await emitStartupStage(
        "mirroring_repo",
        "Mirroring repository and sealing read-only Judge snapshot.",
      );
      const repo = await resolveRepo(campaign, epochManifest, initialRun.repoId, initialRun);
      if (!repo) {
        const summary = `No repository configured or mirrored for campaign "${epochManifest.name}".`;
        publishLive(runId, { type: "control.blocked", reason: "no_repo", summary });
        await blockRun(runId, summary, "repo", "no_repo");
        return;
      }

      const startupBaseRef = await resolveBaseCommitForRepo(
        repo,
        epochManifest,
        resolvePinnedEpochBaseCommitRef(initialRun),
      );
      const matmulJudge =
        repo.repoId === "matmul-cpu" ||
        initialRun.repoId === "matmul-cpu" ||
        (!initialRun.repoId && epochManifest.name === "matmul-cpu");
      const snapshot = await createJudgeSnapshot(epochManifest, {
        snapshotRoot: snapshotsDir,
        repoBarePath: repo.bareRepoPath,
        repoRef: startupBaseRef,
        ...(matmulJudge ? { judgeFiles: MATMUL_CPU_JUDGE_FILES } : {}),
        forbiddenRoots: [worktreesDir],
      });
      const hiddenCfg = epochManifest.judge?.hidden;
      let hiddenRepoMirrored: { repoId: string; commitRef: string; mountAt?: string } | null = null;
      if (hiddenCfg?.repo?.url) {
        await assertSafeLocalRepoUrl(hiddenCfg.repo.url);
        const hRepoId = hiddenMirrorRepoId(runId);
        await worktrees.ensureBareMirror(hRepoId, hiddenCfg.repo.url, {
          gitCredentialId: hiddenCfg.repo.credentialId ?? null,
        });
        const hSha = await worktrees.resolveCommitSha(hRepoId, hiddenCfg.repo.ref ?? "HEAD");
        if (!hSha) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Hidden judge repository ref "${hiddenCfg.repo.ref ?? "HEAD"}" could not be resolved.`,
          );
        }
        hiddenRepoMirrored = {
          repoId: hRepoId,
          commitRef: hSha,
          ...(hiddenCfg.repo.mountAt ? { mountAt: hiddenCfg.repo.mountAt } : {}),
        };
      }

      const inFlightJudges = new Set<Promise<void>>();
      let lastWarmJudgeMachineId: string | undefined;
      let exitingLanesLoop = false;
      try {
        const jobEpoch = randomBytes(3).toString("hex");
        const scopeJobId = (id: string) => (id.startsWith("job:") ? `${id}_${jobEpoch}` : id);
        const scopedRecord: ControlRecord = {
          sql: rec.sql,
          getState: () => rec.getState(),
          listEvents: (sinceSeq) => rec.listEvents(sinceSeq),
          async dispatch(ev) {
            if (ev.type === "job.dispatched") {
              const scopedId = scopeJobId(ev.jobId);
              const stBefore = rec.getState();
              const tm = stBefore.machines[ev.machineId];
              const r = stBefore.runs[ev.runId];
              let dispatchEv = { ...ev, jobId: scopedId };
              const runPoolsForLease =
                r?.config.resources?.pools ?? activeManifest.resources?.pools ?? [];
              const leasePoolDef =
                ev.resourceLease?.poolId !== undefined
                  ? runPoolsForLease.find((p) => p.poolId === ev.resourceLease?.poolId)
                  : undefined;
              const leaseMismatchedMachine = Boolean(
                tm && leasePoolDef?.machineId && leasePoolDef.machineId !== tm.machineId,
              );
              if (
                tm &&
                r &&
                (!ev.resourceLease ||
                  leaseMismatchedMachine ||
                  (ev.resourceLease.cpusetCpus === undefined &&
                    isPoolCpuPinnedForLease(r, activeManifest, tm, ev.resourceLease)))
              ) {
                const effRole =
                  ev.cleanRoom === true || ev.executionRole === "clean_room"
                    ? "clean_room"
                    : (ev.executionRole ??
                      (ev.kind === "worker_preview" ? "worker_preview" : "judge"));
                const built = buildJobResourceLeaseResult({
                  run: r,
                  manifest: activeManifest,
                  machine: tm,
                  deviceIds: leaseMismatchedMachine ? [] : ev.deviceIds,
                  executionRole: effRole,
                  laneId: ev.laneId,
                  ...(!leaseMismatchedMachine && ev.resourceLease?.poolId
                    ? { poolId: ev.resourceLease.poolId }
                    : {}),
                  state: stBefore,
                  externalLeases: realPluginHost?.getExternalMachineLeases(ev.machineId),
                });
                if (!built.ok) {
                  return { state: stBefore, effects: [] };
                }
                const mergedLease: ResourceLease =
                  ev.resourceLease && !leaseMismatchedMachine
                    ? {
                        ...ev.resourceLease,
                        ...(built.lease.cpusetCpus !== undefined
                          ? { cpusetCpus: built.lease.cpusetCpus }
                          : {}),
                        ...(built.lease.cpuSmtExclusive !== undefined
                          ? { cpuSmtExclusive: built.lease.cpuSmtExclusive }
                          : {}),
                        ...(ev.resourceLease.cpuCores === undefined &&
                        built.lease.cpuCores !== undefined
                          ? { cpuCores: built.lease.cpuCores }
                          : {}),
                        ...(ev.resourceLease.gpuMilliShare === 0 &&
                        built.lease.cpusetCpus !== undefined
                          ? { exclusive: false }
                          : {}),
                      }
                    : built.lease;
                dispatchEv = {
                  ...dispatchEv,
                  resourceLease: mergedLease,
                  ...(mergedLease.deviceIds?.length
                    ? { deviceIds: [...mergedLease.deviceIds] }
                    : {}),
                };
              }
              if (
                dispatchEv.kind !== "worker_preview" &&
                dispatchEv.executionRole !== "worker_preview" &&
                dispatchEv.executionRole !== "prepare" &&
                dispatchEv.cleanRoom !== true &&
                dispatchEv.executionRole !== "clean_room"
              ) {
                lastWarmJudgeMachineId = dispatchEv.machineId;
              }
              coordinatorOwnedJobs.add(scopedId);
              try {
                return await rec.dispatch(dispatchEv);
              } finally {
                coordinatorOwnedJobs.delete(scopedId);
              }
            }
            if (ev.type === "job.finished") {
              return rec.dispatch({ ...ev, jobId: scopeJobId(ev.jobId) });
            }
            return rec.dispatch(ev);
          },
        };
        const runJob: JobRunner = async (
          job: JobSpec,
          ctx: JobRunContext,
        ): Promise<JobRunResult> => {
          if (signal.aborted || closed) return { outcome: "cancelled", passed: false };
          const jobId = scopeJobId(job.jobId);
          const curState = rec.getState();
          const targetMid = curState.jobs[jobId]?.machineId ?? machine.machineId;
          const targetMachine = curState.machines[targetMid] ?? machine;
          const { status: mStatus, wallPassed: mWallPassed, degraded: mDegraded } = targetMachine;
          if (!isMachineEligible(targetMachine)) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: mDegraded
                ? `Machine "${targetMid}" is degraded`
                : `Machine "${targetMid}" is ineligible (status=${mStatus}, wallPassed=${mWallPassed})`,
            };
          }
          const curRun = curState.runs[runId];
          const resources = curRun?.config.resources;
          const machineSlice =
            getAllocationForMachine(resources, targetMid) ??
            (getMachineAllocations(resources).length === 0 ? resources : undefined);
          const targetRes = extractMachineResources(targetMachine.devices);
          const runnerRamBytes =
            targetRes.ramBytes > 0
              ? targetRes.ramBytes
              : targetMachine.devices.find(
                  (d) => deviceMatchesPool(d, epochManifest.device) && d.memoryBytes,
                )?.memoryBytes;
          const hostLim = computeHostProportionalLimits({
            runnerRamBytes,
            overrides: activeManifest.limits,
          });
          let fallbackDeviceIds = job.deviceIds;
          if (
            !fallbackDeviceIds.length &&
            machineSlice &&
            "deviceIds" in machineSlice &&
            machineSlice.deviceIds?.length
          ) {
            const existing = new Set(targetMachine.devices.map((d) => d.id));
            const matched = machineSlice.deviceIds.filter((id) => existing.has(id));
            fallbackDeviceIds = matched.length > 0 ? matched : [...machineSlice.deviceIds];
          } else if (
            !fallbackDeviceIds.length &&
            machineSlice?.gpuCount &&
            machineSlice.gpuCount > 0
          ) {
            const gpus = getMatchingGpuDevices(targetMachine, epochManifest.device);
            const gpuIds = (
              machineSlice.gpuMemoryMb
                ? [...gpus].sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0))
                : gpus
            ).map((d) => d.id);
            if (gpuIds.length > 0) {
              fallbackDeviceIds = gpuIds.slice(0, machineSlice.gpuCount);
            }
          }
          const commitRef = ctx.commitRef ?? job.commitRef;
          const timeoutMs = opts.jobTimeoutMs ?? Math.max(1_000, job.deadlineAt - clock.now());
          const effExecRole =
            ctx.executionRole ??
            job.executionRole ??
            (job.kind === "worker_preview" ? "worker_preview" : "judge");
          const isCleanRoom =
            ctx.cleanRoom === true || job.cleanRoom === true || effExecRole === "clean_room";
          const targetExternalLeases = realPluginHost?.getExternalMachineLeases(targetMid);
          const stateJob = curState.jobs[jobId];
          const persistedOrSpecLease = stateJob?.resourceLease ?? job.resourceLease;
          let effectiveLease: ResourceLease;
          if (persistedOrSpecLease) {
            if (
              persistedOrSpecLease.cpusetCpus === undefined &&
              isPoolCpuPinnedForLease(curRun, activeManifest, targetMachine, persistedOrSpecLease)
            ) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: `CPU core pinning lease missing persisted cpusetCpus in ControlState for job "${jobId}" on machine "${targetMid}"`,
              };
            }
            effectiveLease = persistedOrSpecLease;
          } else {
            const built = buildJobResourceLeaseResult({
              run: curRun,
              manifest: activeManifest,
              machine: targetMachine,
              deviceIds: fallbackDeviceIds,
              executionRole: isCleanRoom ? "clean_room" : effExecRole,
              laneId: job.laneId,
              state: curState,
              externalLeases: targetExternalLeases,
              excludeJobId: jobId,
            });
            if (!built.ok) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: built.error,
              };
            }
            if (built.lease.cpusetCpus !== undefined && stateJob !== undefined) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: `CPU core pinning lease missing persisted cpusetCpus in ControlState for job "${jobId}" on machine "${targetMid}"`,
              };
            }
            effectiveLease = built.lease;
          }
          const admitCheck = canAdmitExcludingJob(
            curState,
            targetMachine,
            effectiveLease,
            jobId,
            targetExternalLeases,
          );
          if (!admitCheck.ok) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: `Admission denied for machine "${targetMid}": ${admitCheck.reason ?? "capacity_exceeded"}`,
            };
          }
          const finalLease: ResourceLease =
            effectiveLease.isolationMode === undefined && admitCheck.effectiveIsolationMode
              ? { ...effectiveLease, isolationMode: admitCheck.effectiveIsolationMode }
              : effectiveLease;
          const deviceIds = finalLease.deviceIds?.length
            ? [...finalLease.deviceIds]
            : fallbackDeviceIds;
          const effCpuCores = finalLease.cpuCores ?? machineSlice?.cpuCores;
          const limits: JobDispatchLimits = {
            memoryMb: finalLease.memoryMb ?? machineSlice?.memoryMb ?? hostLim.memoryMb,
            ...(effCpuCores !== undefined ? { cpuCores: effCpuCores } : {}),
            ...(machineSlice?.gpuCount !== undefined ? { gpuCount: machineSlice.gpuCount } : {}),
            ...(machineSlice?.gpuMemoryMb !== undefined
              ? { gpuMemoryMb: machineSlice.gpuMemoryMb }
              : {}),
            ...(epochManifest.runtime?.maxProcs !== undefined
              ? { maxProcs: epochManifest.runtime.maxProcs }
              : {}),
          };
          const epochBaseForPrepare = resolvePinnedEpochBaseCommitRef(curRun) || startupBaseRef;
          const hasMultiSteps = Boolean(ctx.steps?.length);
          const builtCmd = hasMultiSteps ? null : buildJobCommand(epochManifest, ctx, matmulJudge);
          const env: Record<string, string> = builtCmd
            ? builtCmd.env
            : {
                THERMITE_JOB_ROLE: ctx.role ?? "goal_check",
                ...(ctx.caseName ? { THERMITE_CASE: ctx.caseName } : {}),
              };
          let capturedOutput = "";
          let capturedBytes = 0;
          let capturedTruncated = false;
          const captureLimitBytes = 64 * 1024;
          const jobStartedAt = clock.now();
          const detachOnShutdown =
            job.evalContinuation !== undefined ||
            curState.jobs[jobId]?.evalContinuation !== undefined;
          const canSkipCpuPinDrain = () =>
            finalLease.gpuMilliShare === 0 &&
            finalLease.cpusetCpus !== undefined &&
            !hasUnpinnedCpuWorkloadOnMachine(
              rec.getState(),
              targetMid,
              jobId,
              realPluginHost?.getExternalMachineLeases(targetMid),
            );
          const skipDeviceDrainWait =
            isNonExclusiveFractionalLease(finalLease) || canSkipCpuPinDrain();
          const dispatched = await dispatchEnvelopedJob({
            job,
            jobId,
            runId,
            judgeEpoch: coordinatorEpoch,
            targetMachine,
            deviceIds,
            executionRole: effExecRole,
            isCleanRoom,
            includeHidden: ctx.includeHidden === true,
            finalLease,
            limits,
            timeoutMs,
            manifest: epochManifest,
            snapshot,
            repoId: repo.repoId,
            epochBaseCommitRef: epochBaseForPrepare,
            ...(commitRef ? { commitRef } : {}),
            hiddenRepoMirrored,
            ...(ctx.hiddenFiles ? { hiddenFiles: ctx.hiddenFiles } : {}),
            ...(builtCmd ? { command: builtCmd.command } : {}),
            ...(hasMultiSteps ? { steps: ctx.steps } : {}),
            env,
            signal,
            detachOnShutdown,
            keepTokensOnClose: () =>
              closed &&
              (job.evalContinuation !== undefined ||
                rec.getState().jobs[jobId]?.evalContinuation !== undefined),
            beforeDispatch: async () => {
              if (!skipDeviceDrainWait) {
                const drained = await waitForDevicesDrained(targetMid, deviceIds, signal);
                if (signal.aborted || closed) return false;
                if (!drained && effExecRole !== "worker_preview" && effExecRole !== "prepare") {
                  return {
                    ok: false as const,
                    outcome: "crash_infra" as const,
                    error: `Device(s) [${deviceIds.join(", ")}] on "${targetMid}" not drained before dispatch.`,
                  };
                }
              }
              return !signal.aborted && !closed;
            },
            subscribeLog: ctx.captureOutput
              ? (wireJobId) => {
                  capturedOutput = "";
                  capturedBytes = 0;
                  capturedTruncated = false;
                  return logIngestWriter.subscribe((frame) => {
                    if (frame.jobId !== wireJobId || !frame.message) return;
                    const chunkText = `${frame.message}\n`;
                    if (capturedBytes >= captureLimitBytes) {
                      capturedTruncated = true;
                      return;
                    }
                    const chunkBytes = Buffer.byteLength(chunkText, "utf8");
                    if (capturedBytes + chunkBytes <= captureLimitBytes) {
                      capturedOutput += chunkText;
                      capturedBytes += chunkBytes;
                    } else {
                      const remain = Math.max(0, captureLimitBytes - capturedBytes);
                      if (remain > 0) {
                        capturedOutput += Buffer.from(chunkText, "utf8")
                          .subarray(0, remain)
                          .toString("utf8")
                          .replace(/\uFFFD+$/, "");
                        capturedBytes = captureLimitBytes;
                      }
                      capturedTruncated = true;
                    }
                  });
                }
              : undefined,
          });
          if (!dispatched.ok) {
            return {
              outcome: dispatched.outcome,
              passed: false,
              ...(dispatched.error ? { error: dispatched.error } : {}),
            };
          }
          const r = dispatched.result;
          const jobDurationMs = Math.max(0, clock.now() - jobStartedAt);
          // Skip waitForDevicesDrained for non-exclusive fractional GPU jobs and disjoint CPU-pinned jobs (when no unpinned CPU workload is active).
          if (!isNonExclusiveFractionalLease(finalLease) && !canSkipCpuPinDrain()) {
            await waitForDevicesDrained(targetMid, deviceIds, signal);
          }
          const metrics = normalizeMetrics(r.metrics, epochManifest.score?.metric ?? "time_s");
          const error = sanitizeJobError(r.error);
          const stepResults = sanitizeJobStepResults(r.stepResults);
          const runNowForPrep = rec.getState().runs[runId];
          const prepNow = runNowForPrep?.runtimePrepare;
          const isStartupPrepOrBaselineJob =
            job.laneId === "prepare-runtime" ||
            job.laneId === "epoch-baseline" ||
            effExecRole === "prepare" ||
            effExecRole === "baseline";
          const isRunInitializingForPrep =
            (runNowForPrep?.startup !== undefined && runNowForPrep.startup.stage !== "ready") ||
            runNowForPrep?.pendingArtifactSync !== undefined;
          if (
            isActiveRuntimePrepareStatus(prepNow?.status) &&
            isStartupPrepOrBaselineJob &&
            isRunInitializingForPrep
          ) {
            if (
              r.outcome === "ok" ||
              (r.runtimeImageDigest && r.outcome !== "crash_infra" && r.outcome !== "timeout")
            ) {
              await rec
                .dispatch({
                  type: "run.runtime_prepare_updated",
                  runId,
                  status: "ready",
                  stage: "ready",
                  machineId: targetMid,
                  judgeEpoch: coordinatorEpoch,
                  ...(r.runtimeImageDigest ? { imageDigest: r.runtimeImageDigest } : {}),
                  ...(r.runtimeCacheHit !== undefined ? { cacheHit: r.runtimeCacheHit } : {}),
                })
                .catch(() => {});
            } else if (r.outcome === "crash_infra" || r.outcome === "timeout") {
              const failedStage: RuntimePrepareStage =
                prepNow?.stage && prepNow.stage !== "ready"
                  ? prepNow.stage
                  : r.runtimeImageDigest
                    ? "verify_wall"
                    : "prepare_image";
              const resolvedDigest = r.runtimeImageDigest ?? prepNow?.imageDigest;
              const resolvedCacheHit = r.runtimeCacheHit ?? prepNow?.cacheHit;
              await rec
                .dispatch({
                  type: "run.runtime_prepare_updated",
                  runId,
                  status: "failed",
                  stage: failedStage,
                  machineId: targetMid,
                  judgeEpoch: coordinatorEpoch,
                  ...(prepNow?.image ? { image: prepNow.image } : {}),
                  ...(resolvedDigest ? { imageDigest: resolvedDigest } : {}),
                  ...(resolvedCacheHit !== undefined ? { cacheHit: resolvedCacheHit } : {}),
                  ...(prepNow?.storageTarget ? { storageTarget: prepNow.storageTarget } : {}),
                  ...(prepNow?.artifacts ? { artifacts: [...prepNow.artifacts] } : {}),
                  ...(error ? { detail: error } : {}),
                })
                .catch(() => {});
            }
          }
          return {
            outcome: r.outcome,
            ...(r.errorHash ? { errorHash: r.errorHash } : {}),
            ...(error ? { error } : {}),
            ...(metrics ? { metrics } : {}),
            ...(r.artifactsDigest ? { artifactsDigest: r.artifactsDigest } : {}),
            ...(r.runtimeImageDigest ? { runtimeImageDigest: r.runtimeImageDigest } : {}),
            ...(r.runtimeCacheHit !== undefined ? { runtimeCacheHit: r.runtimeCacheHit } : {}),
            ...(stepResults ? { stepResults } : {}),
            ...(typeof r.exitCode === "number" ? { exitCode: r.exitCode } : {}),
            durationMs: jobDurationMs,
            ...(ctx.captureOutput ? { output: capturedOutput, truncated: capturedTruncated } : {}),
            ...(r.uploadedArtifacts?.length ? { uploadedArtifacts: r.uploadedArtifacts } : {}),
            ...(r.artifactWarnings?.length ? { artifactWarnings: r.artifactWarnings } : {}),
            ...(r.hiddenFeedbackCategory
              ? { hiddenFeedbackCategory: r.hiddenFeedbackCategory }
              : {}),
            passed: r.outcome === "ok",
          };
        };

        const resolveJudgeCandidates = (req: {
          readonly runId: string;
          readonly laneId: string;
          readonly executionRole: "judge" | "clean_room";
          readonly cleanRoom?: boolean;
          readonly preferredMachineId?: string;
          readonly excludeJobId?: string;
        }) => {
          const stNow = rec.getState();
          const curR = stNow.runs[req.runId];
          const mf = activeManifest;
          const res = curR?.config.resources ?? mf.resources;
          const pools = res?.pools ?? [];
          const out: Array<{
            machineId: string;
            deviceIds: readonly string[];
            resourceLease?: ResourceLease;
            poolId?: string;
            warmCache?: boolean;
            activeJobsCount: number;
          }> = [];
          const seen = new Set<string>();
          const pushCand = (
            m: MachineState,
            pool: ResourcePoolEntry | undefined,
            builtLease: ResourceLease,
            fallbackDeviceIds: readonly string[],
          ) => {
            const devIds = builtLease.deviceIds?.length
              ? [...builtLease.deviceIds]
              : [...fallbackDeviceIds];
            const key = `${m.machineId}|${pool?.poolId ?? builtLease.poolId ?? ""}|${devIds.join(",")}`;
            if (seen.has(key)) return;
            seen.add(key);
            const activeCount = Object.values(stNow.jobs).filter(
              (j) =>
                j.machineId === m.machineId &&
                j.status !== "finished" &&
                j.jobId !== req.excludeJobId &&
                !j.jobId.startsWith("rejudge:"),
            ).length;
            out.push({
              machineId: m.machineId,
              deviceIds: devIds,
              resourceLease: builtLease,
              ...(pool?.poolId ? { poolId: pool.poolId } : {}),
              warmCache:
                req.cleanRoom !== true &&
                lastWarmJudgeMachineId !== undefined &&
                lastWarmJudgeMachineId === m.machineId,
              activeJobsCount: activeCount,
            });
          };
          const eligibleMachines = selectEligibleMachinesForRun(stNow, mf.device, res, req.runId);
          if (pools.length > 0) {
            const orderedPools = resolvePoolPrecedence(pools, { role: "judge" });
            const hasDedicatedJudge = orderedPools.some((p) => p.role === "judge");
            const candidatePools = hasDedicatedJudge
              ? orderedPools.filter((p) => p.role === "judge")
              : orderedPools;
            for (const pool of candidatePools) {
              const poolMachines = pool.machineId
                ? (() => {
                    const pm = stNow.machines[pool.machineId];
                    return pm && isMachineEligible(pm) && deviceMatches(pm, mf.device) ? [pm] : [];
                  })()
                : eligibleMachines;
              for (const m of poolMachines) {
                const slice =
                  getAllocationForMachine(res, m.machineId) ??
                  (getMachineAllocations(res).length === 0 ? res : undefined);
                const rawIds = resolveDeviceIdsForMachine(m, mf.device, slice);
                const built = buildJobResourceLeaseResult({
                  run: curR,
                  manifest: mf,
                  machine: m,
                  deviceIds: rawIds,
                  executionRole: req.executionRole,
                  laneId: req.laneId,
                  poolId: pool.poolId,
                  allocateCpuSet: false,
                });
                if (built.ok) pushCand(m, pool, built.lease, rawIds);
              }
            }
          } else {
            for (const m of eligibleMachines) {
              const slice =
                getAllocationForMachine(res, m.machineId) ??
                (getMachineAllocations(res).length === 0 ? res : undefined);
              const rawIds = resolveDeviceIdsForMachine(m, mf.device, slice);
              const built = buildJobResourceLeaseResult({
                run: curR,
                manifest: mf,
                machine: m,
                deviceIds: rawIds,
                executionRole: req.executionRole,
                laneId: req.laneId,
                allocateCpuSet: false,
              });
              if (built.ok) pushCand(m, undefined, built.lease, rawIds);
            }
          }
          out.sort((a, b) => {
            const ma = stNow.machines[a.machineId];
            const mb = stNow.machines[b.machineId];
            const isoDiff =
              Number(mb ? isContainerIsolatedMachine(mb) : false) -
              Number(ma ? isContainerIsolatedMachine(ma) : false);
            if (isoDiff !== 0) return isoDiff;
            const loadDiff = a.activeJobsCount - b.activeJobsCount;
            if (loadDiff !== 0) return loadDiff;
            if (req.preferredMachineId) {
              const prefDiff =
                (a.machineId === req.preferredMachineId ? 0 : 1) -
                (b.machineId === req.preferredMachineId ? 0 : 1);
              if (prefDiff !== 0) return prefDiff;
            }
            if (req.cleanRoom !== true) {
              const warmDiff = (a.warmCache ? 0 : 1) - (b.warmCache ? 0 : 1);
              if (warmDiff !== 0) return warmDiff;
            }
            const mDiff = a.machineId.localeCompare(b.machineId);
            if (mDiff !== 0) return mDiff;
            return (a.poolId ?? "").localeCompare(b.poolId ?? "");
          });
          return out.map(({ activeJobsCount: _drop, ...cand }) => cand);
        };

        const engine = createCampaignEngine({
          record: scopedRecord,
          pluginHost: pluginHostProxy,
          harness,
          wall,
          worktrees,
          runJob,
          resolveJudgeCandidates,
          ...engineHooks,
          scratchRoot: scratchDir,
        });
        publishLive(runId, {
          type: "control.started",
          mode: epochManifest.mode,
          machineId: machine.machineId,
          repoId: repo.repoId,
          judgeEpoch: coordinatorEpoch,
          campaignRevision: activeRevision,
        });

        // Upfront runtime/artifact staging across ALL fresh starts, bootstrap confirms,
        // Edit Run Config mount resyncs, and ALL campaign modes (including non-deterministic hill_climb).
        const curPrepRun = rec.getState().runs[runId];
        const pendingSync = curPrepRun?.pendingArtifactSync;
        const hasPendingSync = Boolean(pendingSync && pendingSync.judgeEpoch === coordinatorEpoch);
        const rtSpec = epochManifest.runtime;
        const nextMounts = rtSpec?.mounts ?? [];
        const hasMounts = nextMounts.length > 0;
        const hasImage = Boolean(rtSpec?.image?.trim());
        const hasDockerfile = Boolean(
          rtSpec?.dockerfile?.trim() || rtSpec?.dockerfileInline?.trim(),
        );
        const hasRuntimeContract = hasMounts || hasImage || hasDockerfile;
        const hasPriorEpochAttempts = Object.values(rec.getState().attempts).some(
          (a) => a.runId === runId && (a.judgeEpoch ?? 1) === coordinatorEpoch,
        );
        const prepAlreadyReadyForEpoch =
          curPrepRun?.runtimePrepare?.status === "ready" &&
          (curPrepRun.runtimePrepare.judgeEpoch === undefined ||
            curPrepRun.runtimePrepare.judgeEpoch === coordinatorEpoch);
        const isInStartup =
          curPrepRun?.startup !== undefined && curPrepRun.startup.stage !== "ready";
        const needsUpfrontPrepare =
          hasPendingSync ||
          (hasRuntimeContract &&
            !prepAlreadyReadyForEpoch &&
            (isInStartup || !hasPriorEpochAttempts));

        if (needsUpfrontPrepare) {
          if (hasPendingSync && pendingSync && !hasMounts) {
            await rec
              .dispatch({
                type: "run.runtime_prepare_updated",
                runId,
                status: "ready",
                stage: "ready",
                judgeEpoch: coordinatorEpoch,
                mountsDigest: pendingSync.mountsDigest,
                clearPendingArtifactSync: true,
                detail: "Removed runtime mounts cleared before epoch baseline.",
              })
              .catch(() => {});
          }
          if (hasMounts || ((hasImage || hasDockerfile) && !prepAlreadyReadyForEpoch)) {
            const syncResources =
              rec.getState().runs[runId]?.config.resources ?? epochManifest.resources;
            const pinnedAllocs = getMachineAllocations(syncResources);
            const stNow = rec.getState();
            const targetMachines: MachineState[] = [];
            const seenTargetIds = new Set<string>();
            const addTarget = (mid: string) => {
              if (seenTargetIds.has(mid)) return;
              const tm = stNow.machines[mid];
              if (tm && isMachineEligible(tm)) {
                seenTargetIds.add(mid);
                targetMachines.push(tm);
              }
            };
            if (hasPendingSync && pendingSync?.requiredMachineIds?.length) {
              for (const mid of pendingSync.requiredMachineIds) addTarget(mid);
            } else if (pinnedAllocs.length > 0) {
              for (const alloc of pinnedAllocs) addTarget(alloc.machineId);
            } else {
              // W3 (REQ-170): When pools/allocations are unpinned, prepare ALL eligible machines
              // so dynamic failover to any peer node never hits an unprepared runtime.
              for (const em of selectEligibleMachinesForRun(
                stNow,
                epochManifest.device,
                syncResources,
                runId,
              )) {
                addTarget(em.machineId);
              }
            }
            if (targetMachines.length === 0) targetMachines.push(machine);

            const prepStageDetail = hasPendingSync
              ? `Resyncing ${nextMounts.length} runtime mount(s) before Epoch ${coordinatorEpoch} baseline.`
              : hasMounts && (hasDockerfile || hasImage)
                ? `Staging ${nextMounts.length} runtime mount(s) and container runtime for Epoch ${coordinatorEpoch}.`
                : hasMounts
                  ? `Staging ${nextMounts.length} runtime mount(s) for Epoch ${coordinatorEpoch}.`
                  : hasDockerfile
                    ? `Building container runtime from Dockerfile for Epoch ${coordinatorEpoch}.`
                    : `Preparing container image ${rtSpec?.image?.trim() ?? ""} for Epoch ${coordinatorEpoch}.`;

            await emitStartupStage("preparing_runtime", prepStageDetail);

            const initialArtProgress = nextMounts.map((m) => ({
              artifact: m.artifact,
              ...(m.provider ? { provider: m.provider } : {}),
              stage: "pending" as const,
              ...(m.digest ? { digest: m.digest } : {}),
            }));
            await rec
              .dispatch({
                type: "run.runtime_prepare_updated",
                runId,
                status: "preparing",
                stage: hasMounts ? "prepare_artifacts" : "prepare_image",
                machineId: targetMachines[0]?.machineId ?? machine.machineId,
                judgeEpoch: coordinatorEpoch,
                ...(hasPendingSync && pendingSync?.mountsDigest
                  ? { mountsDigest: pendingSync.mountsDigest }
                  : {}),
                ...(rtSpec?.image ? { image: rtSpec.image } : {}),
                ...(hasMounts && targetMachines[0]?.runtimeCapabilities?.artifactStorage
                  ? { storageTarget: targetMachines[0].runtimeCapabilities.artifactStorage }
                  : {}),
                ...(hasMounts ? { artifacts: initialArtProgress } : {}),
                detail: prepStageDetail,
              })
              .catch(() => {});

            const syncCommitRef =
              resolvePinnedEpochBaseCommitRef(rec.getState().runs[runId] ?? initialRun) ||
              startupBaseRef;
            const basePrepareTimeoutMs =
              epochManifest.runtime?.prepareTimeoutMs ??
              rec.getState().runs[runId]?.config.defaultJobTimeoutMs ??
              DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
            const needsExtendedPrepareFloor = hasMounts || hasDockerfile;
            const syncTimeoutMs =
              opts.jobTimeoutMs !== undefined
                ? opts.jobTimeoutMs
                : needsExtendedPrepareFloor
                  ? Math.max(MIN_UPFRONT_PREPARE_TIMEOUT_MS, basePrepareTimeoutMs)
                  : basePrepareTimeoutMs;
            const readyArtifacts = nextMounts.map((m) => ({
              artifact: m.artifact,
              ...(m.provider ? { provider: m.provider } : {}),
              stage: "cached" as const,
              ...(m.digest ? { digest: m.digest } : {}),
            }));
            for (const tm of targetMachines) {
              if (signal.aborted || closed) return;
              const prepJobId = scopeJobId(`job:${runId}:prep_${coordinatorEpoch}_${tm.machineId}`);
              const tmSlice =
                getAllocationForMachine(syncResources, tm.machineId) ??
                (!syncResources?.machines?.length ? syncResources : undefined);
              const tmDeviceIds = resolveDeviceIdsForMachine(tm, epochManifest.device, tmSlice);
              const { res: prepRes } = await runMachinePrepareForEpoch({
                jobId: prepJobId,
                runId,
                judgeEpoch: coordinatorEpoch,
                machine: tm,
                deviceIds: tmDeviceIds,
                repoId: repo.repoId,
                commitRef: syncCommitRef,
                manifest: epochManifest,
                snapshot,
                timeoutMs: syncTimeoutMs,
                signal,
              });
              if (prepRes.outcome !== "ok") {
                const errText =
                  sanitizeJobError(prepRes.error) ||
                  `prepare_runtime failed (${prepRes.outcome}) on machine "${tm.machineId}"`;
                const prevPrep = rec.getState().runs[runId]?.runtimePrepare;
                const stagingCompleted =
                  prevPrep?.stage === "ready" ||
                  prevPrep?.stage === "verify_wall" ||
                  Boolean(prepRes.runtimeImageDigest);
                const failedStage: RuntimePrepareStage = stagingCompleted
                  ? "verify_wall"
                  : (prevPrep?.stage ?? (hasMounts ? "prepare_artifacts" : "prepare_image"));
                const resolvedStorage =
                  tm.runtimeCapabilities?.artifactStorage ?? prevPrep?.storageTarget;
                const resolvedDigest = prepRes.runtimeImageDigest ?? prevPrep?.imageDigest;
                const resolvedCacheHit = prepRes.runtimeCacheHit ?? prevPrep?.cacheHit;
                await rec
                  .dispatch({
                    type: "run.runtime_prepare_updated",
                    runId,
                    status: "failed",
                    stage: failedStage,
                    machineId: tm.machineId,
                    judgeEpoch: coordinatorEpoch,
                    ...(hasPendingSync && pendingSync?.mountsDigest
                      ? { mountsDigest: pendingSync.mountsDigest }
                      : {}),
                    ...(prevPrep?.image ? { image: prevPrep.image } : {}),
                    ...(resolvedDigest ? { imageDigest: resolvedDigest } : {}),
                    ...(resolvedCacheHit !== undefined ? { cacheHit: resolvedCacheHit } : {}),
                    ...(resolvedStorage ? { storageTarget: resolvedStorage } : {}),
                    ...(prevPrep?.artifacts ? { artifacts: [...prevPrep.artifacts] } : {}),
                    detail: errText,
                  })
                  .catch(() => {});
                await blockRun(
                  runId,
                  hasPendingSync
                    ? `Artifact resync failed before Epoch ${coordinatorEpoch} baseline on "${tm.machineId}": ${errText}.`
                    : `Runtime preparation failed before Epoch ${coordinatorEpoch} on "${tm.machineId}": ${errText}.`,
                  hasPendingSync ? "artifact_sync" : "runtime_prepare",
                  hasPendingSync ? "artifact_sync_failed" : "runtime_prepare_failed",
                );
                return;
              }
              await rec
                .dispatch({
                  type: "run.runtime_prepare_updated",
                  runId,
                  status: "ready",
                  stage: "ready",
                  machineId: tm.machineId,
                  judgeEpoch: coordinatorEpoch,
                  ...(hasPendingSync && pendingSync?.mountsDigest
                    ? { mountsDigest: pendingSync.mountsDigest }
                    : {}),
                  ...(hasMounts && tm.runtimeCapabilities?.artifactStorage
                    ? { storageTarget: tm.runtimeCapabilities.artifactStorage }
                    : {}),
                  ...(rtSpec?.image ? { image: rtSpec.image } : {}),
                  ...(prepRes.runtimeImageDigest
                    ? { imageDigest: prepRes.runtimeImageDigest }
                    : {}),
                  ...(prepRes.runtimeCacheHit !== undefined
                    ? { cacheHit: prepRes.runtimeCacheHit }
                    : {}),
                  ...(hasMounts ? { artifacts: readyArtifacts } : {}),
                  detail: hasMounts
                    ? `Staged ${nextMounts.length} runtime mount(s) for Epoch ${coordinatorEpoch} on ${tm.machineId}.`
                    : `Prepared runtime for Epoch ${coordinatorEpoch} on ${tm.machineId}.`,
                })
                .catch(() => {});
            }
          }
        }

        // W5 (REQ-172): Wait briefly if a re-attached pre-restart baseline job is still running for this run.
        while (
          !signal.aborted &&
          !closed &&
          [...reattachingJobs.values()].some(
            (e) => e.job.runId === runId && e.job.evalContinuation?.stage === "goal_baseline",
          )
        ) {
          await clock.sleep(opts.trialPollMs ?? 200, signal);
        }
        if (signal.aborted || closed) return;

        // Judge-only Epoch Baseline before dispatching any worker LLM turn
        const curBaselineRun = rec.getState().runs[runId];
        const pendingBaseline = curBaselineRun?.epochBaseline;
        const hasCurrentEpochAttempts = Object.values(rec.getState().attempts).some(
          (a) => a.runId === runId && (a.judgeEpoch ?? 1) === coordinatorEpoch,
        );
        const needsInitialBaseline =
          (epochManifest.mode === "goal" ||
            (epochManifest.mode === "hill_climb" && epochManifest.score?.deterministic === true)) &&
          !hasCurrentEpochAttempts &&
          (!pendingBaseline || pendingBaseline.judgeEpoch !== coordinatorEpoch);
        const shouldRunBaseline =
          (pendingBaseline !== undefined &&
            (pendingBaseline.status === "pending" || pendingBaseline.status === "failed") &&
            pendingBaseline.judgeEpoch === coordinatorEpoch) ||
          needsInitialBaseline;
        if (shouldRunBaseline) {
          // W3 (REQ-170): Pick an eligible Judge candidate for Epoch Baseline rather than hard-pinning `machine`.
          const baselineCandidates = resolveJudgeCandidates({
            runId,
            laneId: "epoch-baseline",
            executionRole: "judge",
            cleanRoom: false,
          });
          const baselineStateNow = rec.getState();
          const chosenBaseCand =
            baselineCandidates.find((c) => {
              const cm = baselineStateNow.machines[c.machineId];
              if (!cm || !isMachineEligible(cm)) return false;
              if (!c.resourceLease) return cm.activeJobs.length === 0;
              return canAdmitJobOnMachine(
                baselineStateNow,
                cm,
                c.resourceLease,
                realPluginHost?.getExternalMachineLeases(c.machineId),
              ).ok;
            }) ?? baselineCandidates[0];
          const baselineMachine =
            (chosenBaseCand ? baselineStateNow.machines[chosenBaseCand.machineId] : undefined) ??
            machine;
          await emitStartupStage(
            "running_baseline",
            `Running Epoch ${coordinatorEpoch} baseline on ${baselineMachine.machineId}.`,
          );
          const resolvedHeadSha =
            (pendingBaseline?.baseCommitRef && pendingBaseline.baseCommitRef !== "HEAD"
              ? pendingBaseline.baseCommitRef
              : undefined) ||
            initialRun.epochBaseCommitRef ||
            startupBaseRef;
          const baseCommitRef = resolvedHeadSha;
          const baseResources = rec.getState().runs[runId]?.config.resources;
          const baseSlice =
            getAllocationForMachine(baseResources, baselineMachine.machineId) ??
            (getMachineAllocations(baseResources).length === 0 ? baseResources : undefined);
          const rawBaseDeviceIds = chosenBaseCand?.deviceIds.length
            ? [...chosenBaseCand.deviceIds]
            : resolveDeviceIdsForMachine(baselineMachine, epochManifest.device, baseSlice);
          const baseTimeoutMs =
            opts.jobTimeoutMs ??
            epochManifest.limits?.timeoutMs ??
            rec.getState().runs[runId]?.config.defaultJobTimeoutMs ??
            DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
          const failEpochBaselineEarly = async (detail: string) => {
            await rec.dispatch({
              type: "run.epoch_baseline_recorded",
              runId,
              judgeEpoch: coordinatorEpoch,
              campaignRevision: activeRevision,
              baseCommitRef,
              status: "failed",
              judgeDigest: snapshot.digest,
              detail,
            });
            publishLive(runId, {
              type: "control.blocked",
              reason: "epoch_baseline_failed",
              summary: detail,
            });
            await blockRun(runId, detail, "epoch_baseline", "epoch_baseline_failed");
          };
          const baseLeaseDeadline = clock.now() + Math.max(baseTimeoutMs, 60_000);
          let baseLeaseRes = buildJobResourceLeaseResult({
            run: curBaselineRun,
            manifest: epochManifest,
            machine: baselineMachine,
            deviceIds: rawBaseDeviceIds,
            executionRole: "judge",
            laneId: "epoch-baseline",
            ...(chosenBaseCand?.poolId ? { poolId: chosenBaseCand.poolId } : {}),
            state: rec.getState(),
            externalLeases: realPluginHost?.getExternalMachineLeases(baselineMachine.machineId),
          });
          while (!baseLeaseRes.ok && baseLeaseRes.transient && clock.now() < baseLeaseDeadline) {
            if (signal.aborted || closed) return;
            await clock.sleep(75, signal);
            if (signal.aborted || closed) return;
            const liveMachine =
              rec.getState().machines[baselineMachine.machineId] ?? baselineMachine;
            baseLeaseRes = buildJobResourceLeaseResult({
              run: rec.getState().runs[runId] ?? curBaselineRun,
              manifest: epochManifest,
              machine: liveMachine,
              deviceIds: rawBaseDeviceIds,
              executionRole: "judge",
              laneId: "epoch-baseline",
              ...(chosenBaseCand?.poolId ? { poolId: chosenBaseCand.poolId } : {}),
              state: rec.getState(),
              externalLeases: realPluginHost?.getExternalMachineLeases(baselineMachine.machineId),
            });
          }
          if (!baseLeaseRes.ok) {
            await failEpochBaselineEarly(baseLeaseRes.error);
            return;
          }
          const baseLease = baseLeaseRes.lease;
          const baseDeviceIds = baseLease.deviceIds?.length
            ? [...baseLease.deviceIds]
            : rawBaseDeviceIds;
          const skipBaseDrainWait =
            isNonExclusiveFractionalLease(baseLease) ||
            (baseLease.gpuMilliShare === 0 &&
              baseLease.cpusetCpus !== undefined &&
              !hasUnpinnedCpuWorkloadOnMachine(
                rec.getState(),
                baselineMachine.machineId,
                undefined,
                realPluginHost?.getExternalMachineLeases(baselineMachine.machineId),
              ));
          if (!skipBaseDrainWait) {
            const drained = await waitForDevicesDrained(
              baselineMachine.machineId,
              baseDeviceIds,
              signal,
            );
            if (signal.aborted || closed) return;
            if (!drained) {
              await failEpochBaselineEarly(
                `Device(s) [${baseDeviceIds.join(", ")}] on "${baselineMachine.machineId}" not drained before epoch baseline.`,
              );
              return;
            }
          }
          if (signal.aborted || closed) return;

          if (epochManifest.mode === "goal") {
            let baseJobSeq = 0;
            let rawBaseJobId = `job:${runId}:eb_${coordinatorEpoch}_r${activeRevision}`;
            while (rec.getState().jobs[scopeJobId(rawBaseJobId)]) {
              baseJobSeq += 1;
              rawBaseJobId = `job:${runId}:eb_${coordinatorEpoch}_r${activeRevision}_${baseJobSeq}`;
            }
            const scopedBaseJobId = scopeJobId(rawBaseJobId);
            const recordGoalBaselineFailure = async (detail: string) => {
              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef,
                status: "failed",
                judgeDigest: snapshot.digest,
                detail,
              });
              publishLive(runId, {
                type: "control.blocked",
                reason: "epoch_baseline_failed",
                summary: detail,
              });
              await blockRun(runId, detail, "epoch_baseline", "epoch_baseline_failed");
            };
            try {
              const goals = epochManifest.goals ?? [];
              const baseBuild = epochManifest.build?.trim() || "";
              const baseCheck = epochManifest.check?.trim() || "";
              const baseSteps = buildGoalStepSpecs({
                build: baseBuild,
                check: baseCheck,
                goals,
              });
              let activeBaseLease = baseLease;
              let activeBaseDeviceIds = baseDeviceIds;
              let deadlineAt = clock.now() + baseTimeoutMs;
              let dispatchedBase = false;
              for (;;) {
                if (signal.aborted || closed) return;
                deadlineAt = clock.now() + baseTimeoutMs;
                const baselineContinuation = {
                  stage: "goal_baseline" as const,
                  commitRef: baseCommitRef,
                  judgeDigest: snapshot.digest,
                  campaignRevision: activeRevision,
                  judgeEpoch: coordinatorEpoch,
                };
                const dispRes = await scopedRecord.dispatch({
                  type: "job.dispatched",
                  jobId: rawBaseJobId,
                  runId,
                  laneId: "epoch-baseline",
                  machineId: baselineMachine.machineId,
                  deviceIds: activeBaseDeviceIds,
                  kind: "experiment",
                  executionRole: "judge",
                  resourceLease: activeBaseLease,
                  evalContinuation: baselineContinuation,
                  deadlineAt,
                });
                const persistedBaseJob = dispRes.state.jobs[scopedBaseJobId];
                if (persistedBaseJob) {
                  activeBaseLease = persistedBaseJob.resourceLease ?? activeBaseLease;
                  activeBaseDeviceIds = activeBaseLease.deviceIds?.length
                    ? [...activeBaseLease.deviceIds]
                    : activeBaseDeviceIds;
                  dispatchedBase = true;
                  break;
                }
                const liveState = dispRes.state;
                const liveMachine = liveState.machines[baselineMachine.machineId];
                const liveRun = liveState.runs[runId];
                const liveExtLeases = realPluginHost?.getExternalMachineLeases(
                  baselineMachine.machineId,
                );
                const hasActive =
                  liveMachine !== undefined &&
                  (liveMachine.activeJobs.length > 0 ||
                    (liveExtLeases?.length ?? 0) > 0 ||
                    Object.values(liveState.jobs).some(
                      (j) => j.machineId === baselineMachine.machineId && j.status !== "finished",
                    ));
                const admitRes =
                  liveMachine && isMachineEligible(liveMachine)
                    ? canAdmitJobOnMachine(liveState, liveMachine, activeBaseLease, liveExtLeases)
                    : null;
                const admitTransient =
                  admitRes !== null &&
                  (admitRes.ok ||
                    admitRes.transient === true ||
                    admitRes.reason === "cpuset_unpinned_conflict" ||
                    admitRes.reason === "runner_max_ack_pending_reached" ||
                    Boolean(admitRes.reason?.startsWith("device_exclusively_leased:")) ||
                    Boolean(admitRes.reason?.startsWith("device_busy_for_exclusive_lease:")) ||
                    Boolean(admitRes.reason?.startsWith("insufficient_device_milli_share:")) ||
                    (hasActive &&
                      (admitRes.reason === "insufficient_cpu_cores" ||
                        admitRes.reason === "insufficient_memory_mb" ||
                        admitRes.reason === "cpuset_collision" ||
                        admitRes.reason === "cpuset_smt_sibling_collision" ||
                        admitRes.reason === "pool_cpu_capacity_exhausted" ||
                        Boolean(admitRes.reason?.startsWith("insufficient_disjoint_cpus:")))));
                if (
                  liveRun?.status !== "running" ||
                  !admitTransient ||
                  clock.now() >= baseLeaseDeadline
                ) {
                  break;
                }
                await clock.sleep(75, signal);
                if (signal.aborted || closed) return;
                let reallocRes = buildJobResourceLeaseResult({
                  run: rec.getState().runs[runId] ?? curBaselineRun,
                  manifest: epochManifest,
                  machine: rec.getState().machines[baselineMachine.machineId] ?? baselineMachine,
                  deviceIds: rawBaseDeviceIds,
                  executionRole: "judge",
                  laneId: "epoch-baseline",
                  ...(chosenBaseCand?.poolId ? { poolId: chosenBaseCand.poolId } : {}),
                  state: rec.getState(),
                  externalLeases: realPluginHost?.getExternalMachineLeases(
                    baselineMachine.machineId,
                  ),
                });
                while (!reallocRes.ok && reallocRes.transient && clock.now() < baseLeaseDeadline) {
                  if (signal.aborted || closed) return;
                  await clock.sleep(75, signal);
                  if (signal.aborted || closed) return;
                  reallocRes = buildJobResourceLeaseResult({
                    run: rec.getState().runs[runId] ?? curBaselineRun,
                    manifest: epochManifest,
                    machine: rec.getState().machines[baselineMachine.machineId] ?? baselineMachine,
                    deviceIds: rawBaseDeviceIds,
                    executionRole: "judge",
                    laneId: "epoch-baseline",
                    ...(chosenBaseCand?.poolId ? { poolId: chosenBaseCand.poolId } : {}),
                    state: rec.getState(),
                    externalLeases: realPluginHost?.getExternalMachineLeases(
                      baselineMachine.machineId,
                    ),
                  });
                }
                if (!reallocRes.ok) {
                  await recordGoalBaselineFailure(reallocRes.error);
                  return;
                }
                activeBaseLease = reallocRes.lease;
                activeBaseDeviceIds = activeBaseLease.deviceIds?.length
                  ? [...activeBaseLease.deviceIds]
                  : rawBaseDeviceIds;
              }
              if (!dispatchedBase) {
                const detail = `Goal epoch baseline dispatch rejected on machine "${baselineMachine.machineId}"`;
                await recordGoalBaselineFailure(detail);
                return;
              }
              const jSpec: JobSpec = {
                jobId: rawBaseJobId,
                runId,
                laneId: "epoch-baseline",
                deviceIds: activeBaseDeviceIds,
                kind: "experiment",
                executionRole: "judge",
                resourceLease: activeBaseLease,
                evalContinuation: {
                  stage: "goal_baseline",
                  commitRef: baseCommitRef,
                  judgeDigest: snapshot.digest,
                  campaignRevision: activeRevision,
                  judgeEpoch: coordinatorEpoch,
                },
                commitRef: baseCommitRef,
                deadlineAt,
              };
              let res: JobRunResult;
              try {
                res = await runJob(jSpec, {
                  snapshotDir: snapshot.dir,
                  commitRef: baseCommitRef,
                  role: "goal_check",
                  steps: baseSteps,
                  timeoutMs: baseTimeoutMs,
                  ...(epochManifest.runtime ? { runtime: epochManifest.runtime } : {}),
                  ...(goals.length === 1 && !baseBuild && !baseCheck && goals[0]
                    ? { goalId: goals[0].id, command: goals[0].run }
                    : {}),
                });
              } catch (runErr) {
                if (runErr instanceof ControlShutdownDetachError) return;
                if (rec.getState().jobs[scopedBaseJobId]?.status !== "finished") {
                  await scopedRecord
                    .dispatch({
                      type: "job.finished",
                      jobId: rawBaseJobId,
                      runId,
                      machineId: baselineMachine.machineId,
                      outcome: "cancelled",
                    })
                    .catch(() => {});
                }
                throw runErr;
              }
              const scrubbedSteps = sanitizeJobStepResults(res.stepResults);
              if (rec.getState().jobs[scopedBaseJobId]?.status !== "finished") {
                await scopedRecord.dispatch({
                  type: "job.finished",
                  jobId: rawBaseJobId,
                  runId,
                  machineId: baselineMachine.machineId,
                  outcome: res.outcome,
                  ...(res.errorHash !== undefined ? { errorHash: res.errorHash } : {}),
                  ...(res.error !== undefined ? { error: sanitizeJobError(res.error) } : {}),
                  ...(res.metrics !== undefined ? { metrics: res.metrics } : {}),
                  ...(res.artifactsDigest !== undefined
                    ? { artifactsDigest: res.artifactsDigest }
                    : {}),
                  ...(res.runtimeImageDigest !== undefined
                    ? { runtimeImageDigest: res.runtimeImageDigest }
                    : {}),
                  ...(res.runtimeCacheHit !== undefined
                    ? { runtimeCacheHit: res.runtimeCacheHit }
                    : {}),
                  ...(scrubbedSteps !== undefined ? { stepResults: scrubbedSteps } : {}),
                });
              }
              if (signal.aborted || closed) return;
              const evalRes = evaluateGoalSteps(
                {
                  goals,
                  build: baseBuild,
                  check: baseCheck,
                  reviewPanel: epochManifest.reviewPanel,
                },
                scrubbedSteps !== undefined ? { ...res, stepResults: scrubbedSteps } : res,
              );
              if (
                res.outcome === "crash_infra" ||
                res.outcome === "timeout" ||
                res.outcome === "cancelled" ||
                evalRes.stepAbortedOutcome !== undefined
              ) {
                const failOutcome = evalRes.stepAbortedOutcome ?? res.outcome;
                const detail = `Goal epoch baseline aborted (${failOutcome})${res.error ? `: ${res.error}` : ""}`;
                await recordGoalBaselineFailure(detail);
                return;
              }
              const baselineReviewOnlySet = new Set(
                goals
                  .filter(
                    (g) =>
                      !g.run.trim() && (Boolean(g.review) || Boolean(epochManifest.reviewPanel)),
                  )
                  .map((g) => g.id),
              );
              const baselinePassedGoalIds = evalRes.passedGoalIds.filter(
                (gid) => !baselineReviewOnlySet.has(gid),
              );
              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef,
                status: "measured",
                ...(evalRes.primary !== undefined ? { primary: evalRes.primary } : {}),
                judgeDigest: snapshot.digest,
                stage: evalRes.stage,
                passedGoalIds: baselinePassedGoalIds,
                metrics: {
                  verifiersPassed: evalRes.vOk,
                  thresholdsPassed: evalRes.tOk,
                  passedCount: baselinePassedGoalIds.length,
                  totalGoals: goals.length,
                },
                detail: evalRes.blockedByBuild
                  ? `Goal baseline: build failed (0/${goals.length} verifiers passed)`
                  : `Goal baseline: ${baselinePassedGoalIds.length}/${goals.length} verifiers passed`,
              });
            } catch (err) {
              if (signal.aborted || closed) return;
              const detail = `Goal epoch baseline failed: ${errMsg(err)}`;
              await recordGoalBaselineFailure(detail);
              return;
            }
          } else {
            const curBaseRun = rec.getState().runs[runId];
            const scoreScale = epochManifest.score?.scale ?? "ratio";
            const scoreDeterministic = epochManifest.score?.deterministic === true;
            const wantAA =
              !scoreDeterministic &&
              curBaseRun?.pendingAACalibrationEpoch === coordinatorEpoch &&
              curBaseRun?.aaCalibratedEpoch !== coordinatorEpoch;
            const runLeg = async (
              idx: number,
              role: "baseline" | "candidate",
              blockIndex: number,
            ) =>
              runJob(
                {
                  jobId: `job:${runId}:eb_${coordinatorEpoch}_${idx}`,
                  runId,
                  laneId: "epoch-baseline",
                  deviceIds: baseDeviceIds,
                  kind: "measure",
                  executionRole: "judge",
                  resourceLease: baseLease,
                  commitRef: baseCommitRef,
                  deadlineAt: clock.now() + baseTimeoutMs,
                },
                {
                  snapshotDir: snapshot.dir,
                  commitRef: baseCommitRef,
                  role,
                  executionRole: "judge",
                  includeHidden: true,
                  blockOrder: "AB",
                  blockIndex,
                },
              );
            const failBaseline = async (detail: string) => {
              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef,
                status: "failed",
                judgeDigest: snapshot.digest,
                detail,
              });
              publishLive(runId, {
                type: "control.blocked",
                reason: "epoch_baseline_failed",
                summary: detail,
              });
              await blockRun(runId, detail, "epoch_baseline", "epoch_baseline_failed");
            };
            try {
              const allPrimaries: number[] = [];
              const extraBuckets = new Map<string, number[]>();
              const collectLeg = (res: JobRunResult): number | null => {
                const p = res.metrics?.primary;
                if (
                  res.outcome !== "ok" ||
                  p === undefined ||
                  !Number.isFinite(p) ||
                  (scoreScale === "ratio" && p <= 0)
                ) {
                  return null;
                }
                allPrimaries.push(p);
                for (const [k, v] of Object.entries(res.metrics?.extra ?? {})) {
                  if (typeof v !== "number" || !Number.isFinite(v)) continue;
                  const arr = extraBuckets.get(k);
                  if (arr) arr.push(v);
                  else extraBuckets.set(k, [v]);
                }
                return p;
              };
              let noiseFloor: number | undefined;
              let falsePositiveRate: number | undefined;
              const detailParts: string[] = [];

              if (scoreDeterministic) {
                const r1 = await runLeg(0, "baseline", 0);
                const v1 = collectLeg(r1);
                if (v1 === null) {
                  await failBaseline(
                    `Epoch ${coordinatorEpoch} baseline failed on leg 1 (outcome=${r1.outcome}, primary=${String(r1.metrics?.primary)}).`,
                  );
                  return;
                }
                noiseFloor = 0;
                detailParts.push(`1-pass deterministic baseline: primary=${v1.toFixed(4)}`);
              } else if (wantAA) {
                const blocks: AABlock[] = [];
                let legCounter = 0;
                for (let b = 0; b < 3; b += 1) {
                  const a1: number[] = [];
                  const a2: number[] = [];
                  for (let pair = 0; pair < 2; pair += 1) {
                    const r1 = await runLeg(legCounter++, "baseline", b);
                    const v1 = collectLeg(r1);
                    if (v1 === null) {
                      await failBaseline(
                        `Epoch ${coordinatorEpoch} A/A baseline failed on block ${b + 1} leg A1 (outcome=${r1.outcome}, primary=${String(r1.metrics?.primary)}).`,
                      );
                      return;
                    }
                    const r2 = await runLeg(legCounter++, "candidate", b);
                    const v2 = collectLeg(r2);
                    if (v2 === null) {
                      await failBaseline(
                        `Epoch ${coordinatorEpoch} A/A baseline failed on block ${b + 1} leg A2 (outcome=${r2.outcome}, primary=${String(r2.metrics?.primary)}).`,
                      );
                      return;
                    }
                    a1.push(v1);
                    a2.push(v2);
                  }
                  blocks.push({ a1, a2 });
                }
                const cal = runAACalibration(blocks, { minBlocks: 3, scale: scoreScale });
                noiseFloor = Number.isFinite(cal.noiseFloor) ? cal.noiseFloor : undefined;
                falsePositiveRate = cal.falsePositiveRate;
                detailParts.push(cal.detail);
              } else {
                const r1 = await runLeg(0, "baseline", 0);
                const v1 = collectLeg(r1);
                if (v1 === null) {
                  await failBaseline(
                    `Epoch ${coordinatorEpoch} baseline failed on leg 1 (outcome=${r1.outcome}, primary=${String(r1.metrics?.primary)}).`,
                  );
                  return;
                }
                const r2 = await runLeg(1, "candidate", 0);
                const v2 = collectLeg(r2);
                if (v2 === null) {
                  await failBaseline(
                    `Epoch ${coordinatorEpoch} baseline failed on leg 2 (outcome=${r2.outcome}, primary=${String(r2.metrics?.primary)}).`,
                  );
                  return;
                }
                noiseFloor =
                  scoreScale === "diff" ? Math.abs(v1 - v2) : Math.abs(Math.log(v1 / v2));
                detailParts.push(
                  `1-block baseline: primary=${((v1 + v2) / 2).toFixed(4)}, spread=${noiseFloor.toFixed(4)}`,
                );
              }

              let heldOutOk = 1;
              for (const caseName of Object.keys(snapshot.hiddenCases)) {
                const h = await runJob(
                  {
                    jobId: `job:${runId}:eb_${coordinatorEpoch}_ho_${sanitizeId(caseName, "case")}`,
                    runId,
                    laneId: "epoch-baseline",
                    deviceIds: baseDeviceIds,
                    kind: "measure",
                    executionRole: "judge",
                    resourceLease: baseLease,
                    commitRef: baseCommitRef,
                    deadlineAt: clock.now() + baseTimeoutMs,
                  },
                  {
                    snapshotDir: snapshot.dir,
                    commitRef: baseCommitRef,
                    role: "held_out",
                    executionRole: "judge",
                    includeHidden: true,
                    caseName,
                  },
                );
                if (h.outcome !== "ok" || h.passed === false) heldOutOk = 0;
              }
              if (heldOutOk === 0) {
                detailParts.push("warning: held-out case failed on baseline commit");
              }

              const primary =
                allPrimaries.reduce((sum, v) => sum + v, 0) / Math.max(1, allPrimaries.length);
              const avgExtras: Record<string, number> = { primary };
              for (const [k, vals] of extraBuckets.entries()) {
                avgExtras[k] = vals.reduce((s, v) => s + v, 0) / vals.length;
              }
              const secondaryBaselineExtras = extractExtraMetrics(
                epochManifest.secondaryMetrics,
                avgExtras,
              );
              let guardsOk: number | undefined;
              if (epochManifest.guards?.length) {
                const gRes = evaluateGuards(epochManifest.guards, avgExtras);
                guardsOk = gRes.ok ? 1 : 0;
                if (!gRes.ok) {
                  const warn = gRes.violations.map((v) => v.reason).join("; ");
                  detailParts.push(`warning: baseline guard failed (${warn})`);
                  publishLive(runId, {
                    type: "baseline_guard_warning",
                    judgeEpoch: coordinatorEpoch,
                    violations: gRes.violations,
                    detail: warn,
                  });
                }
              }

              const minEffect = activeManifest.score?.minEffect ?? 0.03;
              if (noiseFloor !== undefined && noiseFloor > minEffect) {
                detailParts.push(
                  `warning: noiseFloor (${noiseFloor.toFixed(4)}) > minEffect (${minEffect})`,
                );
                publishLive(runId, {
                  type: "baseline_noise_warning",
                  judgeEpoch: coordinatorEpoch,
                  noiseFloor,
                  minEffect,
                  ...(falsePositiveRate !== undefined ? { falsePositiveRate } : {}),
                });
              }

              if (wantAA) {
                await rec.dispatch({
                  type: "run.aa_calibrated",
                  runId,
                  judgeEpoch: coordinatorEpoch,
                  ...(noiseFloor !== undefined ? { noiseFloor } : {}),
                  ...(falsePositiveRate !== undefined ? { falsePositiveRate } : {}),
                });
              }

              await rec.dispatch({
                type: "run.epoch_baseline_recorded",
                runId,
                judgeEpoch: coordinatorEpoch,
                campaignRevision: activeRevision,
                baseCommitRef,
                status: "measured",
                primary,
                ...(noiseFloor !== undefined ? { noiseFloor } : {}),
                ...(falsePositiveRate !== undefined ? { falsePositiveRate } : {}),
                judgeDigest: snapshot.digest,
                metrics: {
                  ...secondaryBaselineExtras,
                  ...(guardsOk !== undefined ? { guardsOk } : {}),
                  heldOutOk,
                  calibratedAA: wantAA ? 1 : 0,
                },
                detail: detailParts.join("; "),
              });
            } catch (err) {
              if (signal.aborted || closed) return;
              await failBaseline(`Epoch ${coordinatorEpoch} baseline error: ${errMsg(err)}`);
              return;
            }
          }
        }

        const fallbackStartedAt = initialRun.startedAt ?? clock.now();
        const effectiveMaxAttempts = (r: RunState | undefined): number | undefined => {
          const runCap = r?.config.caps?.maxAttempts;
          if (opts.maxAttemptsPerRun !== undefined && runCap !== undefined) {
            return Math.min(opts.maxAttemptsPerRun, runCap);
          }
          return opts.maxAttemptsPerRun ?? runCap;
        };
        const effectiveMaxDurationMs = (r: RunState | undefined): number | undefined =>
          r?.config.caps?.maxDurationMs;
        const effectiveMaxSpendUsd = (r: RunState | undefined): number | undefined =>
          r?.config.caps?.maxSpendUsd;
        let spendUntrackedWarned = false;
        const checkSpendLimitReached = async (r: RunState | undefined): Promise<boolean> => {
          const maxSpendUsd = effectiveMaxSpendUsd(r);
          if (maxSpendUsd === undefined) return false;
          const usage = r?.usage;
          if (usage && usage.costUsd !== null && usage.costUsd >= maxSpendUsd) {
            await markCompletedOnce("max_spend_reached");
            return true;
          }
          if (usage && usage.calls > 0 && usage.costUsd === null && !spendUntrackedWarned) {
            spendUntrackedWarned = true;
            publishLive(runId, {
              type: "control.spend_untracked_warning",
              maxSpendUsd,
              calls: usage.calls,
              summary: `Run has maxSpendUsd=$${maxSpendUsd} configured, but provider usage has no costUsd pricing.`,
            });
          }
          return false;
        };
        const prior = Object.values(rec.getState().attempts).filter((a) => a.runId === runId);
        let attemptSeq = prior.length;
        let completedAttempts = prior.filter((a) => a.verdict !== undefined).length;
        let claimedAttempts = completedAttempts;
        let completionDispatched = false;
        const transientSleep = opts.transientRetry?.sleep ?? sleepWithAbort;
        const lanes = new Map<string, LaneHandle>();

        const markCompletedOnce = async (reason: string) => {
          if (completionDispatched || signal.aborted || closed) return;
          if (rec.getState().runs[runId]?.status !== "running") return;
          completionDispatched = true;
          await rec.dispatch({
            type: "run.status_changed",
            runId,
            status: "completed",
            reason,
            actor: CONTROL_ACTOR,
          });
        };

        const handleJudgeOutcome = async (
          res: Readonly<{
            verdict?: { outcome: string; metrics?: { primary?: number } };
            promoted: boolean;
            held: boolean;
          }>,
          attemptId: string,
          laneId: string,
          curManifest: CampaignManifest,
        ): Promise<{ stopLane: boolean }> => {
          if (res.verdict !== undefined) {
            completedAttempts += 1;
          } else {
            claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
          }
          publishLive(runId, {
            type: "control.attempt_done",
            attemptId,
            verdict: res.verdict?.outcome ?? "failed",
            promoted: res.promoted,
          });
          if (epochManifest.mode === "goal" && res.promoted) {
            await markCompletedOnce("goal_achieved");
            return { stopLane: true };
          }
          if (epochManifest.mode === "hill_climb") {
            const postRunState = rec.getState().runs[runId];
            const primaryVal = res.verdict?.metrics?.primary;
            const scoreTarget = curManifest.score?.target;
            if (
              res.promoted &&
              scoreTarget !== undefined &&
              primaryVal !== undefined &&
              isHillClimbMetricTargetMet(
                primaryVal,
                scoreTarget,
                curManifest.score?.targetOp ??
                  (curManifest.score?.direction === "min" ? "<=" : ">="),
              )
            ) {
              await markCompletedOnce(HILL_CLIMB_TARGET_COMPLETION_REASON);
              return { stopLane: true };
            }
            if (postRunState && isHillClimbMaxFailedAttemptsReached(postRunState)) {
              await markCompletedOnce(HILL_CLIMB_MAX_FAILED_COMPLETION_REASON);
              return { stopLane: true };
            }
          }
          const latestMax = effectiveMaxAttempts(rec.getState().runs[runId]);
          if (latestMax !== undefined && completedAttempts >= latestMax) {
            await markCompletedOnce("max_attempts_reached");
            return { stopLane: true };
          }
          if (res.held) {
            const latestRun = rec.getState().runs[runId];
            const stillHeld =
              latestRun?.lanes[laneId]?.status === "paused" ||
              Boolean(latestRun?.pendingAudits[attemptId]);
            if (stillHeld) return { stopLane: true };
          }
          return { stopLane: false };
        };

        const runLaneLoop = async (laneId: string, handle: LaneHandle, laneScope: TaskScope) => {
          const laneSignal = laneScope.signal;
          const laneKey = `${runId}:${laneId}`;
          const recovery = createTrialRecoveryTracker(opts.transientRetry);
          let lastAttemptCommitRef: string | undefined;
          let lastSeenFrontierPinGen = rec.getState().runs[runId]?.frontierPinGeneration ?? 0;
          let zeroActionStreak = 0;
          const awaitLaneResetPaused = async () => {
            const b = laneResetBarrier.get(laneKey);
            if (b) await b;
            return rec.getState().runs[runId]?.lanes[laneId]?.status === "paused";
          };
          const sleepOnSlot = async (ms: number, trans: boolean, zero: boolean) => {
            const ac = new AbortController();
            registerSlotTurn(runSlots.get(runId), laneId, ac);
            if (zero) zeroWakeAcs.set(laneKey, ac);
            try {
              const sig = AbortSignal.any([laneSignal, ac.signal]);
              const ok = trans ? await transientSleep(ms, sig) : await clock.sleep(ms, sig);
              const reason = typeof ac.signal.reason === "string" ? ac.signal.reason : undefined;
              return { ok, reason };
            } finally {
              if (zero && zeroWakeAcs.get(laneKey) === ac) zeroWakeAcs.delete(laneKey);
              clearSlotTurn(runSlots.get(runId), laneId, ac.signal);
            }
          };
          while (!handle.draining && !laneSignal.aborted && !signal.aborted && !closed) {
            if (await awaitLaneResetPaused()) break;
            if (handle.draining || laneSignal.aborted || signal.aborted || closed) break;
            const curRun = rec.getState().runs[runId];
            if (curRun?.status !== "running") break;
            // W5 (REQ-172): Do not spawn a duplicate turn on a lane whose pre-restart Judge/Clean-Room job is re-attaching.
            if (
              [...reattachingJobs.values()].some(
                (e) =>
                  e.job.runId === runId &&
                  (e.job.laneId === laneId || e.job.evalContinuation?.laneId === laneId),
              )
            ) {
              await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
              continue;
            }

            // Check Tier 3 epoch cutover or judge contract digest change (topology changes are reconciled live!)
            if (
              (curRun.judgeEpoch ?? 1) !== coordinatorEpoch ||
              (coordinatorDigest !== undefined &&
                curRun.judgeContractDigest !== undefined &&
                curRun.judgeContractDigest !== coordinatorDigest)
            ) {
              needsCoordinatorRestart = true;
              break;
            }

            const curManifest = refreshManifest(curRun);
            if (!curManifest) {
              const summary = "Invalid campaign YAML snapshot on run.";
              publishLive(runId, { type: "control.blocked", reason: "invalid_yaml", summary });
              await blockRun(runId, summary, "yaml", "invalid_yaml");
              break;
            }
            const attemptRevision = activeRevision;
            const maxAttempts = effectiveMaxAttempts(curRun);
            const maxDurationMs = effectiveMaxDurationMs(curRun);
            if (maxAttempts !== undefined && claimedAttempts >= maxAttempts) {
              if (completedAttempts >= maxAttempts) {
                await markCompletedOnce("max_attempts_reached");
                break;
              }
              if (lanes.size > 1 || inFlightJudges.size > 0) {
                await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                continue;
              }
              break;
            }
            const effectiveStartedAt = curRun.startedAt ?? fallbackStartedAt;
            if (maxDurationMs !== undefined && clock.now() - effectiveStartedAt >= maxDurationMs) {
              await markCompletedOnce("max_duration_reached");
              break;
            }
            if (await checkSpendLimitReached(curRun)) break;
            if (
              epochManifest.mode === "hill_climb" &&
              isHillClimbMaxFailedAttemptsReached(curRun)
            ) {
              await markCompletedOnce(HILL_CLIMB_MAX_FAILED_COMPLETION_REASON);
              break;
            }

            // W3 (REQ-170): Decouple worker turn startup from Judge machine pinning and Judge GPU draining!
            // Bind only workerMachine + workerPreviewLease here; execJob dynamically selects any idle
            // Judge/Clean-Room pool at evaluation time via resolveJudgeCandidates.
            const curPools = curRun.config.resources?.pools ?? curManifest.resources?.pools ?? [];
            const midRunReconnectGraceMs = Math.min(
              Math.max(0, opts.bootGraceMs ?? DEFAULT_BOOT_GRACE_MS),
              30_000,
            );
            const workerMachine = await waitForMachineDuringBootGrace(
              epochManifest.device,
              curRun.config.resources,
              runId,
              handle.preferredMachineId,
              laneSignal,
              midRunReconnectGraceMs,
            );
            if (handle.draining || laneSignal.aborted || signal.aborted || closed) break;
            if (!workerMachine) {
              const summary = explainNoMachine(
                rec.getState(),
                epochManifest.device,
                curRun.config.resources,
                true,
                runId,
              );
              publishLive(runId, { type: "control.blocked", reason: "no_machine", summary });
              await blockRunNoMachine(
                runId,
                epochManifest.device,
                curRun.config.resources,
                summary,
              );
              break;
            }
            const judgeCandidatesNow = resolveJudgeCandidates({
              runId,
              laneId,
              executionRole: "judge",
              cleanRoom: false,
              preferredMachineId: handle.preferredMachineId ?? workerMachine.machineId,
            });
            const defaultJudgeCand = judgeCandidatesNow[0];
            const curMachine =
              (defaultJudgeCand
                ? rec.getState().machines[defaultJudgeCand.machineId]
                : undefined) ?? workerMachine;
            const curResources = curRun.config.resources;
            const curSlice =
              getAllocationForMachine(curResources, curMachine.machineId) ??
              (getMachineAllocations(curResources).length === 0 ? curResources : undefined);
            const rawJudgeDeviceIds = defaultJudgeCand?.deviceIds.length
              ? [...defaultJudgeCand.deviceIds]
              : resolveDeviceIdsForMachine(curMachine, epochManifest.device, curSlice);
            const workerSlice =
              getAllocationForMachine(curResources, workerMachine.machineId) ??
              (getMachineAllocations(curResources).length === 0 ? curResources : undefined);
            const rawWorkerDeviceIds = resolveDeviceIdsForMachine(
              workerMachine,
              epochManifest.device,
              workerSlice,
            );
            const judgeLeaseRes = defaultJudgeCand?.resourceLease
              ? { ok: true as const, lease: defaultJudgeCand.resourceLease }
              : buildJobResourceLeaseResult({
                  run: curRun,
                  manifest: curManifest,
                  machine: curMachine,
                  deviceIds: rawJudgeDeviceIds,
                  executionRole: "judge",
                  laneId,
                  ...(handle.poolId ? { poolId: handle.poolId } : {}),
                  allocateCpuSet: false,
                });
            if (!judgeLeaseRes.ok) {
              publishLive(runId, {
                type: "control.blocked",
                reason: "cpu_pinning_rejected",
                summary: judgeLeaseRes.error,
              });
              await blockRun(runId, judgeLeaseRes.error, "cpu_pinning", "cpu_pinning_rejected");
              break;
            }
            const workerPreviewLeaseRes = buildJobResourceLeaseResult({
              run: curRun,
              manifest: curManifest,
              machine: workerMachine,
              deviceIds: rawWorkerDeviceIds,
              executionRole: "worker_preview",
              laneId,
              ...(handle.poolId ? { poolId: handle.poolId } : {}),
              allocateCpuSet: false,
            });
            if (!workerPreviewLeaseRes.ok) {
              publishLive(runId, {
                type: "control.blocked",
                reason: "cpu_pinning_rejected",
                summary: workerPreviewLeaseRes.error,
              });
              await blockRun(
                runId,
                workerPreviewLeaseRes.error,
                "cpu_pinning",
                "cpu_pinning_rejected",
              );
              break;
            }
            const judgeLease = judgeLeaseRes.lease;
            const workerPreviewLease = workerPreviewLeaseRes.lease;
            const deviceIds = judgeLease.deviceIds?.length
              ? [...judgeLease.deviceIds]
              : rawJudgeDeviceIds;
            if (handle.draining || laneSignal.aborted || signal.aborted || closed) break;
            const postDrainRun = rec.getState().runs[runId];
            if (
              postDrainRun?.status !== "running" ||
              (postDrainRun.judgeEpoch ?? 1) !== coordinatorEpoch ||
              (coordinatorDigest !== undefined &&
                postDrainRun.judgeContractDigest !== undefined &&
                postDrainRun.judgeContractDigest !== coordinatorDigest)
            ) {
              if (postDrainRun?.status === "running") needsCoordinatorRestart = true;
              break;
            }
            if (await checkSpendLimitReached(postDrainRun)) break;
            const latestMaxAttempts = effectiveMaxAttempts(postDrainRun);
            if (latestMaxAttempts !== undefined && claimedAttempts >= latestMaxAttempts) {
              if (completedAttempts >= latestMaxAttempts) {
                await markCompletedOnce("max_attempts_reached");
                break;
              }
              if (lanes.size > 1 || inFlightJudges.size > 0) {
                await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                continue;
              }
              break;
            }
            if (
              epochManifest.mode === "goal" &&
              (postDrainRun.championAttemptId !== undefined ||
                Object.keys(postDrainRun.pendingAudits).some(
                  (aid) => rec.getState().attempts[aid]?.laneId === laneId,
                ))
            ) {
              break;
            }
            const laneSubmitPolicy =
              postDrainRun.config.parallelism?.laneSubmitPolicy ?? "await_verdict";
            const asyncJudge = laneSubmitPolicy === "async_continue";
            const hasWorkerPreviewDevice =
              curPools.length === 0 || curPools.some((p) => p.role !== "judge");
            const previewDeviceIdsForLabel = workerPreviewLease.deviceIds?.length
              ? workerPreviewLease.deviceIds
              : rawWorkerDeviceIds;
            const workerDeviceLabel = previewDeviceIdsForLabel.length
              ? `${workerMachine.machineId} · ${previewDeviceIdsForLabel.join(",")}`
              : workerMachine.machineId;
            const judgeDeviceLabel = deviceIds.length
              ? `${curMachine.machineId} · ${deviceIds.join(",")}`
              : curMachine.machineId;

            // W2 (REQ-169): Evaluate Goal readiness and park-vs-polish BEFORE claiming ideas or
            // incrementing claimedAttempts so idle/blocked/awaiting-promotion lanes do 0 LLM turns.
            let curStateSnap = rec.getState();
            const preClaimRun = curStateSnap.runs[runId] ?? postDrainRun;
            let precomputedGoalReadySet: ReadonlySet<string> | null = null;
            if (epochManifest.mode === "goal") {
              const allGoals = curManifest.goals ?? [];
              const publicGoals = allGoals.filter((g) => g.hidden !== true);
              const hiddenGoals = allGoals.filter((g) => g.hidden === true);
              const preMetGoalIds =
                preClaimRun.frontierMetMask ?? preClaimRun.epochBaseline?.passedGoalIds ?? [];
              const preMetSet = new Set(preMetGoalIds);
              const preReviewCleared = preClaimRun.frontierStage === "pass";
              const curEpochNum = preClaimRun.judgeEpoch ?? 1;
              // Park with 0 LLM calls if an audit-cleared pass awaits manual promotions.approve
              const hasAwaitingManualPromotion = Object.values(curStateSnap.attempts).some(
                (a) =>
                  a.runId === runId &&
                  a.status === "judged" &&
                  a.verdict?.outcome === "pass" &&
                  a.pendingNeedId === undefined &&
                  preClaimRun.pendingAudits[a.attemptId] === undefined &&
                  (a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) === curEpochNum,
              );
              const hasHeldPassingAttempt = hasHeldPassingGoalAttempt(curStateSnap, preClaimRun);
              const hasAnyPendingAudit = Object.keys(preClaimRun.pendingAudits).length > 0;
              const hasActiveCleanRoom = Object.values(curStateSnap.jobs).some(
                (j) =>
                  j.runId === runId &&
                  j.status !== "finished" &&
                  (j.cleanRoom === true || j.executionRole === "clean_room"),
              );
              const preInFlightGoalIds = asyncJudge
                ? [
                    ...new Set(
                      Object.values(curStateSnap.attempts)
                        .filter((a) => a.runId === runId && a.status === "submitted")
                        .flatMap((a) => a.targetGoalIds ?? []),
                    ),
                  ]
                : [];
              const preActiveLaneGoals: Record<string, string> = {};
              for (const [otherId, otherLane] of Object.entries(preClaimRun.lanes)) {
                if (
                  otherId === laneId ||
                  otherLane.status === "paused" ||
                  !isConfiguredWorkerLaneId(preClaimRun, otherId)
                ) {
                  continue;
                }
                if (otherLane.activeGoalId) preActiveLaneGoals[otherId] = otherLane.activeGoalId;
              }
              const preGoalSel = selectNextGoalForLane({
                goals: allGoals,
                metGoalIds: preMetGoalIds,
                laneId,
                activeLaneGoals: preActiveLaneGoals,
                blockedGoalIds: [...(preClaimRun.blockedGoalIds ?? []), ...preInFlightGoalIds],
                reviewCleared: preReviewCleared,
              });
              precomputedGoalReadySet = new Set(preGoalSel?.readyGoalIds ?? []);
              const allPublicInMet =
                publicGoals.length > 0 && publicGoals.every((g) => preMetSet.has(g.id));
              if (hasAwaitingManualPromotion || hasHeldPassingAttempt) {
                await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                continue;
              }
              if (allPublicInMet && (hasAnyPendingAudit || hasActiveCleanRoom)) {
                await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                continue;
              }
              if (!preGoalSel && publicGoals.length > 0) {
                const hasHiddenRepairNeed =
                  allPublicInMet &&
                  hiddenGoals.length > 0 &&
                  preClaimRun.championAttemptId === undefined;
                const hasPolishNeed =
                  allPublicInMet &&
                  !preReviewCleared &&
                  preClaimRun.championAttemptId === undefined;
                if (!hasHiddenRepairNeed && !hasPolishNeed) {
                  // Either all remaining unmet goals are blocked/in-flight, or all goals are met.
                  await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                  continue;
                }
              }
            }

            claimedAttempts += 1;
            attemptSeq += 1;
            const thisAttemptSeq = attemptSeq;
            const attemptId = `att_${sanitizeId(runId.slice(-10), "run")}_${thisAttemptSeq}_${randomBytes(3).toString("hex")}`;

            // Priority Idea Queue claim (REQ-094 + REQ-113 + REQ-169):
            // Preserve an already-claimed idea across multi-turn WIP iterations (renewing its lease)
            // instead of draining a second idea from the queue; claim fresh only when none is held.
            // In Goal mode, skip/release ideas whose targetGoalIds are not ready (or already met
            // when goalReadySet is empty — allowing only untargeted polish/hidden-repair ideas).
            const goalReadySet = precomputedGoalReadySet;
            const isGoalIdeaReady = (idea: IdeaState): boolean => {
              if (goalReadySet === null) return true;
              if (idea.payload.mode !== "goal" || !idea.payload.targetGoalIds?.length) return true;
              if (goalReadySet.size === 0) return false;
              return idea.payload.targetGoalIds.some((gid) => goalReadySet.has(gid));
            };
            let existingClaimed = Object.values(curStateSnap.ideas).find(
              (idea) =>
                idea.runId === runId &&
                idea.status === "claimed" &&
                idea.claimedByLaneId === laneId,
            );
            if (
              existingClaimed &&
              existingClaimed.claimToken !== undefined &&
              !isGoalIdeaReady(existingClaimed)
            ) {
              const relBlockedRes = await rec
                .dispatch({
                  type: "idea.released",
                  runId,
                  ideaId: existingClaimed.ideaId,
                  claimToken: existingClaimed.claimToken,
                  reason: "goal_deps_unmet",
                  infra: true,
                })
                .catch(() => null);
              if (relBlockedRes) curStateSnap = relBlockedRes.state;
              existingClaimed = undefined;
            }
            if (existingClaimed && existingClaimed.claimToken !== undefined) {
              const renewRes = await rec
                .dispatch({
                  type: "idea.renewed",
                  runId,
                  ideaId: existingClaimed.ideaId,
                  laneId,
                  claimToken: existingClaimed.claimToken,
                })
                .catch(() => null);
              if (renewRes) curStateSnap = renewRes.state;
            } else if (!existingClaimed) {
              if (goalReadySet !== null) {
                const eligibleIdeas: Record<string, IdeaState> = {};
                for (const [id, idea] of Object.entries(curStateSnap.ideas)) {
                  if (idea.runId !== runId || idea.status !== "queued" || isGoalIdeaReady(idea)) {
                    eligibleIdeas[id] = idea;
                  }
                }
                const picked = selectNextIdea({ ideas: eligibleIdeas }, runId, laneId, clock.now());
                if (picked) {
                  const claimRes = await rec
                    .dispatch({ type: "idea.claimed", runId, laneId, ideaId: picked.ideaId })
                    .catch(() => null);
                  if (claimRes) curStateSnap = claimRes.state;
                }
              } else {
                const claimRes = await rec
                  .dispatch({ type: "idea.claimed", runId, laneId })
                  .catch(() => null);
                if (claimRes) curStateSnap = claimRes.state;
              }
            }
            const claimedIdea = Object.values(curStateSnap.ideas).find(
              (idea) =>
                idea.runId === runId &&
                idea.status === "claimed" &&
                idea.claimedByLaneId === laneId,
            );
            const releaseClaimedIdea = async (reason: string, infra: boolean) => {
              if (!claimedIdea || claimedIdea.claimToken === undefined) return;
              const liveIdea = rec.getState().ideas[claimedIdea.ideaId];
              if (
                liveIdea &&
                liveIdea.status === "claimed" &&
                liveIdea.claimedByLaneId === laneId &&
                liveIdea.claimToken === claimedIdea.claimToken
              ) {
                await rec
                  .dispatch({
                    type: "idea.released",
                    runId,
                    ideaId: claimedIdea.ideaId,
                    claimToken: claimedIdea.claimToken,
                    reason,
                    infra,
                  })
                  .catch(() => undefined);
              }
            };
            let liveRunForIdea = curStateSnap.runs[runId] ?? postDrainRun;
            if (
              !claimedIdea &&
              !liveRunForIdea.teacherRun &&
              !liveRunForIdea.advisorsPaused &&
              !hasHeldPassingGoalAttempt(curStateSnap, liveRunForIdea)
            ) {
              const bCfg = resolveBreakerConfig(liveRunForIdea.config);
              const hasCompletedAttempt = Object.values(curStateSnap.attempts).some(
                (a) => a.runId === runId && a.status !== "submitted",
              );
              if (bCfg.teacherIntervalMs > 0 && hasCompletedAttempt) {
                const qe = queueEmptyState.get(runId);
                const minGap = Math.min(bCfg.teacherIntervalMs, bCfg.advisorCooldownMs);
                const reqGap = computeQueueEmptyIdeationGapMs(qe?.n ?? 0, minGap);
                const tBase = liveRunForIdea.teacherLastStartedAt ?? liveRunForIdea.startedAt;
                if (clock.now() - Math.max(tBase ?? clock.now(), qe?.at ?? 0) >= reqGap) {
                  const ok = await rec
                    .dispatch({
                      type: "teacher.triggered",
                      runId,
                      token: `tch_${randomBytes(6).toString("hex")}`,
                      leaseUntil: clock.now() + bCfg.teacherLeaseMs,
                      reason: "queue_empty_ideation",
                    })
                    .catch(() => null);
                  if (ok) {
                    const nxt = qe ?? { n: 0, at: 0, t: new Map<string, string>() };
                    nxt.n += 1;
                    nxt.at = clock.now();
                    queueEmptyState.set(runId, nxt);
                  }
                }
              }
            }

            // M3: Goal single-goal lane focus via Sans-I/O selectNextGoalForLane
            let assignedGoalId: string | undefined;
            let assignedGoalCompeting = false;
            if (epochManifest.mode === "goal") {
              const metGoalIds =
                liveRunForIdea.frontierMetMask ?? liveRunForIdea.epochBaseline?.passedGoalIds ?? [];
              const metGoalSet = new Set(metGoalIds);
              const blockedGoalSet = new Set(liveRunForIdea.blockedGoalIds ?? []);
              const inFlightGoalIds = asyncJudge
                ? [
                    ...new Set(
                      Object.values(curStateSnap.attempts)
                        .filter((a) => a.runId === runId && a.status === "submitted")
                        .flatMap((a) => a.targetGoalIds ?? []),
                    ),
                  ]
                : [];
              const inFlightGoalSet = new Set(inFlightGoalIds);
              const curLane = liveRunForIdea.lanes[laneId];
              const publicGoals = (curManifest.goals ?? []).filter((g) => g.hidden !== true);
              const isEmptyReviewOnlyGoal = (g: (typeof publicGoals)[number]) =>
                g.review === true && g.run.trim().length === 0;
              const allDetPublicMet = publicGoals
                .filter((g) => !isEmptyReviewOnlyGoal(g))
                .every((g) => metGoalSet.has(g.id));
              const reviewCleared = liveRunForIdea.frontierStage === "pass";
              const curGoalDef = curLane?.activeGoalId
                ? publicGoals.find((g) => g.id === curLane.activeGoalId)
                : undefined;
              const curGoalDepsMet = Boolean(
                curGoalDef &&
                  (!isEmptyReviewOnlyGoal(curGoalDef) || allDetPublicMet) &&
                  (curGoalDef.dependsOn ?? []).every((dep) => metGoalSet.has(dep)),
              );
              const curGoalAlreadySatisfied = Boolean(
                curLane?.activeGoalId &&
                  metGoalSet.has(curLane.activeGoalId) &&
                  !(allDetPublicMet && !reviewCleared && curGoalDef?.review === true),
              );
              const curGoalStillValid = Boolean(
                curLane?.wipCommitRef &&
                  curLane.activeGoalId &&
                  curGoalDepsMet &&
                  !curGoalAlreadySatisfied &&
                  !blockedGoalSet.has(curLane.activeGoalId) &&
                  !inFlightGoalSet.has(curLane.activeGoalId),
              );
              if (curGoalStillValid && curLane?.activeGoalId) {
                assignedGoalId = curLane.activeGoalId;
                assignedGoalCompeting = Boolean(curLane.activeGoalCompeting);
              } else {
                const activeLaneGoals: Record<string, string> = {};
                for (const [otherId, otherLane] of Object.entries(liveRunForIdea.lanes)) {
                  if (
                    otherId === laneId ||
                    otherLane.status === "paused" ||
                    !isConfiguredWorkerLaneId(liveRunForIdea, otherId)
                  ) {
                    continue;
                  }
                  if (otherLane.activeGoalId) activeLaneGoals[otherId] = otherLane.activeGoalId;
                }
                const preferredGoalIds =
                  claimedIdea?.payload.mode === "goal"
                    ? claimedIdea.payload.targetGoalIds
                    : undefined;
                const goalSel = selectNextGoalForLane({
                  goals: curManifest.goals ?? [],
                  metGoalIds,
                  laneId,
                  activeLaneGoals,
                  blockedGoalIds: [...(liveRunForIdea.blockedGoalIds ?? []), ...inFlightGoalIds],
                  reviewCleared,
                  ...(preferredGoalIds?.length ? { preferredGoalIds } : {}),
                });
                if (!goalSel && asyncJudge && inFlightGoalIds.length > 0) {
                  // All remaining eligible goals currently have in-flight Judges; wait briefly.
                  claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
                  await clock.sleep(opts.trialPollMs ?? 200, laneSignal);
                  continue;
                }
                // In hidden-goal polish/repair mode (all public goals met), allow fallback to last public goalId
                // so submit_attempt({ goalId }) works cleanly while prompt spotlights polish/hidden repair.
                assignedGoalId =
                  goalSel?.goalId ?? (allDetPublicMet ? publicGoals.at(-1)?.id : undefined);
                assignedGoalCompeting = goalSel?.competing ?? false;
                if (
                  (curLane?.activeGoalId ?? undefined) !== assignedGoalId ||
                  Boolean(curLane?.activeGoalCompeting) !== assignedGoalCompeting
                ) {
                  const assignRes = await rec
                    .dispatch({
                      type: "lane.goal_assigned",
                      runId,
                      laneId,
                      goalId: assignedGoalId ?? null,
                      competing: assignedGoalCompeting,
                    })
                    .catch(() => null);
                  if (assignRes) {
                    curStateSnap = assignRes.state;
                    liveRunForIdea = curStateSnap.runs[runId] ?? liveRunForIdea;
                  }
                }
                // If redirected from a blocked goal, clear stale WIP from the blocked goal so the lane starts clean
                const prevWipGoal = curLane?.lastPreview?.targetGoalId;
                if (
                  curLane?.wipCommitRef &&
                  assignedGoalId &&
                  prevWipGoal &&
                  prevWipGoal !== assignedGoalId &&
                  blockedGoalSet.has(prevWipGoal)
                ) {
                  await worktrees.clearWipDraftRef(repo.repoId, runId, laneId).catch(() => false);
                  const clrRes = await rec
                    .dispatch({
                      type: "lane.wip_updated",
                      runId,
                      laneId,
                      wipRef: null,
                      wipCommitRef: null,
                      wipTreeHash: null,
                      lastPreview: null,
                      workingPhase: "idle",
                    })
                    .catch(() => null);
                  if (clrRes) {
                    curStateSnap = clrRes.state;
                    liveRunForIdea = curStateSnap.runs[runId] ?? liveRunForIdea;
                  }
                }
              }
            }

            let baseRef: string;
            let parentId: string | undefined;
            let goalBaseSource:
              | "pinned"
              | "idea_forced"
              | "wip_head"
              | "idea_base"
              | "frontier"
              | "epoch_base"
              | undefined;
            const ideaBaseAttemptId =
              claimedIdea && claimedIdea.payload.mode === "hill_climb"
                ? claimedIdea.payload.baseAttemptId
                : undefined;
            const ideaBaseAtt = ideaBaseAttemptId
              ? curStateSnap.attempts[ideaBaseAttemptId]
              : undefined;
            const validIdeaBase =
              ideaBaseAtt &&
              isUsableAttemptBase(liveRunForIdea, ideaBaseAtt, { requireSameEpoch: true })
                ? ideaBaseAtt
                : undefined;

            if (epochManifest.mode === "goal") {
              const resolved = resolveGoalExecutionBase(curStateSnap, liveRunForIdea, {
                laneId,
                ...(claimedIdea ? { idea: claimedIdea } : {}),
                judgeEpoch: coordinatorEpoch,
              });
              baseRef = resolved.baseCommitRef === "HEAD" ? startupBaseRef : resolved.baseCommitRef;
              parentId = resolved.baseAttemptId;
              goalBaseSource = resolved.source;
            } else {
              const champId = liveRunForIdea.championAttemptId;
              if (validIdeaBase?.commitRef) {
                baseRef = validIdeaBase.commitRef;
                parentId = validIdeaBase.attemptId;
              } else {
                baseRef =
                  (champId ? curStateSnap.attempts[champId]?.commitRef : undefined) ??
                  liveRunForIdea.epochBaseCommitRef ??
                  startupBaseRef;
                parentId = champId ?? liveRunForIdea.epochBaseAttemptId;
              }
            }
            // Detect Goal frontier rollback / owner frontier pin change / forced base switch -> reset lane session generation
            const curFrontierGen = liveRunForIdea.frontierGeneration ?? 0;
            const curFrontierPinGen = liveRunForIdea.frontierPinGeneration ?? 0;
            if (curFrontierPinGen !== lastSeenFrontierPinGen) {
              // Explicit owner frontier pin / rollback: clear stale WIP draft before bumping session gen
              if (liveRunForIdea.lanes[laneId]?.wipCommitRef) {
                await worktrees.clearWipDraftRef(repo.repoId, runId, laneId).catch(() => false);
                const clrPinRes = await rec
                  .dispatch({
                    type: "lane.wip_updated",
                    runId,
                    laneId,
                    wipRef: null,
                    wipCommitRef: null,
                    wipTreeHash: null,
                    wipBaseCommitRef: null,
                    wipBaseAttemptId: null,
                    lastPreview: null,
                    workingPhase: "idle",
                  })
                  .catch(() => null);
                if (clrPinRes) {
                  curStateSnap = clrPinRes.state;
                  liveRunForIdea = curStateSnap.runs[runId] ?? liveRunForIdea;
                }
              }
              bumpLaneSessionGen(runId, laneId);
              lastSeenFrontierPinGen = curFrontierPinGen;
            } else if (
              epochManifest.mode === "goal" &&
              !liveRunForIdea.lanes[laneId]?.wipCommitRef &&
              lastAttemptCommitRef !== undefined &&
              baseRef !== lastAttemptCommitRef &&
              (baseRef === (liveRunForIdea.epochBaseCommitRef ?? "HEAD") ||
                goalBaseSource === "idea_forced" ||
                goalBaseSource === "idea_base" ||
                goalBaseSource === "frontier" ||
                goalBaseSource === "pinned")
            ) {
              bumpLaneSessionGen(runId, laneId);
            }
            const epochBaseRef =
              liveRunForIdea.epochBaseCommitRef ??
              liveRunForIdea.epochBaseline?.baseCommitRef ??
              startupBaseRef;
            const cumulativeDiffStat =
              epochManifest.mode === "goal" && baseRef !== epochBaseRef
                ? await worktrees.diffStat(repo.repoId, epochBaseRef, baseRef).catch(() => null)
                : null;
            const enableWorkerPreview =
              (epochManifest.mode === "goal" || epochManifest.mode === "hill_climb") &&
              hasWorkerPreviewDevice;
            const workerProbeEnabled =
              enableWorkerPreview &&
              liveRunForIdea.config.parallelism?.workerProbe !== false &&
              workerMachine.wallPlugin !== "wall-host" &&
              workerMachine.wallPlugin !== "host" &&
              workerMachine.wallPlugin !== "wall-tools";
            const useWipHandoff = wipHandoffLanes.delete(laneKey);
            const { instructions, prompt } = buildWorkerPrompts(
              curManifest,
              liveRunForIdea,
              thisAttemptSeq,
              curStateSnap,
              {
                laneId,
                baseCommitRef: baseRef,
                ...(parentId !== undefined ? { baseAttemptId: parentId } : {}),
                ...(cumulativeDiffStat ? { cumulativeDiffStat } : {}),
                ...(claimedIdea ? { claimedIdea } : {}),
                enableWorkerPreview,
                ...(assignedGoalId ? { activeGoalId: assignedGoalId } : {}),
                ...(assignedGoalCompeting ? { activeGoalCompeting: true } : {}),
                ...(claimedIdea?.ideaId ? { activeIdeaId: claimedIdea.ideaId } : {}),
                workerDeviceLabel,
                judgeDeviceLabel,
                workerProbeEnabled,
                ...(useWipHandoff ? { wipHandoff: true } : {}),
                ...(zeroActionStreak > 0 ? { zeroActionStreak } : {}),
                resolvedNeedNotes,
              },
            );
            const specOverride = recovery.activeSpecOverride(liveRunForIdea.config, laneId);
            const effectiveJobTimeoutMs =
              opts.jobTimeoutMs ?? curManifest.limits?.timeoutMs ?? epochManifest.limits?.timeoutMs;
            const targetGoalIds = assignedGoalId
              ? [assignedGoalId]
              : claimedIdea?.payload.mode === "goal"
                ? claimedIdea.payload.targetGoalIds
                : undefined;
            const curSessionGen = getLaneSessionGen(runId, laneId);
            const cKey = `${runId}:${laneId}:g${curSessionGen}`;
            const priorSessionCompaction = laneCompaction.get(cKey);
            const persistentSessionId = laneSessionId(
              runId,
              laneId,
              coordinatorEpoch,
              curSessionGen,
            );
            const baseReq = {
              runId,
              laneId,
              attemptId,
              repoId: repo.repoId,
              baseRef,
              parentId,
              machineId: curMachine.machineId,
              deviceIds,
              editablePaths: curManifest.editable_paths,
              instructions,
              prompt,
              snapshotDir: snapshot.dir,
              campaignRevision: attemptRevision,
              judgeEpoch: coordinatorEpoch,
              judgeDigest: snapshot.digest,
              runSignal: laneSignal,
              sessionId: persistentSessionId,
              resumeSession: true,
              ...(priorSessionCompaction ? { priorSessionCompaction } : {}),
              enableWorkerPreview,
              hasWorkerPreviewDevice,
              workerDeviceLabel,
              judgeDeviceLabel,
              ...(epochManifest.build ? { build: epochManifest.build } : {}),
              ...(epochManifest.check ? { check: epochManifest.check } : {}),
              ...(epochManifest.buildWatchPaths?.length
                ? { buildWatchPaths: epochManifest.buildWatchPaths }
                : {}),
              ...(epochManifest.checkWatchPaths?.length
                ? { checkWatchPaths: epochManifest.checkWatchPaths }
                : {}),
              ...(epochManifest.score?.metric ? { scoreMetric: epochManifest.score.metric } : {}),
              ...(asyncJudge ? { asyncJudge: true } : {}),
              visibleCases: Object.keys(snapshot.visibleCases),
              ...(claimedIdea
                ? {
                    ideaId: claimedIdea.ideaId,
                    ...(claimedIdea.claimToken !== undefined
                      ? { ideaClaimToken: claimedIdea.claimToken }
                      : {}),
                  }
                : {}),
              ...(targetGoalIds?.length ? { targetGoalIds } : {}),
              frontierGeneration: curFrontierGen,
              ...(goalBaseSource === "idea_forced" ? { forceBase: true } : {}),
              resourceLease: judgeLease,
              workerPreviewLease,
              workerPreviewMachineId: workerMachine.machineId,
              ...(effectiveJobTimeoutMs !== undefined ? { timeoutMs: effectiveJobTimeoutMs } : {}),
              ...(epochManifest.runtime ? { runtime: epochManifest.runtime } : {}),
              ...(specOverride ? { specOverride } : {}),
            };

            if (laneResetBarrier.has(laneKey)) {
              claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
              await releaseClaimedIdea("lane_reset", true);
              if (await awaitLaneResetPaused()) break;
              continue;
            }
            inFlightLaneRevisions.set(laneId, attemptRevision);
            syncActiveCampaignRevision();
            try {
              const trialP =
                epochManifest.mode === "goal"
                  ? engine.runGoalAttempt({
                      ...baseReq,
                      goals: epochManifest.goals ?? [],
                      reviewPanel: epochManifest.reviewPanel,
                      ...(epochManifest.guards?.length ? { guards: epochManifest.guards } : {}),
                      ...(epochManifest.build ? { build: epochManifest.build } : {}),
                      ...(epochManifest.check ? { check: epochManifest.check } : {}),
                      ...(epochManifest.goalValidation
                        ? { goalValidation: epochManifest.goalValidation }
                        : {}),
                      ...(epochManifest.globalTriggerPaths?.length
                        ? { globalTriggerPaths: epochManifest.globalTriggerPaths }
                        : {}),
                      ...(epochManifest.judge?.hidden?.hiddenFeedback
                        ? { hiddenFeedback: epochManifest.judge.hidden.hiddenFeedback }
                        : {}),
                    })
                  : engine.runHillClimbAttempt({
                      ...baseReq,
                      direction: epochManifest.score?.direction ?? "min",
                      scale: epochManifest.score?.scale,
                      deterministic: epochManifest.score?.deterministic,
                      minEffect: curManifest.score?.minEffect,
                      equivalenceBand: curManifest.score?.equivalenceBand,
                      blocks: opts.hillClimbBlocks ?? curManifest.score?.maxBlocks ?? 4,
                      ...(opts.hillClimbBlocks === undefined || opts.hillClimbBlocks >= 4
                        ? { maxBlocks: curManifest.score?.maxBlocks ?? opts.hillClimbBlocks ?? 4 }
                        : {}),
                      heldOutCases: Object.keys(snapshot.hiddenCases),
                      ...(epochManifest.judge?.hidden?.repo ||
                      epochManifest.judge?.hidden?.mounts?.length ||
                      Object.keys(snapshot.hiddenCases).length > 0
                        ? { hasHiddenJudge: true }
                        : {}),
                      ...(epochManifest.judge?.hidden?.hiddenFeedback
                        ? { hiddenFeedback: epochManifest.judge.hidden.hiddenFeedback }
                        : {}),
                      ...((curManifest.extensions ?? epochManifest.extensions)
                        ? { campaignExtensions: curManifest.extensions ?? epochManifest.extensions }
                        : {}),
                      ...(epochManifest.guards?.length ? { guards: epochManifest.guards } : {}),
                      ...(curManifest.secondaryMetrics?.length
                        ? { secondaryMetrics: curManifest.secondaryMetrics }
                        : {}),
                      ...((curManifest.informationalMetrics ?? curManifest.tertiaryMetrics)?.length
                        ? {
                            informationalMetrics:
                              curManifest.informationalMetrics ?? curManifest.tertiaryMetrics,
                          }
                        : {}),
                    });
              const onDone = (r: Awaited<typeof trialP>) => {
                const ar0 = r.abortedBySwitch && "turnAbortReason" in r ? r.turnAbortReason : "";
                if (
                  ar0 === "lane_reset_discard" &&
                  laneResetBarrier.has(laneKey) &&
                  "shelvedWip" in r &&
                  r.shelvedWip
                )
                  resetShelvedWip.set(laneKey, r.shelvedWip);
              };
              const done = trialP.then(onDone, () => undefined);
              setSlotTrialDone(runSlots.get(runId), laneId, done);
              let res: Awaited<typeof trialP>;
              try {
                res = await trialP;
              } finally {
                setSlotTrialDone(runSlots.get(runId), laneId, undefined);
              }
              const rotateOnce = (ctx: string, fb: string) => {
                const g = bumpLaneSessionGen(runId, laneId);
                wipHandoffLanes.add(laneKey);
                const rr = "sessionRotateReason" in res ? res.sessionRotateReason : undefined;
                const rsn = typeof rr === "string" ? rr : fb;
                log(`run ${runId} lane ${laneId} rotating worker session ${ctx} to g${g} (${rsn})`);
              };
              const ar = "turnAbortReason" in res ? res.turnAbortReason : undefined;
              const isReset = Boolean(
                res.abortedBySwitch && typeof ar === "string" && ar.startsWith("lane_reset_"),
              );
              if (!isReset) {
                const tc =
                  "turnCompactions" in res && typeof res.turnCompactions === "number"
                    ? res.turnCompactions
                    : 0;
                const p = laneCompaction.get(cKey);
                if (tc > 0 || p) {
                  const consec = tc > 0 ? (p?.consecutiveCompactingTurns ?? 0) + 1 : 0;
                  laneCompaction.set(cKey, {
                    compactions: (p?.compactions ?? 0) + tc,
                    consecutiveCompactingTurns: consec,
                  });
                }
              }
              const onSwitch = (bump: boolean) => {
                if (bump) bumpLaneSessionGen(runId, laneId);
                recovery.recordSwitch();
                publishLive(runId, { type: "control.attempt_switched", attemptId });
              };
              if (res.abortedBySwitch) {
                claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
                zeroActionStreak = 0;
                if (isReset) {
                  if (await awaitLaneResetPaused()) break;
                  continue;
                }
                const rot = "sessionRotateNeeded" in res && res.sessionRotateNeeded;
                if (rot) rotateOnce("on switch", "context_saturated");
                await releaseClaimedIdea("aborted_by_model_switch", true);
                onSwitch(!rot);
                continue;
              }
              if ("turnOutcome" in res && res.turnOutcome !== undefined) {
                claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
                recovery.recordWipTurn();
                const isContextFull =
                  res.turnOutcome === "wip_checkpointed" &&
                  "contextFull" in res &&
                  res.contextFull === true;
                const isZeroAction =
                  !isContextFull &&
                  res.turnOutcome === "wip_checkpointed" &&
                  "zeroActionTurn" in res &&
                  res.zeroActionTurn === true;
                if (isZeroAction) {
                  zeroActionStreak += 1;
                  if (zeroActionStreak >= 2 && zeroActionStreak % 2 === 0) {
                    const lr = rec.getState().runs[runId];
                    const bCfg = resolveBreakerConfig(lr?.config ?? curRun.config);
                    const lastAt = lr?.teacherLastStartedAt ?? lr?.teacherLastCompletedAt;
                    const ready =
                      lr &&
                      !lr.teacherRun &&
                      !lr.advisorsPaused &&
                      (lastAt === undefined || clock.now() - lastAt >= bCfg.advisorCooldownMs);
                    if (ready) {
                      const ev = {
                        type: "teacher.triggered" as const,
                        runId,
                        token: `teacher:${runId}:zero_action:${clock.now()}:${laneId}`,
                        leaseUntil: clock.now() + bCfg.teacherLeaseMs,
                        reason: "worker_zero_action",
                        targetId: laneId,
                      };
                      await rec.dispatch(ev).catch(() => undefined);
                    }
                  }
                } else {
                  zeroActionStreak = 0;
                }
                if (res.turnOutcome === "discarded") {
                  const nextGen = bumpLaneSessionGen(runId, laneId);
                  wipHandoffLanes.delete(laneKey);
                  log(
                    `run ${runId} lane ${laneId} rotating worker session after discard_wip to g${nextGen}`,
                  );
                } else if (isContextFull) rotateOnce("on context_full", "context_full");
                else if ("sessionRotateNeeded" in res && res.sessionRotateNeeded)
                  rotateOnce(`after ${res.turnOutcome}`, "context_saturated");
                const laneBlocked =
                  res.turnOutcome === "escalated" ||
                  ("laneBlocked" in res && res.laneBlocked === true);
                publishLive(runId, {
                  type: "control.wip_turn",
                  attemptId,
                  laneId,
                  turnOutcome: res.turnOutcome,
                  ...(laneBlocked ? { laneBlocked: true } : {}),
                  ...(isZeroAction ? { zeroActionTurn: true, zeroActionStreak } : {}),
                });
                if (rec.getState().runs[runId]?.lanes[laneId]?.status === "paused") break;
                if (isZeroAction && zeroActionStreak >= 2) {
                  const delayMs = computeZeroActionBackoffMs(zeroActionStreak);
                  const { reason: wakeRsn } = await sleepOnSlot(delayMs, false, true);
                  if (handle.draining || laneSignal.aborted || signal.aborted || closed) break;
                  if (wakeRsn?.startsWith("lane_reset_")) {
                    zeroActionStreak = 0;
                    if (await awaitLaneResetPaused()) break;
                  } else if (wakeRsn === "apply_now") {
                    zeroActionStreak = 0;
                    onSwitch(true);
                  } else if (wakeRsn === "need_resolved") zeroActionStreak = 0;
                }
                continue;
              }
              zeroActionStreak = 0;
              if (
                "sessionRotateNeeded" in res &&
                res.sessionRotateNeeded === true &&
                getLaneSessionGen(runId, laneId) === curSessionGen
              )
                rotateOnce("after submit", "context_saturated");
              if ("commitRef" in res && typeof res.commitRef === "string" && res.commitRef) {
                lastAttemptCommitRef = res.commitRef;
              }
              if ("asyncJudgePending" in res && res.asyncJudgePending && "judgeDone" in res) {
                recovery.recordSuccess();
                const judgeTask: Promise<void> = res.judgeDone
                  .then(async (jRes) => {
                    await handleJudgeOutcome(jRes, attemptId, laneId, curManifest);
                  })
                  .catch((jErr) => {
                    claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
                    if (!closed && !signal.aborted) {
                      log(`run ${runId} async judge error (${attemptId}): ${errMsg(jErr)}`);
                    }
                  })
                  .finally(() => {
                    inFlightJudges.delete(judgeTask);
                  });
                inFlightJudges.add(judgeTask);
                continue;
              }
              recovery.recordSuccess();
              const outcomeRes = await handleJudgeOutcome(res, attemptId, laneId, curManifest);
              if (outcomeRes.stopLane) break;
            } catch (err) {
              if (err instanceof ControlShutdownDetachError) break;
              claimedAttempts = Math.max(completedAttempts, claimedAttempts - 1);
              await releaseClaimedIdea(errMsg(err).slice(0, 200), true);
              if (laneSignal.aborted || signal.aborted || closed) break;
              if (await handleModelBlock(err, attemptId)) break;
              const errDetails =
                isThermiteError(err) && err.details && typeof err.details === "object"
                  ? (err.details as Record<string, unknown>)
                  : null;
              const prov = errDetails?.model as AttemptModelProvenance | undefined;
              const latestConfig = rec.getState().runs[runId]?.config ?? curRun.config;
              const decision = recovery.onError({
                err,
                config: latestConfig,
                laneId,
                provenance: prov,
              });
              const message = errMsg(err);
              if (decision.action === "block") {
                if (await handleModelBlock(err, attemptId)) break;
              } else if (decision.action === "backoff") {
                log(
                  `run ${runId} attempt ${attemptId} transient model/stream error (${decision.streak}/${decision.maxErrors}); retrying in ${decision.delayMs}ms: ${message}`,
                );
                publishLive(runId, {
                  type: "control.trial_error",
                  attemptId,
                  laneId,
                  message,
                  transient: true,
                  retryInMs: decision.delayMs,
                  streak: decision.streak,
                  maxErrors: decision.maxErrors,
                  usingFallback: decision.usingFallback,
                });
                const { ok: completedWait, reason: wakeReason } = await sleepOnSlot(
                  decision.delayMs,
                  true,
                  false,
                );
                if (laneSignal.aborted || signal.aborted || closed) break;
                if (!completedWait) {
                  if (wakeReason?.startsWith("lane_reset_")) {
                    if (await awaitLaneResetPaused()) break;
                    continue;
                  }
                  bumpLaneSessionGen(runId, laneId);
                  recovery.recordSwitch();
                  publishLive(runId, { type: "control.attempt_switched", attemptId });
                }
                continue;
              } else if (decision.action === "failover") {
                const toModel = formatModelSpecLabel(decision.fallbackSpec);
                log(
                  `run ${runId} failing over lane ${laneId} from ${decision.fromModel} to fallback model ${toModel} after ${decision.streak} transient errors: ${message}`,
                );
                publishLive(runId, {
                  type: "control.trial_error",
                  attemptId,
                  laneId,
                  message,
                  transient: true,
                  streak: decision.streak,
                  maxErrors: decision.maxErrors,
                  failingOverTo: decision.fallbackSpec,
                });
                publishLive(runId, {
                  type: "control.model_fallback",
                  attemptId,
                  laneId,
                  fromModel: decision.fromModel,
                  fallbackModel: decision.fallbackSpec,
                  reason: "transient_stream_error",
                  error: message,
                });
                continue;
              } else if (decision.action === "pause") {
                log(
                  `run ${runId} attempt ${attemptId} error (${decision.streak}/${decision.maxErrors}): ${message}`,
                );
                publishLive(runId, {
                  type: "control.trial_error",
                  attemptId,
                  laneId,
                  message,
                  ...(decision.reason === "transient_model_error"
                    ? {
                        transient: true,
                        streak: decision.streak,
                        maxErrors: decision.maxErrors,
                        usingFallback: decision.usedFallback,
                      }
                    : {}),
                });
                if (decision.reason === "transient_model_error") {
                  publishLive(runId, {
                    type: "control.blocked",
                    reason: decision.reason,
                    attemptId,
                    laneId,
                    ...(prov ? { model: prov } : {}),
                    summary: decision.summary,
                  });
                }
                await blockRun(runId, decision.summary, decision.tag, decision.reason);
                break;
              } else {
                log(
                  `run ${runId} attempt ${attemptId} error (${decision.streak}/${decision.maxErrors}): ${message}`,
                );
                publishLive(runId, { type: "control.trial_error", attemptId, laneId, message });
              }
            } finally {
              inFlightLaneRevisions.delete(laneId);
              syncActiveCampaignRevision();
            }
            if (handle.draining) break;
            await sleep(opts.trialPollMs ?? 200, laneSignal);
          }
        };

        const topology: LaneTopologyEntry[] = computeDesiredCodeTopology(
          initialRun,
          activeManifest,
        );

        const spawnLane = (
          laneId: string,
          preferredMachineId?: string,
          poolId?: string,
        ): boolean => {
          if (exitingLanesLoop || runScope.closed || signal.aborted || closed) return false;
          const existing = lanes.get(laneId);
          if (existing) {
            if (existing.draining) {
              existing.draining = false;
              existing.preferredMachineId = preferredMachineId;
              existing.poolId = poolId;
              return true;
            }
            existing.preferredMachineId = preferredMachineId;
            existing.poolId = poolId;
            return false;
          }
          const curRun = rec.getState().runs[runId];
          if (curRun?.status !== "running" || curRun.lanes[laneId]?.status === "paused") {
            return false;
          }
          const laneScope = runScope.fork(`lane:${laneId}`);
          const handle: LaneHandle = {
            laneId,
            ...(preferredMachineId ? { preferredMachineId } : {}),
            ...(poolId ? { poolId } : {}),
            draining: false,
            laneScope,
            done: Promise.resolve(),
          };
          lanes.set(laneId, handle);
          handle.done = runLaneLoop(laneId, handle, laneScope).finally(async () => {
            clearSlotTurn(runSlots.get(runId), laneId);
            if (lanes.get(laneId) === handle) lanes.delete(laneId);
            await laneScope.close("lane_exit").catch(() => {});
            if (handle.respawnRequested && !handle.draining && !closed && !signal.aborted) {
              const liveRun = rec.getState().runs[runId];
              if (liveRun?.status === "running" && liveRun.lanes[laneId]?.status !== "paused") {
                const slotNow = runSlots.get(runId);
                if (slotNow && slotNow.state === "running" && slotNow.runScope === runScope) {
                  const entry = slotNow.topology.find((t) => t.laneId === laneId);
                  if (!entry || !spawnLane(entry.laneId, entry.preferredMachineId, entry.poolId)) {
                    slotNow.restartQueued = true;
                  }
                }
              }
            }
          });
          return true;
        };

        const reconcileCodeTopology = (
          nextRun: RunState,
          applyMode: ModelApplyMode = "next_attempt",
        ) => {
          if (runScope.closed || signal.aborted || closed || nextRun.status !== "running") return;
          if (exitingLanesLoop) {
            const curSlotRef = runSlots.get(runId);
            if (curSlotRef && curSlotRef.state === "running" && curSlotRef.runScope === runScope) {
              curSlotRef.restartQueued = true;
            }
            return;
          }
          const nextMf = refreshManifest(nextRun) ?? activeManifest;
          const nextTopo = computeDesiredCodeTopology(nextRun, nextMf);
          const curSlotRef = runSlots.get(runId);
          if (curSlotRef && curSlotRef.state === "running" && curSlotRef.runScope === runScope) {
            curSlotRef.topology = nextTopo;
          }
          const desiredById = new Map(nextTopo.map((e) => [e.laneId, e]));
          for (const [lid, handle] of lanes) {
            const desired = desiredById.get(lid);
            if (desired) {
              handle.draining = false;
              handle.preferredMachineId = desired.preferredMachineId;
              handle.poolId = desired.poolId;
            } else {
              handle.draining = true;
              if (applyMode === "apply_now") {
                handle.activeTurn?.abort("lane_removed");
                void handle.laneScope.close("lane_removed").catch(() => {});
              }
            }
          }
          for (const entry of nextTopo) {
            if (!lanes.has(entry.laneId)) {
              spawnLane(entry.laneId, entry.preferredMachineId, entry.poolId);
            }
          }
        };

        await emitStartupStage("ready");
        if (signal.aborted || closed) return;
        const curSlot = runSlots.get(runId);
        const pendingCodeReconcile =
          curSlot && curSlot.state === "preparing" && curSlot.runScope === runScope
            ? curSlot.pendingReconcile
            : undefined;
        if (curSlot && curSlot.state === "preparing" && curSlot.runScope === runScope) {
          runSlots.set(runId, {
            state: "running",
            epoch: coordinatorEpoch,
            runScope,
            lanes,
            fallbackTurns: curSlot.fallbackTurns,
            topology,
            spawnLane,
            reconcileTopology: reconcileCodeTopology,
            restartQueued: curSlot.restartQueued,
            done: curSlot.done,
          });
        }

        for (const entry of topology) {
          spawnLane(entry.laneId, entry.preferredMachineId, entry.poolId);
        }
        if (pendingCodeReconcile) {
          reconcileCodeTopology(
            rec.getState().runs[runId] ?? initialRun,
            pendingCodeReconcile.applyMode,
          );
        }
        while (lanes.size > 0) {
          await Promise.allSettled([...lanes.values()].map((h) => h.done));
        }
        exitingLanesLoop = true;
        while (inFlightJudges.size > 0) {
          await Promise.allSettled([...inFlightJudges]);
        }
        const finalMax = effectiveMaxAttempts(rec.getState().runs[runId]);
        if (finalMax !== undefined && completedAttempts >= finalMax) {
          await markCompletedOnce("max_attempts_reached");
        }
      } finally {
        exitingLanesLoop = true;
        while (inFlightJudges.size > 0) {
          await Promise.allSettled([...inFlightJudges]);
        }
        onTurnDone(runId);
        await snapshot.cleanup().catch(() => {});
        if (
          needsCoordinatorRestart &&
          !signal.aborted &&
          !closed &&
          rec.getState().runs[runId]?.status === "running"
        ) {
          const cur = runSlots.get(runId);
          if (cur && cur.state !== "idle" && cur.runScope === runScope) {
            if (cur.state === "draining") cur.restartAfterDrain = true;
            else cur.restartQueued = true;
          }
        }
      }
    };

    const startRunLoop = (runId: string) => {
      if (closed) return;
      const existing = runSlots.get(runId);
      if (existing && existing.state !== "idle") {
        if (existing.state === "draining") existing.restartAfterDrain = true;
        return;
      }
      const runScope = rootScope.fork(`run:${runId}`);
      const slot: RunCoordinatorSlot = {
        state: "preparing",
        runScope,
        fallbackTurns: new Map(),
        restartQueued: false,
        done: Promise.resolve(),
      };
      const done = runCoordinator(runId, runScope)
        .catch(async (err) => {
          if (!runScope.signal.aborted && !closed) {
            const message = errMsg(err);
            log(`run ${runId} coordinator error: ${message}`);
            publishLive(runId, { type: "control.error", message });
            await blockRun(
              runId,
              `Run failed unexpectedly: ${message}`,
              "error",
              "coordinator_error",
            ).catch((blockErr) => {
              log(`run ${runId} failed to pause after error: ${errMsg(blockErr)}`);
            });
          }
        })
        .finally(async () => {
          await runScope.close("coordinator_exit").catch(() => {});
          const cur = runSlots.get(runId);
          let shouldRestart = false;
          if (cur && cur.state !== "idle" && cur.runScope === runScope) {
            shouldRestart = cur.state === "draining" ? cur.restartAfterDrain : cur.restartQueued;
            runSlots.delete(runId);
            activeRunRevisions.delete(runId);
          }
          if (!closed && shouldRestart && recordRef?.getState().runs[runId]?.status === "running") {
            startRunLoop(runId);
          }
        });
      slot.done = done;
      runSlots.set(runId, slot);
    };
    const stopRunLoop = (runId: string, reason: string) => {
      const existing = runSlots.get(runId);
      if (!existing || existing.state === "idle") return;
      abortSlotTurns(existing, reason);
      if (existing.state === "draining") {
        existing.restartAfterDrain = false;
        return;
      }
      runSlots.set(runId, {
        state: "draining",
        runScope: existing.runScope,
        restartAfterDrain: false,
        done: existing.done,
      });
      void existing.runScope.close(reason);
    };
    const ensureLaneSpawned = (runId: string, laneId: string) => {
      if (closed) return;
      const existing = runSlots.get(runId);
      if (!existing || existing.state === "idle") {
        startRunLoop(runId);
        return;
      }
      if (existing.state === "draining") {
        existing.restartAfterDrain = true;
        return;
      }
      if (existing.state === "preparing") {
        return;
      }
      const existingHandle = existing.lanes.get(laneId);
      if (existingHandle) {
        existingHandle.respawnRequested = true;
        return;
      }
      const entry = existing.topology.find((t) => t.laneId === laneId);
      if (entry) {
        if (!existing.spawnLane(entry.laneId, entry.preferredMachineId, entry.poolId)) {
          existing.restartQueued = true;
        }
      } else {
        existing.restartQueued = true;
      }
    };
    const ensureAllLanesSpawned = (runId: string) => {
      if (closed) return;
      const existing = runSlots.get(runId);
      if (!existing || existing.state === "idle") {
        startRunLoop(runId);
        return;
      }
      if (existing.state === "draining") {
        existing.restartAfterDrain = true;
        return;
      }
      if (existing.state === "running") {
        for (const entry of existing.topology) {
          const existingHandle = existing.lanes.get(entry.laneId);
          if (existingHandle) {
            existingHandle.respawnRequested = true;
          } else if (!existing.spawnLane(entry.laneId, entry.preferredMachineId, entry.poolId)) {
            existing.restartQueued = true;
          }
        }
      }
    };
    const onLaneReset: OnLaneReset = async (inp) => {
      const { runId, laneId, mode, note, reason, actor, nowMs } = inp;
      const mkD = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };
      const [prevLock, gate] = [laneResetLocks.get(runId) ?? Promise.resolve(), mkD()];
      const tail = prevLock.then(() => gate.promise);
      laneResetLocks.set(runId, tail);
      await prevLock;
      try {
        const rec = recordRef;
        if (!rec) throw new ThermiteError("CONFLICT", "Control record is not initialized.");
        const plan = validateLaneResetRequest(rec.getState(), { runId, laneId, mode, note });
        const [barriers, aborted] = [new Map<string, () => void>(), new Map<string, boolean>()];
        for (const lid of plan.actionableLaneIds) {
          const d = mkD();
          laneResetBarrier.set(`${runId}:${lid}`, d.promise);
          barriers.set(`${runId}:${lid}`, d.resolve);
        }
        try {
          if (mode !== "resume" && plan.actionableLaneIds.length > 0) {
            const slot = runSlots.get(runId);
            const liveRun = rec.getState().runs[runId];
            const tag = { fresh_session: "fresh", discard_wip: "discard", pause: "pause" }[mode];
            const abortRsn = `lane_reset_${tag}`;
            const abortLanes: string[] = [];
            const waits = plan.actionableLaneIds.flatMap((lid) => {
              const td = getSlotTrialDone(slot, lid);
              const fb = slot && "fallbackTurns" in slot ? slot.fallbackTurns.get(lid) : undefined;
              const at = slot?.state === "running" ? (slot.lanes.get(lid)?.activeTurn ?? fb) : fb;
              if (!at && liveRun?.lanes[lid]?.workingPhase === "awaiting_verdict") {
                aborted.set(lid, false);
                return [];
              }
              resetShelvedWip.delete(`${runId}:${lid}`);
              laneResetAbort.set(`${runId}:${lid}`, abortRsn);
              abortLanes.push(lid);
              aborted.set(lid, Boolean(td || (at && !at.signal.aborted)));
              return td ? [td] : [];
            });
            if (abortLanes.length > 0) abortSlotTurns(slot, abortRsn, abortLanes);
            if (waits.length > 0) {
              const ac = new AbortController();
              await Promise.race([Promise.all(waits), clock.sleep(5_000, ac.signal)]);
              ac.abort();
            }
          }
          const shelveWip = async (
            lid: string,
            liveRun?: RunState,
            liveLane?: RunState["lanes"][string],
          ) => {
            const key = `${runId}:${lid}`;
            const rawShelved = resetShelvedWip.get(key);
            let shelved = rawShelved && reason ? { ...rawShelved, reason } : rawShelved;
            resetShelvedWip.delete(key);
            const repoId = resolveEffectiveRepoIdForRun(liveRun);
            if (!shelved && repoId) {
              const rd = await worktrees.readWipDraftRef(repoId, runId, lid).catch(() => null);
              const draft = rd?.commitRef ?? liveLane?.wipCommitRef;
              const seq = (liveLane?.shelvedCount ?? 0) + 1;
              const ref = draft
                ? await worktrees.pinShelvedWipRef(repoId, runId, lid, seq, draft).catch(() => null)
                : null;
              if (ref) {
                const lp = liveLane?.lastPreview;
                shelved = {
                  seq,
                  ref,
                  reason: reason || "operator_discard_wip",
                  at: nowMs,
                  ...(lp?.primary != null && { primary: lp.primary }),
                  ...(lp?.baselinePrimary != null && { baselinePrimary: lp.baselinePrimary }),
                  ...(lp?.relativeDeltaPct != null && { relativeDeltaPct: lp.relativeDeltaPct }),
                  ...(liveLane?.workerDeviceLabel && { deviceLabel: liveLane.workerDeviceLabel }),
                };
              }
              if (!draft || ref)
                await worktrees.clearWipDraftRef(repoId, runId, lid).catch(() => false);
            }
            return shelved;
          };
          const postReset = (lid: string, st: ControlState, gen: number) => {
            const [key, r] = [`${runId}:${lid}`, st.runs[runId]];
            const l = r?.lanes[lid];
            laneSessionGen.set(key, gen);
            clearLaneCompaction(runId, lid);
            if (mode === "fresh_session" && l?.wipCommitRef) wipHandoffLanes.add(key);
            else if (mode !== "pause") wipHandoffLanes.delete(key);
            if (mode === "resume" && r?.status === "running" && l?.status === "active")
              ensureLaneSpawned(runId, lid);
            if (!note || mode === "pause") return false;
            steeringRegistry.queuePendingSteer(runId, {
              laneId: lid,
              data: note,
              actor,
              atMs: nowMs,
            });
            return true;
          };
          const getGen = (lid: string) => getLaneSessionGen(runId, lid);
          const execOpts = { runId, mode, actor, reason, aborted, getGen, shelveWip, postReset };
          const lanes = await executeLaneResetPlan(rec, plan, execOpts);
          const lid1 = lanes.length === 1 ? lanes[0]?.laneId : undefined;
          const baseEv = { type: "control.lane_reset", runId, mode, lanes };
          publishLive(runId, lid1 ? { ...baseEv, laneId: lid1 } : baseEv);
          return { runId, mode, lanes };
        } finally {
          for (const [k, rel] of barriers) {
            laneResetAbort.delete(k);
            laneResetBarrier.delete(k);
            rel();
          }
        }
      } finally {
        gate.resolve();
        if (laneResetLocks.get(runId) === tail) laneResetLocks.delete(runId);
      }
    };
    const reconcileRunTopology = (runId: string, applyMode: ModelApplyMode = "next_attempt") => {
      if (closed) return;
      const curRun = recordRef?.getState().runs[runId];
      if (curRun?.status !== "running") return;
      const existing = runSlots.get(runId);
      if (!existing || existing.state === "idle") {
        startRunLoop(runId);
        return;
      }
      if (existing.state === "draining") {
        existing.restartAfterDrain = true;
        return;
      }
      if (existing.state === "preparing") {
        existing.pendingReconcile = { applyMode };
        return;
      }
      existing.reconcileTopology(curRun, applyMode);
    };
    const scheduleRunHandoff = (runId: string, reason: string | undefined) => {
      if (closed || !recordRef) return;
      const rec = recordRef;
      const curState = rec.getState();
      const completedRun = curState.runs[runId];
      if (!completedRun || completedRun.handoffRef) return;
      void rootScope.spawn(
        `record-handoff:${runId}`,
        async () => {
          if (closed) return;
          const liveState = rec.getState();
          const liveRun = liveState.runs[runId];
          if (!liveRun || liveRun.handoffRef) return;
          const manifest = liveRun.campaignYaml
            ? parseCampaignYaml(liveRun.campaignYaml).manifest
            : undefined;
          let repoId = resolveEffectiveRepoIdForRun(liveRun);
          let bareRepoPath: string | null = null;
          if (repoId) {
            const perRunPath = worktrees.resolveRunBareRepoPath(runId);
            if (existsSync(join(perRunPath, "HEAD"))) {
              bareRepoPath = perRunPath;
              repoId = runId;
            } else {
              const directPath = join(reposDir, `${sanitizeId(repoId, "repo")}.git`);
              if (existsSync(join(directPath, "HEAD"))) bareRepoPath = directPath;
            }
          }
          if (!bareRepoPath) {
            const ensured = await worktrees
              .ensureRunRepo({
                mode: "internal_managed",
                runId,
                campaignId: liveRun.campaignId,
                campaignYaml: liveRun.campaignYaml ?? "",
              })
              .catch(() => null);
            if (ensured) {
              repoId = ensured.repoId;
              bareRepoPath = ensured.bareRepoPath;
              runRepoIds.set(runId, ensured.repoId);
            }
          }
          let gitCommitRef: string | undefined =
            (liveRun.championAttemptId
              ? liveState.attempts[liveRun.championAttemptId]?.commitRef
              : undefined) ?? undefined;
          if (!gitCommitRef && repoId) {
            gitCommitRef =
              (await worktrees.resolveCommitSha(repoId, "HEAD").catch(() => null)) ?? undefined;
          }
          let handoff = buildRunHandoffV1({
            run: liveRun,
            state: liveState,
            manifest,
            completedAt: clock.now(),
            completionReason: reason,
            gitCommitRef,
          });
          const handoffJson = `${JSON.stringify(handoff, null, 2)}\n`;
          if (repoId && bareRepoPath && !handoffWrittenRuns.has(runId)) {
            const committedSha = await commitFilesToRunRepo(
              runId,
              repoId,
              bareRepoPath,
              { [CAMPAIGN_HANDOFF_V1_PATH]: handoffJson },
              `Record campaign handoff (${runId})`,
            ).catch(() => undefined);
            if (committedSha) {
              handoffWrittenRuns.add(runId);
              handoff = buildRunHandoffV1({
                run: liveRun,
                state: liveState,
                manifest,
                completedAt: handoff.completedAt ?? clock.now(),
                completionReason: reason,
                gitCommitRef: committedSha,
              });
            }
          }
          const finalJson = `${JSON.stringify(handoff, null, 2)}\n`;
          const collectionId = liveRun.config.kb?.collectionId;
          if (collectionId) {
            await kb
              .writeItem({
                collectionId,
                runId,
                slot: "records",
                kind: "doc",
                path: CAMPAIGN_HANDOFF_V1_PATH,
                ref: `handoff:${runId}`,
                title: `Campaign handoff (${liveRun.mode})`,
                content: finalJson,
                by: "control",
                meta: {
                  schemaVersion: handoff.schemaVersion,
                  sourceRunId: handoff.sourceRunId,
                  mode: handoff.mode,
                  ...(handoff.gitCommitRef ? { gitCommitRef: handoff.gitCommitRef } : {}),
                },
              })
              .catch(() => undefined);
          }
          await rec
            .dispatch({
              type: "run.handoff_recorded",
              runId,
              handoffRef: CAMPAIGN_HANDOFF_V1_PATH,
              ...(handoff.summary ? { handoffSummary: handoff.summary } : {}),
              handoff,
            })
            .catch((err) => {
              if (!closed) log(`run.handoff_recorded dispatch failed (${runId}): ${errMsg(err)}`);
            });
        },
        {
          onError: (err) => {
            if (!closed) log(`record-handoff error (${runId}): ${errMsg(err)}`);
          },
        },
      );
    };

    const pendingResumes = new Set<Promise<unknown>>();
    const runStartedHookFired = new Set<string>();
    const scheduleRunStartedKickoff = (runId: string) => {
      if (closed || runStartedHookFired.has(runId)) return;
      runStartedHookFired.add(runId);
      void rootScope.spawn(
        `run-started-hook:${runId}`,
        async () => {
          if (closed || !recordRef || !realPluginHost) return;
          const rec = recordRef;
          const liveRun = rec.getState().runs[runId];
          if (liveRun?.status !== "running") return;
          const meta = extractSafeManifestMeta(liveRun.campaignYaml);
          const hasActiveWebTools =
            !(await isOfflineMode().catch(() => true)) &&
            Boolean(realPluginHost.getPlugin("web")) &&
            meta.extensions?.web?.enabled !== false;
          const hookRes = await realPluginHost
            .runHooks(
              "run.started",
              {
                runId,
                campaignId: liveRun.campaignId,
                mode: liveRun.mode,
                ...(meta.objective ? { objective: meta.objective } : {}),
                hasActiveWebTools,
              },
              {
                onError: (failure) => {
                  if (!closed) {
                    log(
                      `plugin hook ${failure.hookId} (${failure.event}) failed: ${failure.error}`,
                    );
                  }
                },
              },
            )
            .catch(() => null);
          if (closed || !hookRes?.triggerTeacher) return;
          const curRun = rec.getState().runs[runId];
          if (curRun?.status !== "running" || curRun.advisorsPaused) return;
          const nowMs = clock.now();
          if (curRun.teacherRun !== undefined && nowMs < curRun.teacherRun.leaseUntil) return;
          const hasEnabledProvider = (await providerStore.listProviders().catch(() => [])).some(
            (p) => p.enabled,
          );
          if (!hasEnabledProvider) return;
          const cfg = resolveBreakerConfig(curRun.config);
          await rec
            .dispatch({
              type: "teacher.triggered",
              runId,
              token: `teacher:${runId}:kickoff:${nowMs.toString(36)}:${randomBytes(3).toString("hex")}`,
              leaseUntil: nowMs + cfg.teacherLeaseMs,
              reason: hookRes.triggerTeacher.reason,
              ...(hookRes.triggerTeacher.topic ? { focusTopic: hookRes.triggerTeacher.topic } : {}),
            })
            .catch(() => undefined);
        },
        {
          onError: (err) => {
            if (!closed) log(`run-started hook error (${runId}): ${errMsg(err)}`);
          },
        },
      );
    };
    const onPersistedEvents = async (events: readonly StoredEvent[], postState: ControlState) => {
      const causalMeta = currentEffectCausalMeta;
      for (const { event: ev } of events) {
        if (ev.type === "run.created") {
          if (ev.campaignYaml) {
            const p = parseCampaignYaml(ev.campaignYaml);
            if (p.manifest?.score?.metric) runScoreMetric.set(ev.runId, p.manifest.score.metric);
          }
          if (ev.initialStatus === "bootstrapping") startBootstrapLoop(ev.runId);
          else {
            startRunLoop(ev.runId);
            scheduleRunStartedKickoff(ev.runId);
          }
        } else if (ev.type === "run.bootstrap_retry") {
          const existing = bootstrapSlots.get(ev.runId);
          if (existing && existing.state !== "idle") {
            stopBootstrapLoop(ev.runId, "retry", true);
          } else {
            bootstrapLogBuffer.clear(ev.runId);
            startBootstrapLoop(ev.runId);
          }
        } else if (ev.type === "run.bootstrap_confirmed") {
          stopBootstrapLoop(ev.runId, "confirmed");
          runLiveBuffer.clear(ev.runId);
          startRunLoop(ev.runId);
          scheduleRunStartedKickoff(ev.runId);
        } else if (ev.type === "run.status_changed") {
          if (ev.status === "running") {
            runsAwaitingBootReconnect.delete(ev.runId);
            runsAutoPausedOfflineMachine.delete(ev.runId);
            clearInfraRecoverTimer(ev.runId);
            infraRecoverAttempts.delete(ev.runId);
            ensureAllLanesSpawned(ev.runId);
          } else {
            runsAwaitingReverify.delete(ev.runId);
            runsAwaitingBootReconnect.delete(ev.runId);
            if (ev.status !== "paused") {
              clearInfraRecoverTimer(ev.runId);
              infraRecoverAttempts.delete(ev.runId);
            }
            if (ev.status !== "paused" || ev.actor?.principalId !== CONTROL_ACTOR.principalId) {
              runsAutoPausedOfflineMachine.delete(ev.runId);
            }
            stopRunLoop(ev.runId, ev.status);
            stopBootstrapLoop(ev.runId, ev.status);
            const scheduleRunBuildCachePrune = (targetRunId: string) => {
              if (closed) return;
              const targetRun = postState.runs[targetRunId];
              let shouldPruneBuildCache = targetRun?.config.mode === "goal";
              if (targetRun?.campaignYaml) {
                try {
                  const parsedClose = parseCampaignYaml(targetRun.campaignYaml);
                  if (parsedClose.manifest) {
                    shouldPruneBuildCache = isBuildCacheEnabledForManifest(parsedClose.manifest);
                  }
                } catch {
                  // Fall back to mode-derived build-cache default if YAML is unparseable.
                }
              }
              if (!shouldPruneBuildCache) return;
              const targetMachines = new Set<string>();
              for (const j of Object.values(postState.jobs)) {
                if (j.runId === targetRunId && j.machineId) targetMachines.add(j.machineId);
              }
              for (const a of getMachineAllocations(targetRun?.config.resources)) {
                if (a.machineId) targetMachines.add(a.machineId);
              }
              if (targetMachines.size === 0) return;
              void rootScope.spawn(
                `prune-run-bcache:${targetRunId}`,
                async () => {
                  const liveMachines = recordRef?.getState().machines ?? postState.machines;
                  for (const mid of targetMachines) {
                    const machine = liveMachines[mid];
                    if (machine?.status !== "online") continue;
                    if (machine.wallPlugin !== "wall-container") continue;
                    await pruneMachineRuntimeCache(mid, {
                      scope: "build_cache",
                      runId: targetRunId,
                    }).catch(() => undefined);
                  }
                },
                {
                  onError: (err) => {
                    if (!closed)
                      log(`run build-cache prune error (${targetRunId}): ${errMsg(err)}`);
                  },
                },
              );
            };
            if (ev.status === "completed") {
              clearResearchEpochCache(ev.runId);
              clearLaneCompaction(ev.runId);
              queueEmptyState.delete(ev.runId);
              steeringRegistry.clearRun(ev.runId);
              scheduleRunBuildCachePrune(ev.runId);
              scheduleRunHandoff(ev.runId, ev.reason);
            } else if (ev.status === "closed") {
              clearResearchEpochCache(ev.runId);
              clearRunSessionGens(ev.runId);
              runScoreMetric.delete(ev.runId);
              bootstrapLogBuffer.clear(ev.runId);
              runLiveBuffer.clear(ev.runId);
              steeringRegistry.clearRun(ev.runId);
              const closedRun = postState.runs[ev.runId];
              const closedRepoId = resolveEffectiveRepoIdForRun(closedRun);
              runRepoIds.delete(ev.runId);
              handoffWrittenRuns.delete(ev.runId);
              if (!closed) {
                const preserveAttemptIds = Object.values(postState.attempts)
                  .filter((a) => a.runId === ev.runId && a.status === "promoted")
                  .map((a) => a.attemptId);
                if (
                  closedRun?.championAttemptId &&
                  !preserveAttemptIds.includes(closedRun.championAttemptId)
                ) {
                  preserveAttemptIds.push(closedRun.championAttemptId);
                }
                void rootScope.spawn(
                  `cleanup-run-close:${ev.runId}`,
                  async () => {
                    if (closedRepoId) {
                      await worktrees
                        .cleanupRunRefs(closedRepoId, ev.runId, {
                          preserveAttemptIds,
                        })
                        .catch(() => undefined);
                    }
                    await worktrees.cleanupRunAlternates(ev.runId).catch(() => undefined);
                    await worktrees
                      .removeBareMirror(hiddenMirrorRepoId(ev.runId))
                      .catch(() => undefined);
                  },
                  {
                    onError: (err) => {
                      if (!closed) log(`run close cleanup error (${ev.runId}): ${errMsg(err)}`);
                    },
                  },
                );
                scheduleRunBuildCachePrune(ev.runId);
              }
            }
          }
        } else if (
          ev.type === "attempt.submitted" ||
          ev.type === "idea.enqueued" ||
          (ev.type === "job.dispatched" &&
            (ev.kind === "worker_preview" || ev.executionRole === "worker_preview"))
        ) {
          const qe = queueEmptyState.get(ev.runId);
          if (qe) qe.n = 0;
        } else if (ev.type === "lane.wip_updated" && ev.wipCommitRef && ev.wipTreeHash) {
          const qe = queueEmptyState.get(ev.runId) ?? { n: 0, at: 0, t: new Map<string, string>() };
          if (qe.t.get(ev.laneId) !== ev.wipTreeHash) {
            qe.t.set(ev.laneId, ev.wipTreeHash);
            qe.n = 0;
            queueEmptyState.set(ev.runId, qe);
          }
        } else if (ev.type === "run.frontier_updated") {
          if (ev.laneId) {
            bumpLaneSessionGen(ev.runId, ev.laneId);
          } else {
            const rNow = postState.runs[ev.runId];
            for (const lid of Object.keys(rNow?.lanes ?? {})) {
              bumpLaneSessionGen(ev.runId, lid);
            }
          }
        } else if (ev.type === "attempt.judged") {
          const judgedRun = postState.runs[ev.runId];
          metricRollupWriter.recordAttempt({
            runId: ev.runId,
            campaignId: judgedRun?.campaignId ?? null,
            atMs: clock.now(),
          });
          const judgedAtt = postState.attempts[ev.attemptId];
          if (
            judgedRun?.mode === "goal" &&
            judgedAtt?.commitRef &&
            isUsableAttemptBase(judgedRun, judgedAtt) &&
            judgedRun.frontierAttemptId === judgedAtt.attemptId &&
            !closed
          ) {
            const repoId = resolveEffectiveRepoIdForRun(judgedRun);
            if (repoId) {
              const commitRef = judgedAtt.commitRef;
              const laneId = judgedAtt.laneId;
              void rootScope.spawn(
                `pin-frontier:${judgedRun.runId}:${laneId}`,
                async () => {
                  await worktrees.pinFrontierRef(repoId, judgedRun.runId, laneId, commitRef);
                },
                {
                  onError: (err) => {
                    if (!closed) {
                      log(`pin frontier ref error (${judgedRun.runId}/${laneId}): ${errMsg(err)}`);
                    }
                  },
                },
              );
            }
          }
        } else if (ev.type === "run.directive_added") {
          wakeZero(ev.runId, ev.directive.laneId, "directive_added");
        } else if (ev.type === "advisor.completed") {
          if (ev.directives?.length) wakeZero(ev.runId, undefined, "directive_added");
          if (ev.role === "auditor" && ev.targetId) {
            const audRun = postState.runs[ev.runId];
            const audAtt = postState.attempts[ev.targetId];
            if (
              audRun?.mode === "goal" &&
              audAtt?.commitRef &&
              isUsableAttemptBase(audRun, audAtt) &&
              audRun.frontierAttemptId === audAtt.attemptId &&
              !closed
            ) {
              const repoId = resolveEffectiveRepoIdForRun(audRun);
              if (repoId) {
                const commitRef = audAtt.commitRef;
                const laneId = audAtt.laneId;
                void rootScope.spawn(
                  `pin-frontier:${audRun.runId}:${laneId}`,
                  async () => {
                    await worktrees.pinFrontierRef(repoId, audRun.runId, laneId, commitRef);
                  },
                  {
                    onError: (err) => {
                      if (!closed) {
                        log(`pin frontier ref error (${audRun.runId}/${laneId}): ${errMsg(err)}`);
                      }
                    },
                  },
                );
              }
            }
          }
        } else if (ev.type === "run.config_updated") {
          const applyMode = ev.applyMode ?? "next_attempt";
          const patchKeys = Object.keys(ev.patch);
          const hasNonTopologyChange = patchKeys.some(
            (k) => k !== "resources" && k !== "parallelism",
          );
          if (applyMode === "apply_now" && hasNonTopologyChange) {
            const modelsPatch = ev.patch.models;
            const laneOnlyIds =
              modelsPatch?.lanes &&
              Object.keys(modelsPatch.lanes).length > 0 &&
              modelsPatch.default === undefined &&
              modelsPatch.roles === undefined &&
              modelsPatch.fallback === undefined &&
              ev.patch.resources === undefined &&
              ev.patch.parallelism === undefined &&
              ev.patch.caps === undefined
                ? Object.keys(modelsPatch.lanes)
                : undefined;
            abortActiveWorkerTurn(ev.runId, laneOnlyIds);
          }
          if (!closed && postState.runs[ev.runId]?.status === "running") {
            const targetRunId = ev.runId;
            void rootScope.spawn(
              `reconcile-topology:${targetRunId}`,
              async () => {
                reconcileRunTopology(targetRunId, applyMode);
              },
              {
                onError: (err) => {
                  if (!closed) log(`reconcileTopology error (${targetRunId}): ${errMsg(err)}`);
                },
              },
            );
          }
        } else if (ev.type === "run.campaign_updated") {
          if (ev.yaml) {
            const p = parseCampaignYaml(ev.yaml);
            if (p.manifest?.score?.metric) runScoreMetric.set(ev.runId, p.manifest.score.metric);
          }
          const hasNonTopologyField = ev.changedFields.some(
            (f) => f !== "resources" && f !== "parallelism",
          );
          if (ev.applyMode === "apply_now" && hasNonTopologyField) {
            abortActiveWorkerTurn(ev.runId);
          }
          if (!closed && postState.runs[ev.runId]?.status === "running") {
            const targetRunId = ev.runId;
            const applyMode = ev.applyMode ?? "next_attempt";
            if (
              ev.changedFields.includes("resources") ||
              ev.changedFields.includes("parallelism")
            ) {
              void rootScope.spawn(
                `reconcile-topology:${targetRunId}`,
                async () => {
                  reconcileRunTopology(targetRunId, applyMode);
                },
                {
                  onError: (err) => {
                    if (!closed) log(`reconcileTopology error (${targetRunId}): ${errMsg(err)}`);
                  },
                },
              );
            } else {
              ensureAllLanesSpawned(targetRunId);
            }
          }
        } else if (ev.type === "research.wrap_up_requested") {
          if (!closed && postState.runs[ev.runId]?.status === "running") {
            const targetRunId = ev.runId;
            const wrapApplyMode: ModelApplyMode =
              ev.mode === "immediate" ? "apply_now" : "next_attempt";
            if (!runSlots.has(targetRunId)) {
              startRunLoop(targetRunId);
            } else {
              void rootScope.spawn(
                `reconcile-research-wrapup:${targetRunId}`,
                async () => {
                  reconcileRunTopology(targetRunId, wrapApplyMode);
                },
                {
                  onError: (err) => {
                    if (!closed) {
                      log(`research wrap-up wake error (${targetRunId}): ${errMsg(err)}`);
                    }
                  },
                },
              );
            }
          }
        } else if (ev.type === "attempt.promoted") {
          const rec = recordRef;
          const promotedRun = postState.runs[ev.runId];
          if (
            rec &&
            !closed &&
            promotedRun?.mode === "goal" &&
            (promotedRun.status === "running" || promotedRun.status === "paused") &&
            promotedRun.championAttemptId === ev.attemptId
          ) {
            void rootScope.spawn(
              `goal-complete:${ev.runId}:${ev.attemptId}`,
              async () => {
                if (closed) return;
                const latest = rec.getState().runs[ev.runId];
                if (
                  latest?.mode === "goal" &&
                  (latest.status === "running" || latest.status === "paused") &&
                  latest.championAttemptId === ev.attemptId
                ) {
                  await rec.dispatch({
                    type: "run.status_changed",
                    runId: ev.runId,
                    status: "completed",
                    reason: "goal_achieved",
                    actor: CONTROL_ACTOR,
                  });
                }
              },
              {
                onError: (err) => {
                  if (!closed) {
                    log(`goal completion error after attempt.promoted: ${errMsg(err)}`);
                  }
                },
              },
            );
          }
        } else if (ev.type === "machine.wall_checked") {
          resumeWaitingReverifyRuns(postState);
          scheduleAutoRecoverNoMachineRuns(postState);
          scheduleAutoRecoverInfraPausedRuns(postState, {
            immediateResumeIfHealthy: ev.passed === true,
          });
        } else if (ev.type === "machine.deleted") {
          for (const [jid, entry] of [...selfTestJobs.entries()]) {
            if (entry.machineId === ev.machineId) {
              clearTimeout(entry.timer);
              selfTestJobs.delete(jid);
            }
          }
          probedMachines.delete(ev.machineId);
          probedTopologyKeys.delete(ev.machineId);
          bootPreexistingMachineIds.delete(ev.machineId);
          bootOrphanJobsByMachine.delete(ev.machineId);
          bootReattachJobsByMachine.delete(ev.machineId);
          if (machineTransportsRef instanceof Map) {
            (machineTransportsRef as Map<string, string>).delete(ev.machineId);
          }
        } else if (ev.type === "need.opened") {
          if (ev.kind === "infra_paused") {
            scheduleAutoRecoverInfraPausedRuns(postState);
          }
        } else if (ev.type === "need.resolved") {
          if (typeof ev.note === "string" && ev.note.trim()) {
            if (resolvedNeedNotes.size >= 2048) {
              const firstKey = resolvedNeedNotes.keys().next().value;
              if (firstKey !== undefined) resolvedNeedNotes.delete(firstKey);
            }
            resolvedNeedNotes.set(ev.needId, ev.note.trim());
          }
          const rec = recordRef;
          const resolvedNeed = postState.needs[ev.needId];
          const runId = resolvedNeed?.runId ?? ev.runId;
          if (runId && runsAutoPausedOfflineMachine.get(runId)?.needId === ev.needId) {
            runsAutoPausedOfflineMachine.delete(runId);
          }
          if (runId && resolvedNeed?.kind === "infra_paused") {
            clearInfraRecoverTimer(runId);
            infraRecoverAttempts.delete(runId);
          }
          if (!rec || !runId) continue;
          const run = postState.runs[runId];
          const isResumeResolution =
            ev.resolution === "approve" ||
            ev.resolution === "resume" ||
            ev.resolution === "override";
          if (run?.status === "running") {
            if (resolvedNeed?.kind === "infra_paused" && isResumeResolution && !closed) {
              const pinnedAllocs = getMachineAllocations(run.config.resources);
              const candidates =
                pinnedAllocs.length > 0
                  ? pinnedAllocs
                      .map((a) => postState.machines[a.machineId])
                      .filter((m): m is MachineState => m !== undefined)
                  : Object.values(postState.machines);
              const hasEligible = candidates.some((m) => isMachineEligible(m));
              const degradedCandidates = candidates.filter(
                (m) => m.degraded && m.status !== "retired",
              );
              if (!hasEligible && degradedCandidates.length > 0) {
                runsAwaitingReverify.add(runId);
                void rootScope.spawn(
                  `infra-reverify:${runId}`,
                  async () => {
                    let queuedAny = false;
                    for (const dm of degradedCandidates) {
                      try {
                        await reverifyMachineWall(dm.machineId);
                        queuedAny = true;
                      } catch (err) {
                        log(
                          `infra_paused auto-reverify failed for machine ${dm.machineId}: ${errMsg(err)}`,
                        );
                      }
                    }
                    if (!queuedAny && !closed && runsAwaitingReverify.has(runId)) {
                      runsAwaitingReverify.delete(runId);
                      startRunLoop(runId);
                    }
                  },
                  {
                    onError: (err) => {
                      if (!closed) log(`infra_paused auto-reverify error: ${errMsg(err)}`);
                    },
                  },
                );
                continue;
              }
            }
            const laneId = resolvedNeed?.scope?.laneId ?? resolvedNeed?.blocker?.laneId;
            wakeZero(runId, laneId, "need_resolved");
            if (
              resolvedNeed?.kind === "worker_blocked" &&
              laneId &&
              (isResumeResolution || ev.action === "redirect")
            ) {
              bumpLaneSessionGen(runId, laneId);
            }
            if (
              resolvedNeed?.kind === "research_question_proposal" &&
              ev.resolution === "approve"
            ) {
              void rootScope.spawn(
                `reconcile-topology:${runId}`,
                async () => {
                  reconcileRunTopology(runId, "next_attempt");
                },
                {
                  onError: (err) => {
                    if (!closed) log(`reconcileTopology error (${runId}): ${errMsg(err)}`);
                  },
                },
              );
            } else if (resolvedNeed?.kind === "infra_paused" && isResumeResolution) {
              ensureAllLanesSpawned(runId);
            } else if (laneId && run.lanes[laneId]?.status !== "paused") {
              ensureLaneSpawned(runId, laneId);
            } else {
              startRunLoop(runId);
            }
          } else if (
            run?.status === "paused" &&
            resolvedNeed?.advisory !== true &&
            isResumeResolution &&
            !closed
          ) {
            const hasRemainingOpen = Object.values(postState.needs).some(
              (n) => n.runId === runId && n.status === "open" && n.advisory !== true,
            );
            if (!hasRemainingOpen) {
              const p = rec
                .dispatch({
                  type: "run.status_changed",
                  runId,
                  status: "running",
                  reason: "need_resolved",
                  actor: CONTROL_ACTOR,
                })
                .catch((err) => {
                  if (!closed) {
                    log(`run ${runId} resume error after need.resolved: ${errMsg(err)}`);
                  }
                })
                .finally(() => {
                  pendingResumes.delete(p);
                });
              pendingResumes.add(p);
            }
          }
        }
      }
      if (!closed) {
        reactorHostRef?.notifyPersisted(events, postState.seq, causalMeta);
        if (realPluginHost) {
          const host = realPluginHost;
          for (const { event: ev } of events) {
            void rootScope.spawn(
              `plugin-event:${ev.type}`,
              async () => {
                await host.emitEvent(ev);
              },
              {
                onError: (err) => {
                  if (!closed) log(`plugin event error (${ev.type}): ${errMsg(err)}`);
                },
              },
            );
          }
        }
      }
    };

    const normalizeJobResult = (msg: JobResultMessage, state: ControlState): JobResultMessage => {
      if (!msg.metrics) return msg;
      const job = state.jobs[msg.jobId];
      const rid = msg.runId ?? job?.runId;
      const run = rid ? state.runs[rid] : undefined;
      let metric = rid ? runScoreMetric.get(rid) : undefined;
      if (!metric && run?.campaignYaml) {
        const p = parseCampaignYaml(run.campaignYaml);
        metric = p.manifest?.score?.metric;
        if (rid && metric) runScoreMetric.set(rid, metric);
      }
      if (!metric && run?.campaignId) {
        metric = campaignScoreMetric.get(run.campaignId);
      }
      const metrics = normalizeMetrics(msg.metrics, metric ?? "time_s");
      return metrics && metrics !== msg.metrics ? { ...msg, metrics } : msg;
    };

    const runAdvisorForEffect = async (
      ef: RouterAdvisorEffect,
      state: ControlState,
      signal: AbortSignal,
    ): Promise<void> => {
      const rec = recordRef;
      const srv = server;
      if (!rec || !srv || closed) return;
      const curState = rec.getState();
      const run = curState.runs[ef.runId] ?? state.runs[ef.runId];
      if (!run || run.status === "closed" || run.status === "completed") {
        return;
      }
      const targetAtt = ef.targetId ? curState.attempts[ef.targetId] : undefined;
      const emitAdvisorFailed = async (reason: string) => {
        if (closed) return;
        await rec
          .dispatch({
            type: "advisor.failed",
            runId: ef.runId,
            role: ef.role,
            ...(ef.targetId !== undefined ? { targetId: ef.targetId } : {}),
            ...(targetAtt?.laneId !== undefined ? { laneId: targetAtt.laneId } : {}),
            reason: sanitizeJobError(reason, 200) ?? "advisor failed",
          })
          .catch((dispatchErr) => {
            if (!closed) log(`advisor.failed dispatch failed: ${errMsg(dispatchErr)}`);
          });
      };
      const failClosedAuditor = async (reason: string) => {
        if (closed || ef.role !== "auditor" || !ef.targetId) return;
        const latestRun = rec.getState().runs[ef.runId];
        if (latestRun?.status !== "running") return;
        if (latestRun.pendingAudits[ef.targetId] === undefined) return;
        await rec
          .dispatch({
            type: "advisor.completed",
            runId: ef.runId,
            role: "auditor",
            targetId: ef.targetId,
            finding: {
              kind: "defect",
              severity: "high",
              summary: `Auditor failed closed: ${sanitizeJobError(reason, 180) ?? "auditor unavailable"}`,
            },
          })
          .catch((dispatchErr) => {
            if (!closed) log(`auditor fail-closed dispatch failed: ${errMsg(dispatchErr)}`);
          });
      };

      let completed = false;
      let shouldFailClosedAudit = false;
      let failReason: string | undefined;
      try {
        if (signal.aborted) {
          failReason = "advisor aborted";
          shouldFailClosedAudit = run.status === "running" && !run.advisorsPaused;
          return;
        }
        if (run.advisorsPaused) {
          failReason = "advisors paused";
          return;
        }
        if (run.status !== "running") {
          failReason = `run status is ${run.status}`;
          return;
        }
        const runSystem1Cfg = (() => {
          if (!run.campaignYaml) return undefined;
          try {
            return parseCampaignYaml(run.campaignYaml).manifest?.judge?.system1;
          } catch {
            return undefined;
          }
        })();
        const handledBySystem1Replace =
          runSystem1Cfg?.mode === "replace" &&
          (ef.role === "reviewer" || ef.role === "auditor") &&
          (runSystem1Cfg.target === "both" || runSystem1Cfg.target === ef.role);
        if (
          !handledBySystem1Replace &&
          !(await providerStore.listProviders()).some((p) => p.enabled)
        ) {
          failReason = "no enabled model provider configured";
          shouldFailClosedAudit = true;
          return;
        }
        shouldFailClosedAudit = true;
        const harness = makeHarness(ef.runId, true);
        const resolveModel = (req: {
          runId: string;
          role: ModelRole;
          laneId?: string;
          specOverride?: ModelSpec;
        }) =>
          resolveAttemptModel({
            run: rec.getState().runs[req.runId] ?? run,
            role: req.role,
            laneId: req.laneId,
            specOverride: req.specOverride,
            harnessId: harness.id,
            providerStore,
            modelCache: srv.providerModelCache,
            authCoordinator: srv.providerAuthCoordinator,
            fetch: opts.fetch,
            skipUnmockedProbe: Boolean(opts.harness && !opts.fetch),
          });
        const onRecordAdvisor = async (input: RecordAdvisorHookInput) => {
          // Defense-in-depth: never write raw auditor evidence to worker-readable KB.
          if (input.role === "auditor") return;
          const curRun = rec.getState().runs[input.runId];
          if (!curRun) return;
          await kbBridge.recordAdvisorOutcome({
            collectionId: curRun.config.kb?.collectionId,
            campaignId: curRun.campaignId,
            runId: input.runId,
            role: input.role,
            targetId: input.targetId,
            finding: input.finding,
            directives: input.directives,
          });
        };
        const runner = createAdvisorRunner({
          harness,
          resolveModel,
          dispatch: (ev) => rec.dispatch(ev),
          now: () => clock.now(),
          runSignal: signal,
          publishLive,
          kbToolsForRole,
          kbBriefForRole,
          onRecordAdvisor,
          steering: steeringRegistry,
          pluginHost: realPluginHost ?? pluginHostProxy,
          getAgentExtensionApprovals,
          isOfflineMode,
          getCampaignExtensions,
          getSystem1Config: (r) => {
            if (!r.campaignYaml) return undefined;
            try {
              return parseCampaignYaml(r.campaignYaml).manifest?.judge?.system1;
            } catch {
              return undefined;
            }
          },
          ...makeAdvisorExtras(rec),
        });
        const out = await runner.onAdvisor(ef, rec.getState(), signal);
        if (closed) return;
        if (!out) {
          failReason = "advisor returned no output";
          return;
        }
        if (out.skipped) {
          if (ef.role === "teacher") {
            const activeTeacher = rec.getState().runs[ef.runId]?.teacherRun;
            if (activeTeacher) {
              await rec
                .dispatch({
                  type: "teacher.timed_out",
                  runId: ef.runId,
                  token: activeTeacher.token,
                  reason: out.skipReason ?? "hook_skipped",
                })
                .catch(() => undefined);
            }
          }
          completed = true;
          return;
        }
        await rec.dispatch({
          type: "advisor.completed",
          runId: ef.runId,
          role: ef.role,
          targetId: ef.targetId,
          ...out,
        });
        if (ef.role === "reviewer" && run.mode === "research" && out.answerGrade && ef.targetId) {
          const latestRun = rec.getState().runs[ef.runId];
          const targetIds = new Set<string>([ef.targetId]);
          const hypMatch = /^hyp-(\d+)$/.exec(ef.targetId);
          if (hypMatch) {
            const idx = Number.parseInt(hypMatch[1] ?? "0", 10);
            const qId = `q${hypMatch[1]}`;
            if (latestRun?.researchQuestions?.some((q) => q.id === qId)) targetIds.add(qId);
            const byIndex = idx >= 1 ? latestRun?.researchQuestions?.[idx - 1]?.id : undefined;
            if (byIndex) targetIds.add(byIndex);
          }
          for (const qid of targetIds) {
            await rec
              .dispatch({
                type: "research.grade_updated",
                runId: ef.runId,
                questionId: qid,
                grade: out.answerGrade,
                ...(out.finding?.summary ? { rationale: out.finding.summary } : {}),
              })
              .catch(() => undefined);
          }
          const postGradeState = rec.getState();
          const postGradeRun = postGradeState.runs[ef.runId];
          const gradeRank: Record<string, number> = {
            unanswered: 0,
            minimal: 1,
            solid: 2,
            thorough: 3,
            verified: 4,
          };
          const defTarget = postGradeRun?.researchTargetGrade ?? "solid";
          for (const idea of Object.values(postGradeState.ideas)) {
            if (
              idea.runId !== ef.runId ||
              (idea.status !== "queued" && idea.status !== "claimed") ||
              idea.payload?.mode !== "research" ||
              !idea.payload.questionId ||
              !targetIds.has(idea.payload.questionId)
            ) {
              continue;
            }
            const ideaQid = idea.payload.questionId;
            const qSpec = postGradeRun?.researchQuestions?.find((q) => q.id === ideaQid);
            const target = qSpec?.targetGrade ?? defTarget;
            if ((gradeRank[out.answerGrade] ?? 0) >= (gradeRank[target] ?? 2)) {
              await rec
                .dispatch({
                  type: "idea.completed",
                  runId: ef.runId,
                  ideaId: idea.ideaId,
                  ...(idea.claimToken !== undefined ? { claimToken: idea.claimToken } : {}),
                  outcome: `graded:${out.answerGrade}`,
                })
                .catch(() => undefined);
            }
          }
        }
        completed = true;
      } catch (err) {
        failReason = errMsg(err);
        if (run.status === "running" && !run.advisorsPaused) {
          shouldFailClosedAudit = true;
        }
        if (!closed) {
          log(
            `advisor ${ef.role} error (run=${ef.runId}, target=${ef.targetId ?? "-"}): ${failReason}`,
          );
        }
      } finally {
        if (!completed && !closed) {
          const reason = failReason ?? "advisor exited without completing";
          await emitAdvisorFailed(reason);
          if (shouldFailClosedAudit && ef.role === "auditor") {
            await failClosedAuditor(reason);
          }
        }
      }
    };

    const runGitSyncForEffect = async (ef: GitSyncEffect, state: ControlState): Promise<void> => {
      if (closed || !gitSyncApi || !realPluginHost?.getPlugin("git-sync")) return;
      const att = recordRef?.getState().attempts[ef.attemptId] ?? state.attempts[ef.attemptId];
      const metricDelta = att?.metricDelta ?? att?.verdict?.metricDelta;
      await gitSyncApi.syncChampion({
        runId: ef.runId,
        attemptId: ef.attemptId,
        commitRef: ef.commitRef,
        ...(metricDelta !== undefined ? { metricDelta } : {}),
      });
    };

    const enqueueRejudge = async (
      machineId: string,
      job: JobSpec,
      _state: ControlState,
      signal: AbortSignal,
    ): Promise<void> => {
      const rec = recordRef;
      const srv = server;
      const runId = job.runId;
      const attemptId = job.rejudgeOf ?? job.attemptId;
      if (!rec || !srv || !attemptId || closed) return;
      const finishParent = async (outcome: JobOutcome, error?: string) => {
        if (rec.getState().jobs[job.jobId]?.status === "finished") return;
        await rec
          .dispatch({
            type: "job.finished",
            jobId: job.jobId,
            machineId,
            runId,
            outcome,
            ...(error ? { error: sanitizeJobError(error) } : {}),
          })
          .catch((err) => {
            if (!closed) {
              log(`rejudge finishParent dispatch failed for ${job.jobId}: ${errMsg(err)}`);
            }
          });
      };
      let snapshot: JudgeSnapshot | null = null;
      try {
        const curState = rec.getState();
        const run = curState.runs[runId];
        const att = curState.attempts[attemptId];
        if (!run || !att) {
          await finishParent("invalid", `Run "${runId}" or attempt "${attemptId}" not found.`);
          return;
        }
        const [campaign] = await sql<CampaignRow>`
          SELECT campaign_id, name, mode, yaml, repo_url, git_credential_id
          FROM thermite_campaigns WHERE campaign_id = ${run.campaignId}
        `;
        const effectiveYaml =
          run.campaignYaml !== undefined ? run.campaignYaml : String(campaign?.yaml ?? "");
        const parsed = parseCampaignYaml(effectiveYaml);
        if (!parsed.valid || !parsed.manifest) {
          await finishParent("invalid", `Invalid campaign YAML: ${parsed.errors.join("; ")}`);
          return;
        }
        const manifest = parsed.manifest;
        if (manifest.score?.metric) runScoreMetric.set(runId, manifest.score.metric);
        const repo = await resolveRepo(campaign, manifest, run.repoId, run);
        if (!repo) {
          await finishParent("crash_infra", `No bare repository for run "${runId}".`);
          return;
        }
        const matmulJudge =
          repo.repoId === "matmul-cpu" ||
          run.repoId === "matmul-cpu" ||
          (!run.repoId && manifest.name === "matmul-cpu");
        const rejudgeRepoRef = await resolveBaseCommitForRepo(
          repo,
          manifest,
          resolvePinnedEpochBaseCommitRef(run),
        );
        snapshot = await createJudgeSnapshot(manifest, {
          snapshotRoot: snapshotsDir,
          repoBarePath: repo.bareRepoPath,
          repoRef: rejudgeRepoRef,
          ...(matmulJudge ? { judgeFiles: MATMUL_CPU_JUDGE_FILES } : {}),
          forbiddenRoots: [worktreesDir],
        });
        const rejudgeHiddenCfg = manifest.judge?.hidden;
        let rejudgeHiddenRepo: { repoId: string; commitRef: string; mountAt?: string } | null =
          null;
        if (rejudgeHiddenCfg?.repo?.url) {
          await assertSafeLocalRepoUrl(rejudgeHiddenCfg.repo.url);
          const hRepoId = hiddenMirrorRepoId(runId);
          await worktrees.ensureBareMirror(hRepoId, rejudgeHiddenCfg.repo.url, {
            gitCredentialId: rejudgeHiddenCfg.repo.credentialId ?? null,
          });
          const hSha = await worktrees.resolveCommitSha(
            hRepoId,
            rejudgeHiddenCfg.repo.ref ?? "HEAD",
          );
          if (hSha) {
            rejudgeHiddenRepo = {
              repoId: hRepoId,
              commitRef: hSha,
              ...(rejudgeHiddenCfg.repo.mountAt ? { mountAt: rejudgeHiddenCfg.repo.mountAt } : {}),
            };
          }
        }
        const jobEpoch = randomBytes(3).toString("hex");
        const scopeJobId = (id: string) => (id.startsWith("job:") ? `${id}_rj_${jobEpoch}` : id);
        const scopedRecord: ControlRecord = {
          sql: rec.sql,
          getState: () => rec.getState(),
          listEvents: (sinceSeq) => rec.listEvents(sinceSeq),
          async dispatch(ev) {
            if (ev.type === "job.dispatched") {
              const scopedId = scopeJobId(ev.jobId);
              const stBefore = rec.getState();
              const tm = stBefore.machines[ev.machineId];
              const r = stBefore.runs[ev.runId];
              let dispatchEv = { ...ev, jobId: scopedId };
              if (
                tm &&
                r &&
                (!ev.resourceLease ||
                  (ev.resourceLease.cpusetCpus === undefined &&
                    isPoolCpuPinnedForLease(r, manifest, tm, ev.resourceLease)))
              ) {
                const effRole =
                  ev.cleanRoom === true || ev.executionRole === "clean_room"
                    ? "clean_room"
                    : "judge";
                const built = buildJobResourceLeaseResult({
                  run: r,
                  manifest,
                  machine: tm,
                  deviceIds: ev.deviceIds,
                  executionRole: effRole,
                  laneId: ev.laneId,
                  ...(ev.resourceLease?.poolId ? { poolId: ev.resourceLease.poolId } : {}),
                  state: stBefore,
                  externalLeases: realPluginHost?.getExternalMachineLeases(ev.machineId),
                });
                if (!built.ok) {
                  return { state: stBefore, effects: [] };
                }
                const mergedLease: ResourceLease = ev.resourceLease
                  ? {
                      ...ev.resourceLease,
                      ...(built.lease.cpusetCpus !== undefined
                        ? { cpusetCpus: built.lease.cpusetCpus }
                        : {}),
                      ...(built.lease.cpuSmtExclusive !== undefined
                        ? { cpuSmtExclusive: built.lease.cpuSmtExclusive }
                        : {}),
                      ...(ev.resourceLease.cpuCores === undefined &&
                      built.lease.cpuCores !== undefined
                        ? { cpuCores: built.lease.cpuCores }
                        : {}),
                      ...(ev.resourceLease.gpuMilliShare === 0 &&
                      built.lease.cpusetCpus !== undefined
                        ? { exclusive: false }
                        : {}),
                    }
                  : built.lease;
                dispatchEv = {
                  ...dispatchEv,
                  resourceLease: mergedLease,
                  ...(mergedLease.deviceIds?.length
                    ? { deviceIds: [...mergedLease.deviceIds] }
                    : {}),
                };
              }
              coordinatorOwnedJobs.add(scopedId);
              try {
                return await rec.dispatch(dispatchEv);
              } finally {
                coordinatorOwnedJobs.delete(scopedId);
              }
            }
            if (ev.type === "job.finished") {
              return rec.dispatch({ ...ev, jobId: scopeJobId(ev.jobId) });
            }
            return rec.dispatch(ev);
          },
        };
        const runJob: JobRunner = async (innerJob, ctx): Promise<JobRunResult> => {
          if (signal.aborted || closed) return { outcome: "cancelled", passed: false };
          const innerJobId = scopeJobId(innerJob.jobId);
          const stNow = rec.getState();
          const targetMid = stNow.jobs[innerJobId]?.machineId ?? machineId;
          const targetMachine = stNow.machines[targetMid];
          if (!targetMachine || !isMachineEligible(targetMachine)) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: `Machine "${targetMid}" is ineligible for rejudge`,
            };
          }
          const resources = stNow.runs[runId]?.config.resources;
          const machineSlice =
            getAllocationForMachine(resources, targetMid) ??
            (!resources?.machines?.length ? resources : undefined);
          const targetRes = extractMachineResources(targetMachine.devices);
          const runnerRamBytes =
            targetRes.ramBytes > 0
              ? targetRes.ramBytes
              : targetMachine.devices.find(
                  (d) => deviceMatchesPool(d, manifest.device) && d.memoryBytes,
                )?.memoryBytes;
          const hostLim = computeHostProportionalLimits({
            runnerRamBytes,
            overrides: manifest.limits,
          });
          const limits: JobDispatchLimits = {
            memoryMb: machineSlice?.memoryMb ?? hostLim.memoryMb,
            ...(machineSlice?.cpuCores !== undefined ? { cpuCores: machineSlice.cpuCores } : {}),
            ...(machineSlice?.gpuCount !== undefined ? { gpuCount: machineSlice.gpuCount } : {}),
            ...(machineSlice?.gpuMemoryMb !== undefined
              ? { gpuMemoryMb: machineSlice.gpuMemoryMb }
              : {}),
            ...(manifest.runtime?.maxProcs !== undefined
              ? { maxProcs: manifest.runtime.maxProcs }
              : {}),
          };
          const commitRef = ctx.commitRef ?? innerJob.commitRef;
          const timeoutMs = opts.jobTimeoutMs ?? Math.max(1_000, innerJob.deadlineAt - clock.now());
          const rejudgeExecRole =
            ctx.executionRole ??
            innerJob.executionRole ??
            (innerJob.cleanRoom ? "clean_room" : "judge");
          const isRejudgeCleanRoom =
            ctx.cleanRoom === true ||
            innerJob.cleanRoom === true ||
            rejudgeExecRole === "clean_room";
          const rejudgeExternalLeases = realPluginHost?.getExternalMachineLeases(targetMid);
          const rejudgeRun = stNow.runs[runId];
          const rejudgeEpoch = rejudgeRun?.judgeEpoch ?? run.judgeEpoch ?? 1;
          const stateRejudgeJob = stNow.jobs[innerJobId];
          const persistedOrSpecLease = stateRejudgeJob?.resourceLease ?? innerJob.resourceLease;
          let rejudgeLease: ResourceLease;
          if (persistedOrSpecLease) {
            if (
              persistedOrSpecLease.cpusetCpus === undefined &&
              isPoolCpuPinnedForLease(rejudgeRun, manifest, targetMachine, persistedOrSpecLease)
            ) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: `CPU core pinning lease missing persisted cpusetCpus in ControlState for rejudge job "${innerJobId}" on machine "${targetMid}"`,
              };
            }
            rejudgeLease = persistedOrSpecLease;
          } else {
            const built = buildJobResourceLeaseResult({
              run: rejudgeRun,
              manifest,
              machine: targetMachine,
              deviceIds: innerJob.deviceIds,
              executionRole: isRejudgeCleanRoom ? "clean_room" : "judge",
              laneId: innerJob.laneId,
              state: stNow,
              externalLeases: rejudgeExternalLeases,
              excludeJobId: innerJobId,
            });
            if (!built.ok) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: built.error,
              };
            }
            if (built.lease.cpusetCpus !== undefined && stateRejudgeJob !== undefined) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: `CPU core pinning lease missing persisted cpusetCpus in ControlState for rejudge job "${innerJobId}" on machine "${targetMid}"`,
              };
            }
            rejudgeLease = built.lease;
          }
          const admitCheck = canAdmitExcludingJob(
            stNow,
            targetMachine,
            rejudgeLease,
            [innerJobId, job.jobId],
            rejudgeExternalLeases,
          );
          if (!admitCheck.ok) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: `Admission denied for machine "${targetMid}": ${admitCheck.reason ?? "capacity_exceeded"}`,
            };
          }
          const finalLease: ResourceLease =
            rejudgeLease.isolationMode === undefined && admitCheck.effectiveIsolationMode
              ? { ...rejudgeLease, isolationMode: admitCheck.effectiveIsolationMode }
              : rejudgeLease;
          const resolvedRejudgeDeviceIds = finalLease.deviceIds?.length
            ? [...finalLease.deviceIds]
            : innerJob.deviceIds;
          const rejudgeLimits: JobDispatchLimits = {
            ...limits,
            ...(finalLease.memoryMb !== undefined ? { memoryMb: finalLease.memoryMb } : {}),
            ...(finalLease.cpuCores !== undefined ? { cpuCores: finalLease.cpuCores } : {}),
          };
          const hasMultiSteps = Boolean(ctx.steps?.length);
          const builtCmd = hasMultiSteps ? null : buildJobCommand(manifest, ctx, matmulJudge);
          const env: Record<string, string> = builtCmd
            ? builtCmd.env
            : {
                THERMITE_JOB_ROLE: ctx.role ?? "goal_check",
                ...(ctx.caseName ? { THERMITE_CASE: ctx.caseName } : {}),
              };
          const skipRejudgeDrainWait =
            isNonExclusiveFractionalLease(finalLease) ||
            (finalLease.gpuMilliShare === 0 &&
              finalLease.cpusetCpus !== undefined &&
              !hasUnpinnedCpuWorkloadOnMachine(
                rec.getState(),
                targetMid,
                innerJobId,
                realPluginHost?.getExternalMachineLeases(targetMid),
              ));
          const dispatched = await dispatchEnvelopedJob({
            job: innerJob,
            jobId: innerJobId,
            runId,
            judgeEpoch: rejudgeEpoch,
            targetMachine,
            deviceIds: resolvedRejudgeDeviceIds,
            executionRole: rejudgeExecRole,
            isCleanRoom: isRejudgeCleanRoom,
            includeHidden: ctx.includeHidden === true,
            finalLease,
            limits: rejudgeLimits,
            timeoutMs,
            manifest,
            snapshot,
            repoId: repo.repoId,
            epochBaseCommitRef: rejudgeRepoRef,
            ...(commitRef ? { commitRef } : {}),
            hiddenRepoMirrored: rejudgeHiddenRepo,
            ...(ctx.hiddenFiles ? { hiddenFiles: ctx.hiddenFiles } : {}),
            ...(builtCmd ? { command: builtCmd.command } : {}),
            ...(hasMultiSteps ? { steps: ctx.steps } : {}),
            env,
            signal,
            beforeDispatch: async () => {
              if (!skipRejudgeDrainWait) {
                const drained = await waitForDevicesDrained(
                  targetMid,
                  resolvedRejudgeDeviceIds,
                  signal,
                );
                if (signal.aborted || closed) return false;
                if (!drained) {
                  return {
                    ok: false as const,
                    outcome: "crash_infra" as const,
                    error: `Device(s) [${resolvedRejudgeDeviceIds.join(", ")}] on "${targetMid}" not drained before rejudge dispatch.`,
                  };
                }
              }
              return !signal.aborted && !closed;
            },
          });
          if (!dispatched.ok) {
            return {
              outcome: dispatched.outcome,
              passed: false,
              ...(dispatched.error ? { error: dispatched.error } : {}),
            };
          }
          const r = dispatched.result;
          if (
            !isNonExclusiveFractionalLease(finalLease) &&
            !(
              finalLease.gpuMilliShare === 0 &&
              finalLease.cpusetCpus !== undefined &&
              !hasUnpinnedCpuWorkloadOnMachine(
                rec.getState(),
                targetMid,
                innerJobId,
                realPluginHost?.getExternalMachineLeases(targetMid),
              )
            )
          ) {
            await waitForDevicesDrained(targetMid, resolvedRejudgeDeviceIds, signal);
          }
          const metrics = normalizeMetrics(r.metrics, manifest.score?.metric ?? "time_s");
          const error = sanitizeJobError(r.error);
          const stepResults = sanitizeJobStepResults(r.stepResults);
          return {
            outcome: r.outcome,
            ...(r.errorHash ? { errorHash: r.errorHash } : {}),
            ...(error ? { error } : {}),
            ...(metrics ? { metrics } : {}),
            ...(r.artifactsDigest ? { artifactsDigest: r.artifactsDigest } : {}),
            ...(r.runtimeImageDigest ? { runtimeImageDigest: r.runtimeImageDigest } : {}),
            ...(r.runtimeCacheHit !== undefined ? { runtimeCacheHit: r.runtimeCacheHit } : {}),
            ...(stepResults ? { stepResults } : {}),
            ...(r.uploadedArtifacts?.length ? { uploadedArtifacts: r.uploadedArtifacts } : {}),
            ...(r.artifactWarnings?.length ? { artifactWarnings: r.artifactWarnings } : {}),
            ...(r.hiddenFeedbackCategory
              ? { hiddenFeedbackCategory: r.hiddenFeedbackCategory }
              : {}),
            passed: r.outcome === "ok",
          };
        };
        const harness = makeHarness(runId, true);
        const resolveModel = (req: {
          runId: string;
          role: ModelRole;
          laneId?: string;
          specOverride?: ModelSpec;
        }) =>
          resolveAttemptModel({
            run: rec.getState().runs[req.runId] ?? run,
            role: req.role,
            laneId: req.laneId,
            specOverride: req.specOverride,
            harnessId: harness.id,
            providerStore,
            modelCache: srv.providerModelCache,
            authCoordinator: srv.providerAuthCoordinator,
            fetch: opts.fetch,
            skipUnmockedProbe: Boolean(opts.harness && !opts.fetch),
          });
        const rejudgeAdvisorRunner = createAdvisorRunner({
          harness,
          resolveModel,
          dispatch: (ev) => rec.dispatch(ev),
          now: () => clock.now(),
          runSignal: signal,
          publishLive,
          kbToolsForRole,
          kbBriefForRole,
          steering: steeringRegistry,
          pluginHost: realPluginHost ?? pluginHostProxy,
          getAgentExtensionApprovals,
          isOfflineMode,
          getCampaignExtensions,
          getSystem1Config: (r) => {
            if (!r.campaignYaml) return undefined;
            try {
              return parseCampaignYaml(r.campaignYaml).manifest?.judge?.system1;
            } catch {
              return undefined;
            }
          },
          ...makeAdvisorExtras(rec),
        });
        const rejudgeEngine = createCampaignEngine({
          record: scopedRecord,
          pluginHost: pluginHostProxy,
          harness,
          wall,
          worktrees,
          runJob,
          now: () => clock.now(),
          modelConfig: resolveModel,
          onAdvisor: rejudgeAdvisorRunner.onAdvisor,
          getAgentExtensionApprovals,
          isOfflineMode,
          getCampaignExtensions,
          scratchRoot: scratchDir,
          runSignal: signal,
          effectsManagedByRecord: true,
          pendingJudgeWaits: sharedPendingJudgeWaits,
          awaitPendingAudit: (rid, aid) =>
            effectRouterRef ? effectRouterRef.awaitPendingAudit(rid, aid) : Promise.resolve(),
        });
        const rejudgeTimeoutMs = opts.jobTimeoutMs ?? manifest.limits?.timeoutMs;
        await rejudgeEngine.executeRejudgeJob({
          runId,
          attemptId,
          machineId,
          job,
          reason: job.reason ?? "rejudge",
          snapshotDir: snapshot.dir,
          baselineCommitRef: run.epochBaseCommitRef,
          blocks: opts.hillClimbBlocks ?? manifest.score?.maxBlocks ?? 4,
          ...(opts.hillClimbBlocks === undefined || opts.hillClimbBlocks >= 4
            ? { maxBlocks: manifest.score?.maxBlocks ?? opts.hillClimbBlocks ?? 4 }
            : {}),
          direction: manifest.score?.direction,
          scale: manifest.score?.scale,
          deterministic: manifest.score?.deterministic,
          minEffect: manifest.score?.minEffect,
          equivalenceBand: manifest.score?.equivalenceBand,
          heldOutCases: Object.keys(snapshot.hiddenCases),
          guards: manifest.guards,
          secondaryMetrics: manifest.secondaryMetrics,
          informationalMetrics: manifest.informationalMetrics ?? manifest.tertiaryMetrics,
          runtime: manifest.runtime,
          ...(rejudgeTimeoutMs !== undefined ? { timeoutMs: rejudgeTimeoutMs } : {}),
          build: manifest.build,
          check: manifest.check,
          goals: manifest.goals,
          reviewPanel: manifest.reviewPanel,
          campaignRevision: run.campaignRevision ?? 0,
          judgeEpoch: run.judgeEpoch ?? 1,
          judgeDigest: run.judgeContractDigest,
          judgeId: STATISTICAL_JUDGE_ID,
        });
        await finishParent("ok");
      } catch (err) {
        log(`rejudge ${job.jobId} failed: ${errMsg(err)}`);
        await finishParent("cancelled", errMsg(err));
      } finally {
        await snapshot?.cleanup().catch(() => {});
      }
    };

    // W5 (REQ-172): Resume post-job continuation when a pre-restart Judge / Clean-Room / Baseline job finishes.
    resumeReattachedJobFn = async (job: JobState, msg: JobResultMessage) => {
      if (closed || !server) return;
      const srv = server;
      const rec = srv.record;
      const cont = job.evalContinuation;
      if (!cont) return;
      const runBefore = rec.getState().runs[job.runId];
      if (!runBefore) return;
      const parsedMf = runBefore.campaignYaml
        ? (() => {
            try {
              return parseCampaignYaml(runBefore.campaignYaml).manifest;
            } catch {
              return undefined;
            }
          })()
        : undefined;
      const normalizedMetrics = normalizeMetrics(msg.metrics, parsedMf?.score?.metric ?? "time_s");
      const sanitizedErr = sanitizeJobError(msg.error);
      const sanitizedSteps = sanitizeJobStepResults(msg.stepResults);
      if (rec.getState().jobs[job.jobId]?.status !== "finished") {
        await rec
          .dispatch({
            type: "job.finished",
            jobId: job.jobId,
            runId: job.runId,
            machineId: job.machineId,
            outcome: msg.outcome,
            ...(msg.errorHash ? { errorHash: msg.errorHash } : {}),
            ...(sanitizedErr !== undefined ? { error: sanitizedErr } : {}),
            ...(normalizedMetrics ? { metrics: normalizedMetrics } : {}),
            ...(msg.artifactsDigest ? { artifactsDigest: msg.artifactsDigest } : {}),
            ...(msg.runtimeImageDigest ? { runtimeImageDigest: msg.runtimeImageDigest } : {}),
            ...(msg.runtimeCacheHit !== undefined ? { runtimeCacheHit: msg.runtimeCacheHit } : {}),
            ...(sanitizedSteps !== undefined ? { stepResults: sanitizedSteps } : {}),
            ...(msg.uploadedArtifacts?.length ? { uploadedArtifacts: msg.uploadedArtifacts } : {}),
            ...(msg.artifactWarnings?.length ? { artifactWarnings: msg.artifactWarnings } : {}),
          })
          .catch(() => {});
      }
      await realPluginHost?.revokeArtifactPrepTokensForJob(job.jobId).catch(() => {});

      const jobResult: JobRunResult = {
        outcome: msg.outcome,
        ...(msg.errorHash ? { errorHash: msg.errorHash } : {}),
        ...(sanitizedErr !== undefined ? { error: sanitizedErr } : {}),
        ...(normalizedMetrics ? { metrics: normalizedMetrics } : {}),
        ...(msg.artifactsDigest ? { artifactsDigest: msg.artifactsDigest } : {}),
        ...(msg.runtimeImageDigest ? { runtimeImageDigest: msg.runtimeImageDigest } : {}),
        ...(msg.runtimeCacheHit !== undefined ? { runtimeCacheHit: msg.runtimeCacheHit } : {}),
        ...(sanitizedSteps !== undefined ? { stepResults: sanitizedSteps } : {}),
        ...(typeof msg.exitCode === "number" ? { exitCode: msg.exitCode } : {}),
        ...(msg.uploadedArtifacts?.length ? { uploadedArtifacts: msg.uploadedArtifacts } : {}),
        ...(msg.artifactWarnings?.length ? { artifactWarnings: msg.artifactWarnings } : {}),
        ...(msg.hiddenFeedbackCategory
          ? { hiddenFeedbackCategory: msg.hiddenFeedbackCategory }
          : {}),
        passed: msg.outcome === "ok",
      };

      const liveRun = rec.getState().runs[job.runId];
      if (!liveRun || !parsedMf) return;

      if (cont.stage === "goal_baseline") {
        const goals = parsedMf.goals ?? [];
        const evalRes = evaluateGoalSteps(
          {
            goals,
            build: parsedMf.build?.trim() || "",
            check: parsedMf.check?.trim() || "",
            reviewPanel: parsedMf.reviewPanel,
          },
          jobResult,
        );
        if (jobResult.outcome !== "ok" || evalRes.stepAbortedOutcome !== undefined) {
          await rec
            .dispatch({
              type: "run.epoch_baseline_recorded",
              runId: job.runId,
              judgeEpoch: cont.judgeEpoch ?? liveRun.judgeEpoch ?? 1,
              campaignRevision: cont.campaignRevision ?? liveRun.campaignRevision ?? 0,
              baseCommitRef: cont.commitRef,
              status: "failed",
              ...(cont.judgeDigest ? { judgeDigest: cont.judgeDigest } : {}),
              detail: `Re-attached goal baseline failed (${evalRes.stepAbortedOutcome ?? jobResult.outcome})`,
            })
            .catch(() => {});
          return;
        }
        const baselineReviewOnlySet = new Set(
          goals
            .filter((g) => !g.run.trim() && (Boolean(g.review) || Boolean(parsedMf.reviewPanel)))
            .map((g) => g.id),
        );
        const passedIds = evalRes.passedGoalIds.filter((gid) => !baselineReviewOnlySet.has(gid));
        await rec
          .dispatch({
            type: "run.epoch_baseline_recorded",
            runId: job.runId,
            judgeEpoch: cont.judgeEpoch ?? liveRun.judgeEpoch ?? 1,
            campaignRevision: cont.campaignRevision ?? liveRun.campaignRevision ?? 0,
            baseCommitRef: cont.commitRef,
            status: "measured",
            ...(evalRes.primary !== undefined ? { primary: evalRes.primary } : {}),
            ...(cont.judgeDigest ? { judgeDigest: cont.judgeDigest } : {}),
            stage: evalRes.stage,
            passedGoalIds: passedIds,
            metrics: {
              verifiersPassed: evalRes.vOk,
              thresholdsPassed: evalRes.tOk,
              passedCount: passedIds.length,
              totalGoals: goals.length,
            },
            detail: `Goal baseline (re-attached): ${passedIds.length}/${goals.length} verifiers passed`,
          })
          .catch(() => {});
        return;
      }

      const attemptId = cont.attemptId ?? job.attemptId;
      const laneId = cont.laneId ?? job.laneId ?? "lane-1";
      if (!attemptId) return;
      const liveAtt = rec.getState().attempts[attemptId];
      if (!liveAtt || liveAtt.status !== "submitted") return;

      const [campRow] = await sql<CampaignRow>`
        SELECT campaign_id, name, mode, yaml, repo_url, git_credential_id
        FROM thermite_campaigns WHERE campaign_id = ${liveRun.campaignId}
      `;
      const repo = await resolveRepo(campRow, parsedMf, liveRun.repoId, liveRun).catch(() => null);
      let snapshot: JudgeSnapshot | null = null;
      let reattachRepoRef: string | undefined;
      const reattachAc = new AbortController();
      const onRootAbort = () => reattachAc.abort();
      rootScope.signal.addEventListener("abort", onRootAbort, { once: true });
      try {
        if (repo) {
          const matmulJudge =
            repo.repoId === "matmul-cpu" ||
            liveRun.repoId === "matmul-cpu" ||
            (!liveRun.repoId && parsedMf.name === "matmul-cpu");
          reattachRepoRef = await resolveBaseCommitForRepo(
            repo,
            parsedMf,
            resolvePinnedEpochBaseCommitRef(liveRun),
          );
          snapshot = await createJudgeSnapshot(parsedMf, {
            snapshotRoot: snapshotsDir,
            repoBarePath: repo.bareRepoPath,
            repoRef: reattachRepoRef,
            ...(matmulJudge ? { judgeFiles: MATMUL_CPU_JUDGE_FILES } : {}),
            forbiddenRoots: [worktreesDir],
          });
        }
        const reattachHiddenCfg = parsedMf.judge?.hidden;
        let reattachHiddenRepo: { repoId: string; commitRef: string; mountAt?: string } | null =
          null;
        if (reattachHiddenCfg?.repo?.url) {
          await assertSafeLocalRepoUrl(reattachHiddenCfg.repo.url);
          const hRepoId = hiddenMirrorRepoId(job.runId);
          await worktrees.ensureBareMirror(hRepoId, reattachHiddenCfg.repo.url, {
            gitCredentialId: reattachHiddenCfg.repo.credentialId ?? null,
          });
          const hSha = await worktrees.resolveCommitSha(
            hRepoId,
            reattachHiddenCfg.repo.ref ?? "HEAD",
          );
          if (!hSha) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              `Hidden judge repository ref "${reattachHiddenCfg.repo.ref ?? "HEAD"}" could not be resolved.`,
            );
          }
          reattachHiddenRepo = {
            repoId: hRepoId,
            commitRef: hSha,
            ...(reattachHiddenCfg.repo.mountAt ? { mountAt: reattachHiddenCfg.repo.mountAt } : {}),
          };
        }
        const reattachEpoch = randomBytes(3).toString("hex");
        const scopeId = (id: string) => (id.startsWith("job:") ? `${id}_ra_${reattachEpoch}` : id);
        const scopedRecord: ControlRecord = {
          sql: rec.sql,
          getState: () => rec.getState(),
          listEvents: (sinceSeq) => rec.listEvents(sinceSeq),
          async dispatch(ev) {
            if (ev.type === "job.dispatched") {
              const scopedId = scopeId(ev.jobId);
              coordinatorOwnedJobs.add(scopedId);
              try {
                return await rec.dispatch({ ...ev, jobId: scopedId });
              } catch (err) {
                coordinatorOwnedJobs.delete(scopedId);
                throw err;
              }
            }
            if (ev.type === "job.finished") {
              const scopedId = scopeId(ev.jobId);
              coordinatorOwnedJobs.delete(scopedId);
              return rec.dispatch({ ...ev, jobId: scopedId });
            }
            return rec.dispatch(ev);
          },
        };
        const runFollowupJob: JobRunner = async (innerJob, ctx) => {
          if (closed || reattachAc.signal.aborted) return { outcome: "cancelled", passed: false };
          const innerJobId = scopeId(innerJob.jobId);
          const stNow = rec.getState();
          const targetMid = stNow.jobs[innerJobId]?.machineId ?? job.machineId;
          const targetMachine = stNow.machines[targetMid];
          if (!targetMachine || !isMachineEligible(targetMachine)) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: `Machine "${targetMid}" ineligible`,
            };
          }
          const curRunNow = stNow.runs[job.runId] ?? liveRun;
          const resources = curRunNow.config.resources;
          const machineSlice =
            getAllocationForMachine(resources, targetMid) ??
            (getMachineAllocations(resources).length === 0 ? resources : undefined);
          const targetRes = extractMachineResources(targetMachine.devices);
          const runnerRamBytes =
            targetRes.ramBytes > 0
              ? targetRes.ramBytes
              : targetMachine.devices.find(
                  (d) => deviceMatchesPool(d, parsedMf.device) && d.memoryBytes,
                )?.memoryBytes;
          const hostLim = computeHostProportionalLimits({
            runnerRamBytes,
            overrides: parsedMf.limits,
          });
          const timeoutMs = opts.jobTimeoutMs ?? Math.max(1_000, innerJob.deadlineAt - clock.now());
          const effExecRole =
            ctx.executionRole ??
            innerJob.executionRole ??
            (innerJob.cleanRoom ? "clean_room" : "judge");
          const isCleanRoom =
            ctx.cleanRoom === true || innerJob.cleanRoom === true || effExecRole === "clean_room";
          const targetExternalLeases = realPluginHost?.getExternalMachineLeases(targetMid);
          const stateInnerJob = stNow.jobs[innerJobId];
          const persistedOrSpecLease = stateInnerJob?.resourceLease ?? innerJob.resourceLease;
          let effectiveLease: ResourceLease;
          if (persistedOrSpecLease) {
            if (
              persistedOrSpecLease.cpusetCpus === undefined &&
              isPoolCpuPinnedForLease(curRunNow, parsedMf, targetMachine, persistedOrSpecLease)
            ) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: `CPU core pinning lease missing persisted cpusetCpus in ControlState for job "${innerJobId}" on machine "${targetMid}"`,
              };
            }
            effectiveLease = persistedOrSpecLease;
          } else {
            const built = buildJobResourceLeaseResult({
              run: curRunNow,
              manifest: parsedMf,
              machine: targetMachine,
              deviceIds: innerJob.deviceIds,
              executionRole: isCleanRoom ? "clean_room" : effExecRole,
              laneId: innerJob.laneId,
              state: stNow,
              externalLeases: targetExternalLeases,
              excludeJobId: innerJobId,
            });
            if (!built.ok) {
              return {
                outcome: "crash_infra",
                passed: false,
                error: built.error,
              };
            }
            effectiveLease = built.lease;
          }
          const admitCheck = canAdmitExcludingJob(
            stNow,
            targetMachine,
            effectiveLease,
            innerJobId,
            targetExternalLeases,
          );
          if (!admitCheck.ok) {
            return {
              outcome: "crash_infra",
              passed: false,
              error: `Admission denied for machine "${targetMid}": ${admitCheck.reason ?? "capacity_exceeded"}`,
            };
          }
          const finalLease: ResourceLease =
            effectiveLease.isolationMode === undefined && admitCheck.effectiveIsolationMode
              ? { ...effectiveLease, isolationMode: admitCheck.effectiveIsolationMode }
              : effectiveLease;
          const resolvedDeviceIds = finalLease.deviceIds?.length
            ? [...finalLease.deviceIds]
            : innerJob.deviceIds;
          const effCpuCores = finalLease.cpuCores ?? machineSlice?.cpuCores;
          const limits: JobDispatchLimits = {
            memoryMb: finalLease.memoryMb ?? machineSlice?.memoryMb ?? hostLim.memoryMb,
            ...(effCpuCores !== undefined ? { cpuCores: effCpuCores } : {}),
            ...(machineSlice?.gpuCount !== undefined ? { gpuCount: machineSlice.gpuCount } : {}),
            ...(machineSlice?.gpuMemoryMb !== undefined
              ? { gpuMemoryMb: machineSlice.gpuMemoryMb }
              : {}),
            ...(parsedMf.runtime?.maxProcs !== undefined
              ? { maxProcs: parsedMf.runtime.maxProcs }
              : {}),
          };
          const reattachEpochNum = cont.judgeEpoch ?? curRunNow.judgeEpoch ?? 1;
          const canSkipCpuPinDrain = () =>
            finalLease.gpuMilliShare === 0 &&
            finalLease.cpusetCpus !== undefined &&
            !hasUnpinnedCpuWorkloadOnMachine(
              rec.getState(),
              targetMid,
              innerJobId,
              realPluginHost?.getExternalMachineLeases(targetMid),
            );
          const dispatched = await dispatchEnvelopedJob({
            job: innerJob,
            jobId: innerJobId,
            runId: job.runId,
            judgeEpoch: reattachEpochNum,
            targetMachine,
            deviceIds: resolvedDeviceIds,
            executionRole: effExecRole,
            isCleanRoom,
            includeHidden: ctx.includeHidden === true,
            finalLease,
            limits,
            timeoutMs,
            manifest: parsedMf,
            snapshot,
            ...(repo ? { repoId: repo.repoId } : {}),
            ...(reattachRepoRef ? { epochBaseCommitRef: reattachRepoRef } : {}),
            ...(ctx.commitRef ? { commitRef: ctx.commitRef } : {}),
            hiddenRepoMirrored: reattachHiddenRepo,
            ...(ctx.hiddenFiles ? { hiddenFiles: ctx.hiddenFiles } : {}),
            ...(ctx.steps?.length ? { steps: ctx.steps } : {}),
            env: { THERMITE_JOB_ROLE: ctx.role ?? "goal_check" },
            signal: reattachAc.signal,
            detachOnShutdown: innerJob.evalContinuation !== undefined,
            keepTokensOnClose: () => closed && innerJob.evalContinuation !== undefined,
            beforeDispatch: async () => {
              if (!isNonExclusiveFractionalLease(finalLease) && !canSkipCpuPinDrain()) {
                const drained = await waitForDevicesDrained(
                  targetMid,
                  resolvedDeviceIds,
                  reattachAc.signal,
                );
                if (reattachAc.signal.aborted || closed) return false;
                if (!drained) {
                  return {
                    ok: false as const,
                    outcome: "crash_infra" as const,
                    error: `Device(s) [${resolvedDeviceIds.join(", ")}] on "${targetMid}" not drained before dispatch.`,
                  };
                }
              }
              return !reattachAc.signal.aborted && !closed;
            },
          });
          if (!dispatched.ok) {
            return {
              outcome: dispatched.outcome,
              passed: false,
              ...(dispatched.error ? { error: dispatched.error } : {}),
            };
          }
          const r = dispatched.result;
          if (!isNonExclusiveFractionalLease(finalLease) && !canSkipCpuPinDrain()) {
            await waitForDevicesDrained(targetMid, resolvedDeviceIds, reattachAc.signal);
          }
          return {
            outcome: r.outcome,
            ...(r.errorHash ? { errorHash: r.errorHash } : {}),
            ...(r.error ? { error: sanitizeJobError(r.error) } : {}),
            ...(r.metrics
              ? { metrics: normalizeMetrics(r.metrics, parsedMf.score?.metric ?? "time_s") }
              : {}),
            ...(r.artifactsDigest ? { artifactsDigest: r.artifactsDigest } : {}),
            ...(r.runtimeImageDigest ? { runtimeImageDigest: r.runtimeImageDigest } : {}),
            ...(r.runtimeCacheHit !== undefined ? { runtimeCacheHit: r.runtimeCacheHit } : {}),
            ...(r.stepResults ? { stepResults: sanitizeJobStepResults(r.stepResults) } : {}),
            ...(typeof r.exitCode === "number" ? { exitCode: r.exitCode } : {}),
            ...(r.uploadedArtifacts?.length ? { uploadedArtifacts: r.uploadedArtifacts } : {}),
            ...(r.artifactWarnings?.length ? { artifactWarnings: r.artifactWarnings } : {}),
            ...(r.hiddenFeedbackCategory
              ? { hiddenFeedbackCategory: r.hiddenFeedbackCategory }
              : {}),
            passed: r.outcome === "ok",
          };
        };
        const harness = makeHarness(job.runId, true);
        const resolveModel = (req: {
          runId: string;
          role: ModelRole;
          laneId?: string;
          specOverride?: ModelSpec;
        }) =>
          resolveAttemptModel({
            run: rec.getState().runs[req.runId] ?? liveRun,
            role: req.role,
            laneId: req.laneId,
            specOverride: req.specOverride,
            harnessId: harness.id,
            providerStore,
            modelCache: srv.providerModelCache,
            authCoordinator: srv.providerAuthCoordinator,
            fetch: opts.fetch,
            skipUnmockedProbe: Boolean(opts.harness && !opts.fetch),
          });
        const reattachAdvisorRunner = createAdvisorRunner({
          harness,
          resolveModel,
          dispatch: (ev) => rec.dispatch(ev),
          now: () => clock.now(),
          runSignal: reattachAc.signal,
          publishLive,
          kbToolsForRole,
          kbBriefForRole,
          steering: steeringRegistry,
          pluginHost: realPluginHost ?? pluginHostProxy,
          getAgentExtensionApprovals,
          isOfflineMode,
          getCampaignExtensions,
          ...makeAdvisorExtras(rec),
        });
        const reattachEngine = createCampaignEngine({
          record: scopedRecord,
          pluginHost: pluginHostProxy,
          harness,
          wall,
          worktrees,
          runJob: runFollowupJob,
          now: () => clock.now(),
          modelConfig: resolveModel,
          onAdvisor: reattachAdvisorRunner.onAdvisor,
          getAgentExtensionApprovals,
          isOfflineMode,
          getCampaignExtensions,
          scratchRoot: scratchDir,
          runSignal: reattachAc.signal,
          effectsManagedByRecord: true,
          pendingJudgeWaits: sharedPendingJudgeWaits,
          awaitPendingAudit: (rid, aid) =>
            effectRouterRef ? effectRouterRef.awaitPendingAudit(rid, aid) : Promise.resolve(),
        });
        const out = await reattachEngine.completeReattachedGoalJob({
          runId: job.runId,
          attemptId,
          laneId,
          machineId: job.machineId,
          deviceIds: job.deviceIds,
          snapshotDir: snapshot?.dir,
          goals: parsedMf.goals ?? [],
          ...(parsedMf.guards?.length ? { guards: parsedMf.guards } : {}),
          reviewPanel: parsedMf.reviewPanel,
          ...(parsedMf.build ? { build: parsedMf.build } : {}),
          ...(parsedMf.check ? { check: parsedMf.check } : {}),
          ...(parsedMf.judge?.hidden?.hiddenFeedback
            ? { hiddenFeedback: parsedMf.judge.hidden.hiddenFeedback }
            : {}),
          ...(parsedMf.runtime ? { runtime: parsedMf.runtime } : {}),
          ...((opts.jobTimeoutMs ?? parsedMf.limits?.timeoutMs)
            ? { timeoutMs: opts.jobTimeoutMs ?? parsedMf.limits?.timeoutMs }
            : {}),
          runSignal: reattachAc.signal,
          ...(job.resourceLease ? { resourceLease: job.resourceLease } : {}),
          judgeId: STATISTICAL_JUDGE_ID,
          continuation: cont,
          jobResult,
        });
        if (out.promoted && rec.getState().runs[job.runId]?.status === "running") {
          await rec
            .dispatch({
              type: "run.status_changed",
              runId: job.runId,
              status: "completed",
              reason: "goal_achieved",
              actor: CONTROL_ACTOR,
            })
            .catch(() => {});
        }
      } catch (err) {
        if (!(err instanceof ControlShutdownDetachError)) {
          log(`re-attached job ${job.jobId} failed: ${errMsg(err)}`);
        }
      } finally {
        rootScope.signal.removeEventListener("abort", onRootAbort);
        await snapshot?.cleanup().catch(() => {});
      }
    };

    const effectRouter = createEffectRouter({
      bus: serverBus,
      clock,
      rootScope,
      isCoordinatorOwnedJob: (jobId) => coordinatorOwnedJobs.has(jobId),
      dispatchJobEnriched: async (machineId, job) => {
        const stNow = recordRef?.getState();
        const targetMachine = stNow?.machines[machineId];
        if (stNow && targetMachine) {
          const lease: ResourceLease = job.resourceLease ?? {
            gpuMilliShare: job.deviceIds.length > 0 ? WHOLE_GPU_MILLI_SHARE : 0,
            ...(job.deviceIds.length > 0 ? { deviceIds: [...job.deviceIds] } : {}),
            ...(job.deviceIds.length > 0 ? { exclusive: true } : {}),
          };
          const admit = canAdmitExcludingJob(
            stNow,
            targetMachine,
            lease,
            job.jobId,
            realPluginHost?.getExternalMachineLeases(machineId),
          );
          if (!admit.ok) {
            log(
              `admission denied for enriched job ${job.jobId} on ${machineId}: ${admit.reason ?? "capacity_exceeded"}`,
            );
            return;
          }
        }
        await rawBus.dispatchJob(machineId, job);
      },
      enqueueRejudge,
      runAdvisor: runAdvisorForEffect,
      runGitSync: runGitSyncForEffect,
      onPersistedEvents,
      redactPublicLiveDelta: (ef, state) =>
        redactHiddenLiveDelta(ef.delta, getHiddenGoalIdsForRun(ef.runId, state)),
      onEffectError: (ef, err) => {
        if (!closed) log(`effect ${ef.kind} error: ${errMsg(err)}`);
      },
    });
    effectRouterRef = effectRouter;

    type BundledPluginSpec = Readonly<{
      manifest: PluginManifest;
      defaultEnabled: boolean;
      core?: boolean;
      defaultSettings?: Readonly<Record<string, string>>;
      create: () => { manifest: PluginManifest; setup: PluginSetup };
    }>;
    const getPrincipalDirectory = async (): Promise<readonly NatsPrincipalEntry[]> => {
      const mRows = await sql<{ machine_id: string; public_key: string }>`
        SELECT machine_id, public_key FROM thermite_machines WHERE status <> 'retired' ORDER BY machine_id
      `;
      return [
        {
          account: "THERMITE",
          role: "control",
          nkeyPrefix: `${controlKey.publicKey.slice(0, 8)}…`,
        },
        {
          account: "SYS",
          role: "system",
          nkeyPrefix: `${systemKey.publicKey.slice(0, 8)}…`,
        },
        ...mRows.map((r) => ({
          account: "THERMITE" as const,
          role: `runner:${String(r.machine_id)}`,
          nkeyPrefix: `${String(r.public_key).slice(0, 8)}…`,
        })),
      ];
    };
    const BUNDLED_PLUGINS = new Map<string, BundledPluginSpec>([
      [
        NATS_PLUGIN_MANIFEST.name,
        {
          manifest: NATS_PLUGIN_MANIFEST,
          defaultEnabled: true,
          create: () =>
            createNatsPlugin({
              bus: serverBus,
              natsUrl,
              getPrincipalDirectory,
              ...(opts.fetch ? { fetch: opts.fetch } : {}),
            }),
        },
      ],
      [
        DASHBOARDS_PLUGIN_MANIFEST.name,
        {
          manifest: DASHBOARDS_PLUGIN_MANIFEST,
          defaultEnabled: true,
          core: true,
          create: () => createDashboardsPlugin(),
        },
      ],
      [
        NOTEBOOKS_PLUGIN_MANIFEST.name,
        {
          manifest: NOTEBOOKS_PLUGIN_MANIFEST,
          defaultEnabled: true,
          core: true,
          create: () =>
            createNotebooksPlugin({
              getState: () => {
                if (!recordRef) {
                  throw new ThermiteError("INTERNAL", "Control record not initialized.");
                }
                return recordRef.getState();
              },
              bus: serverBus,
              getExternalMachineLeases: (machineId) =>
                realPluginHost?.getExternalMachineLeases(machineId) ?? [],
              issueGitReadToken: ({ jobId, machineId, repoId, ttlMs }) => {
                if (isHiddenMirrorRepoId(repoId)) {
                  throw new ThermiteError(
                    "FORBIDDEN",
                    "Hidden mirrors cannot be attached to notebooks.",
                  );
                }
                if (!server) {
                  throw new ThermiteError("INTERNAL", "Control server not initialized.");
                }
                return server.jobTokens.issue({
                  jobId,
                  machineId,
                  repoId,
                  ...(ttlMs !== undefined ? { ttlMs } : {}),
                  hidden: false,
                });
              },
              revokeGitReadToken: (token) => {
                server?.jobTokens.revoke(token);
              },
              resolveRunRepo: (runId) => {
                const run = recordRef?.getState().runs[runId];
                const repoId = resolveEffectiveRepoIdForRun(run);
                if (!repoId || isHiddenMirrorRepoId(repoId)) return null;
                return {
                  repoId,
                  repoUrl: `${gitBaseUrl()}/git/${encodeURIComponent(repoId)}.git`,
                };
              },
              issueArtifactPrepToken: (providerId, req) =>
                realPluginHost
                  ? realPluginHost.issueArtifactPrepToken(providerId, req)
                  : Promise.resolve(null),
              revokeArtifactPrepToken: (jobId) =>
                realPluginHost
                  ? realPluginHost.revokeArtifactPrepTokensForJob(jobId)
                  : Promise.resolve(),
              getMachineNames: async () => {
                const rows = await sql`SELECT machine_id, name FROM thermite_machines`;
                const out: Record<string, string> = {};
                for (const row of rows) {
                  const id = typeof row.machine_id === "string" ? row.machine_id : "";
                  const name = typeof row.name === "string" ? row.name.trim() : "";
                  if (id && name) out[id] = name;
                }
                return out;
              },
              getControlUrl: () => gitBaseUrl(),
              now: () => clock.now(),
              audit: async (entry) => {
                await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date(clock.now()).toISOString()},${entry.action},${entry.capability},${entry.principalId},${entry.principalKind},${entry.grantId},${entry.ok},${entry.errorCode ?? null},${JSON.stringify(entry.scope ?? {})}::jsonb)`;
              },
            }),
        },
      ],
      [
        WEB_PLUGIN_MANIFEST.name,
        {
          manifest: WEB_PLUGIN_MANIFEST,
          defaultEnabled: true,
          core: false,
          create: () =>
            createWebPlugin({
              ...(opts.fetch ? { fetch: opts.fetch } : {}),
              ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
              now: () => clock.now(),
            }),
        },
      ],
    ]);
    const thermyDisabled = isEnvTruthy(process.env.THERMITE_DISABLE_THERMY);
    if (!thermyDisabled) {
      const thermyDatabaseUrl = process.env.THERMITE_THERMY_DATABASE_URL?.trim() || undefined;
      BUNDLED_PLUGINS.set(THERMY_PLUGIN_MANIFEST.name, {
        manifest: THERMY_PLUGIN_MANIFEST,
        defaultEnabled: true,
        core: true,
        create: () =>
          createThermyPlugin({
            getState: () => {
              if (!recordRef) {
                throw new ThermiteError("INTERNAL", "Control record not initialized.");
              }
              return recordRef.getState();
            },
            getCampaignNames: async () => {
              const rows = await sql<{ campaign_id: string; name: string }>`
                SELECT campaign_id, name FROM thermite_campaigns
              `;
              return new Map(rows.map((r) => [r.campaign_id, r.name]));
            },
            getDoor: () => doorRef,
            resolveInstalledPluginPrefixes,
            subscribePluginActionsChanged,
            providerStore,
            providerModelCache,
            ...(server?.providerAuthCoordinator
              ? { authCoordinator: server.providerAuthCoordinator }
              : {}),
            ...(llmStoreRef ? { llmStore: llmStoreRef } : {}),
            getDailySpendUsd: async (dayStartMs) => {
              const [row] = await sql<{ total: string | number | null }>`
                SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total
                FROM thermite_llm_requests
                WHERE role = 'thermy' AND started_at_ms >= ${dayStartMs}
              `;
              const total = Number(row?.total ?? 0);
              return Number.isFinite(total) ? total : 0;
            },
            secrets,
            ...(thermyDatabaseUrl ? { thermyDatabaseUrl } : {}),
            dataDir: join(dataDir, "thermy"),
            ...(opts.fetch ? { fetch: opts.fetch } : {}),
            ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
            now: () => clock.now(),
          }),
      });
    }
    const corePluginSlugs = [...BUNDLED_PLUGINS.values()]
      .filter((b) => b.core === true)
      .map((b) => b.manifest.name);
    const parseRowSettings = (raw: unknown): Record<string, unknown> =>
      typeof raw === "string"
        ? (JSON.parse(raw) as Record<string, unknown>)
        : raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
    const toStringSettings = (raw?: Readonly<Record<string, unknown>>): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!raw) return out;
      for (const [k, v] of Object.entries(raw)) {
        if (v !== undefined && v !== null) out[k] = typeof v === "string" ? v : JSON.stringify(v);
      }
      return out;
    };
    const deriveBundledOrDiskSlug = (source: string): string | null => {
      const trimmed = source.trim();
      if (trimmed.startsWith("bundled:")) {
        const sub = trimmed.slice(8).trim();
        return PLUGIN_SLUG_STRICT_RE.test(sub) ? sub : null;
      }
      return derivePluginSlugFromSource(trimmed);
    };
    const loadBundledPlugin = async (
      spec: BundledPluginSpec,
      settings?: Readonly<Record<string, unknown>>,
    ) => {
      if (!realPluginHost) return null;
      const def = spec.create();
      const sealed = await sealAndStripPluginSecretSettings({
        manifest: def.manifest,
        settings,
        secrets,
      });
      const bundledExt = def.manifest.extensions["com.usethermite"];
      const usesSql = bundledExt.database !== false && Boolean(bundledExt.migrations);
      const pluginSql = usesSql
        ? sql.begin && sql.unsafe
          ? await createPluginSql(sql, def.manifest.name)
          : sql
        : undefined;
      const prevJudgeIds = new Set(realPluginHost.judges.keys());
      try {
        await realPluginHost.load({
          manifest: def.manifest,
          setup: def.setup,
          ...(pluginSql ? { sql: pluginSql } : {}),
          secrets: secrets.forPlugin(def.manifest.name),
          settings: { ...(spec.defaultSettings ?? {}), ...toStringSettings(sealed.publicSettings) },
          log: (...parts: unknown[]) =>
            log(`[plugin:${def.manifest.name}] ${parts.map(String).join(" ")}`),
        });
      } catch (loadErr) {
        await restorePluginSecrets({
          pluginName: def.manifest.name,
          secrets,
          previousSecrets: sealed.previousSecrets,
        }).catch(() => {});
        throw loadErr;
      }
      if (sealed.hadSecretKeys) {
        await scrubPlaintextPluginSettingsRow(sql, def.manifest.name, sealed.publicSettings);
      }
      await verifyRegisteredJudges(realPluginHost, prevJudgeIds, (...parts) =>
        log(parts.map(String).join(" ")),
      );
      return {
        name: def.manifest.name,
        version: def.manifest.version,
        description: def.manifest.description,
        persistedSettings: sealed.publicSettings,
      };
    };

    const bundledPluginSlugs = new Set<string>(["git-sync", ...BUNDLED_PLUGINS.keys()]);
    const pluginMutex = createPluginSlugMutex();

    const readPriorPluginSettings = async (
      pluginName: string,
    ): Promise<Record<string, unknown>> => {
      try {
        const rows = await sql<{ settings: unknown }>`
          SELECT settings FROM thermite_plugins WHERE name = ${pluginName}
        `;
        return parseRowSettings(rows[0]?.settings);
      } catch {
        return {};
      }
    };

    const resolveBareRepoPath = (run: RunState): string | null => {
      try {
        const perRun = worktrees.resolveRunBareRepoPath(run.runId);
        if (existsSync(join(perRun, "HEAD"))) return perRun;
      } catch {
        // Ignore invalid runId segment
      }
      if (run.repoId) {
        const pinned = join(reposDir, `${sanitizeId(run.repoId, "repo")}.git`);
        return existsSync(join(pinned, "HEAD")) ? pinned : null;
      }
      const cached = campaignRepos.get(run.campaignId);
      if (cached && existsSync(join(cached.bareRepoPath, "HEAD"))) return cached.bareRepoPath;
      return null;
    };
    const resolveRunRemoteUrl = (run: RunState): string | null => {
      if (run.remoteUrl?.trim()) return run.remoteUrl.trim();
      const cached = campaignRepos.get(run.campaignId)?.remoteUrl?.trim();
      if (cached) return cached;
      if (run.campaignYaml) {
        const parsed = parseCampaignYaml(run.campaignYaml);
        const yamlRepo = parsed.manifest?.repo?.trim();
        if (yamlRepo) return yamlRepo;
      }
      return null;
    };
    const getLiveGitSettings = async (): Promise<LiveGitSettings | null> => {
      const [row] = await sql<{ value: unknown }>`
        SELECT value FROM thermite_settings WHERE section = 'git'
      `.catch(() => []);
      if (!row) return null;
      let parsed: unknown = row.value;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          return null;
        }
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      const rawMode = typeof rec.mode === "string" ? rec.mode.trim() : undefined;
      const mode =
        rawMode === "push" || rawMode === "pr" || rawMode === "tag" || rawMode === "none"
          ? rawMode
          : undefined;
      const remote =
        typeof rec.remote === "string" && rec.remote.trim() ? rec.remote.trim() : undefined;
      return {
        ...(mode !== undefined ? { mode } : {}),
        ...(remote !== undefined ? { remote } : {}),
      };
    };
    const getRunGitCredentialId = async (run: RunState): Promise<string | null> => {
      const [row] = await sql<{ git_credential_id: string | null }>`
        SELECT git_credential_id FROM thermite_campaigns WHERE campaign_id = ${run.campaignId}
      `.catch(() => []);
      return row?.git_credential_id ?? campaignRepos.get(run.campaignId)?.gitCredentialId ?? null;
    };
    const gitSyncSpec: BundledPluginSpec = {
      manifest: GIT_SYNC_MANIFEST,
      defaultEnabled: true,
      defaultSettings: { bundlesDir },
      create: () =>
        createGitSyncPlugin({
          getRun: (id) => server?.record.getState().runs[id],
          getAttempt: (id) => server?.record.getState().attempts[id],
          hasInvalidatedAttempt: (runId) => {
            const st = server?.record.getState();
            if (!st) return false;
            if (st.runs[runId]?.hasInvalidatedAttempt) return true;
            return Object.values(st.attempts).some(
              (a) => a.runId === runId && a.status === "invalidated",
            );
          },
          getBareRepoPath: resolveBareRepoPath,
          getRemoteUrl: resolveRunRemoteUrl,
          getGitCredentialId: getRunGitCredentialId,
          resolveAuth: (repoUrl, explicitCredId) =>
            gitCredentialStore.resolveAuth(repoUrl, explicitCredId),
          getGitSettings: getLiveGitSettings,
          ...(opts.allowLoopbackGit !== undefined ? { allowLoopback: opts.allowLoopbackGit } : {}),
          ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
          dispatchEvent: (ev) => {
            if (!server) throw new ThermiteError("INTERNAL", "Control server closed.");
            return server.record.dispatch(ev);
          },
          dataDir,
          bundlesDir,
          fetch: opts.fetch,
          onReady: (api) => {
            gitSyncApi = api;
          },
        }),
    };

    const onPluginInstall = async ({
      source,
      settings,
    }: {
      source: string;
      settings?: Readonly<Record<string, string>>;
    }) => {
      if (!realPluginHost) return null;
      const slug = deriveBundledOrDiskSlug(source);
      if (!slug) return null;
      const bundled = BUNDLED_PLUGINS.get(slug) ?? (slug === "git-sync" ? gitSyncSpec : undefined);
      if (bundled) {
        const wasLoaded = Boolean(realPluginHost.getPlugin(bundled.manifest.name));
        const prevSettings = wasLoaded ? await readPriorPluginSettings(bundled.manifest.name) : {};
        if (wasLoaded) {
          await realPluginHost.unload(bundled.manifest.name);
        }
        try {
          return await loadBundledPlugin(bundled, settings);
        } catch (loadErr) {
          if (wasLoaded) {
            await loadBundledPlugin(bundled, prevSettings).catch(() => {});
          }
          throw loadErr;
        }
      }
      const effective = await resolveEffectivePluginDir(slug, {
        pluginsDir,
        dataDir,
        bundledSlugs: bundledPluginSlugs,
      });
      if (!effective) return null;
      const wasLoaded = Boolean(realPluginHost.getPlugin(effective.manifest.name));
      const prevSettings = wasLoaded ? await readPriorPluginSettings(effective.manifest.name) : {};
      if (wasLoaded) {
        await realPluginHost.unload(effective.manifest.name);
      }
      let loaded: Awaited<ReturnType<typeof loadPluginFromDisk>>;
      try {
        loaded = await loadPluginFromDisk({
          pluginsDir: effective.pluginsRoot,
          slug,
          sql,
          secrets,
          pluginHost: realPluginHost,
          settings,
          onLog: log,
        });
      } catch (loadErr) {
        if (wasLoaded) {
          await loadPluginFromDisk({
            pluginsDir: effective.pluginsRoot,
            slug,
            sql,
            secrets,
            pluginHost: realPluginHost,
            settings: prevSettings,
            onLog: log,
          }).catch(() => {});
        }
        throw loadErr;
      }
      const activeManifest = realPluginHost.getPlugin(loaded.name) ?? effective.manifest;
      const { publicSettings } = partitionPluginSecretSettings(activeManifest, settings);
      return {
        ...loaded,
        persistedSettings: publicSettings,
      };
    };
    const onPluginUninstall = async (pluginName: string) => {
      if (BUNDLED_PLUGINS.get(pluginName)?.core === true) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Core plugin "${pluginName}" is required by Thermite and cannot be uninstalled.`,
        );
      }
      if (realPluginHost?.getPlugin(pluginName)) {
        await realPluginHost.unload(pluginName);
      }
      await removePluginOverlay(dataDir, pluginName);
    };
    const onPluginSetEnabled = async (pluginName: string, enabled: boolean) => {
      if (enabled && thermyDisabled && pluginName === THERMY_PLUGIN_MANIFEST.name) {
        throw new ThermiteError(
          "CONFLICT",
          "Thermy is disabled by server configuration (--no-thermy / THERMITE_DISABLE_THERMY); restart Control without that flag to enable it.",
        );
      }
      if (!enabled && BUNDLED_PLUGINS.get(pluginName)?.core === true) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Core plugin "${pluginName}" is required by Thermite and cannot be disabled.`,
        );
      }
      if (!realPluginHost) return;
      if (!enabled) {
        if (realPluginHost.getPlugin(pluginName)) {
          await realPluginHost.unload(pluginName);
        }
        return;
      }
      if (realPluginHost.getPlugin(pluginName)) return;
      const [row] = await sql<{ source: string; version: string; settings: unknown }>`
        SELECT source, version, settings FROM thermite_plugins WHERE name = ${pluginName}
      `;
      if (!row) return;
      const rawSettings = parseRowSettings(row.settings);
      const bundled =
        BUNDLED_PLUGINS.get(pluginName) ?? (pluginName === "git-sync" ? gitSyncSpec : undefined);
      if (bundled) {
        await loadBundledPlugin(bundled, rawSettings);
        return;
      }
      const slug = PLUGIN_SLUG_STRICT_RE.test(pluginName)
        ? pluginName
        : derivePluginSlugFromSource(String(row.source ?? ""));
      if (!slug) return;
      const effective = await resolveEffectivePluginDir(slug, {
        pluginsDir,
        dataDir,
        bundledSlugs: bundledPluginSlugs,
      });
      if (!effective) return;
      const loaded = await loadPluginFromDisk({
        pluginsDir: effective.pluginsRoot,
        slug,
        sql,
        secrets,
        pluginHost: realPluginHost,
        settings: rawSettings,
        onLog: log,
      });
      if (loaded.version !== String(row.version)) {
        await sql`
          UPDATE thermite_plugins
          SET version = ${loaded.version}, description = ${loaded.description}
          WHERE name = ${pluginName}
        `;
      }
    };

    // 10. Boot Control server first so bound port is known for PluginHost.localUrl (#17)
    server = await createControlServer({
      sql,
      bus: serverBus,
      kb,
      secrets,
      providerStore,
      providerModelCache,
      gitCredentialStore,
      gitPreflightCache: opts.gitPreflightCache,
      allowLoopbackGit: opts.allowLoopbackGit,
      resolveGitHost: opts.resolveHost,
      registryClient: opts.registryClient,
      registryFetch: opts.registryFetch,
      resolveRegistryHost: opts.resolveRegistryHost ?? opts.resolveHost,
      allowLoopbackRegistryForTests: opts.allowLoopbackRegistryForTests,
      registryRepoRoot: opts.registryRepoRoot,
      bundledRegistryPaths: opts.bundledRegistryPaths,
      controlVersion: opts.controlVersion,
      pluginMutex,
      logIngestWriter,
      llmExchangeStore,
      metricRollupWriter,
      telemetryStore,
      getObservabilitySettings,
      onObservabilitySettingsUpdated: (next) => {
        observabilitySettings = next;
      },
      getPricingSettings,
      onPricingSettingsUpdated: (next) => {
        pricingSettings = next;
      },
      getAgentExtensionApprovals,
      pluginHost: pluginHostProxy,
      host,
      port,
      natsUrl,
      ...(wsFallbackUrl ? { wsFallbackUrl } : {}),
      natsWsUpstreamUrl,
      busCaPem,
      reposDir,
      dataDir,
      controlRequestsDir: opts.controlRequestsDir,
      noAuthLoopback,
      portalDistDir: opts.portalDistDir,
      pluginsDir,
      bundledPluginManifests: [
        GIT_SYNC_MANIFEST,
        ...[...BUNDLED_PLUGINS.values()].map((b) => b.manifest),
      ],
      corePluginSlugs,
      natsUsersConfig: {
        configPath: natsUsersConfigPath,
        controlPubKey: controlKey.publicKey,
        systemPubKey: systemKey.publicKey,
        includeJetstream: !omitJetstream,
        fileMode: 0o644,
      },
      now: () => clock.now(),
      executeEffect: async (ef, st, causalMeta) => {
        if (
          inBusHeartbeat === 0 &&
          ef.kind === "notify_live" &&
          ef.scope.startsWith("machine.") &&
          ef.delta &&
          typeof ef.delta === "object" &&
          (ef.delta as { type?: unknown }).type === "machine.heartbeat"
        ) {
          for (const wake of [...hbWaiters]) wake();
          resumeWaitingBootReconnectRuns(st);
          scheduleAutoRecoverNoMachineRuns(st);
          scheduleAutoRecoverInfraPausedRuns(st);
        }
        currentEffectCausalMeta = ef.kind === "persist_pg" ? causalMeta : undefined;
        try {
          await effectRouter.execute(ef, st);
        } finally {
          currentEffectCausalMeta = undefined;
        }
      },
      normalizeJobResult,
      onRunConfigUpdated: () => undefined,
      onPluginInstall,
      onPluginUninstall,
      onPluginSetEnabled,
      onReverifyMachine: reverifyMachineWall,
      onPruneMachineCache: pruneMachineRuntimeCache,
      onSetMachineArtifactStorage: setMachineArtifactStorage,
      onSetMachineArtifactPlugins: setMachineArtifactPlugins,
      onTerminalInput: (input) => steeringRegistry.steer(input),
      onLaneReset,
      getBootstrapLog: (runId: string) => bootstrapLogBuffer.getLog(runId),
      getActiveCampaignRevision: (runId: string) => activeRunRevisions.get(runId),
      getActiveWorkerLaneIds: (runId: string) => {
        const slot = runSlots.get(runId);
        if (slot?.state !== "running") return undefined;
        const ids: string[] = [];
        for (const [laneId, handle] of slot.lanes) {
          if (!handle.draining) ids.push(laneId);
        }
        return ids;
      },
      getResearchSources: (runId: string, judgeEpoch?: number) => {
        const curRun = recordRef?.getState().runs[runId];
        const entry = findResearchEpochEntry(
          runId,
          judgeEpoch ?? curRun?.judgeEpoch ?? 1,
          curRun?.judgeContractDigest,
        );
        if (!entry) return null;
        return {
          archived: entry.archived.map((s) => ({
            sourceId: s.sourceId,
            title: s.title || s.url,
            url: s.url,
            sha256Short: s.sha256.slice(0, 12),
          })),
          blocked: entry.blocked.map((b) => ({ url: b.url, reason: b.reason })),
        };
      },
      liveBuffer: runLiveBuffer,
    });
    doorRef = server.door;
    recordRef = server.record;
    machineTransportsRef = server.machineTransports;
    serverUrl =
      host === "0.0.0.0"
        ? `http://127.0.0.1:${server.port}`
        : host === "::" || host === "[::]"
          ? `http://[::1]:${server.port}`
          : server.url;

    // 10b. HIGH-08: Reconcile thermite_machines table with authoritative replayed ControlState & snapshot pre-restart jobs
    {
      const bootState = server.record.getState();
      for (const se of await server.record.listEvents(0).catch(() => [])) {
        if (
          se.event.type === "need.resolved" &&
          typeof se.event.note === "string" &&
          se.event.note.trim()
        ) {
          resolvedNeedNotes.set(se.event.needId, se.event.note.trim());
        }
      }
      for (const m of Object.values(bootState.machines)) {
        if (m.status !== "retired" && m.lastHeartbeatAt === undefined) {
          bootPreexistingMachineIds.add(m.machineId);
        }
      }
      const dbMachineRows = await sql<{
        machine_id: string;
        public_key: string;
        status: string;
        wall_passed: boolean;
      }>`SELECT machine_id, public_key, status, wall_passed FROM thermite_machines`;
      let retiredMembershipChanged = false;
      for (const row of dbMachineRows) {
        const mid = String(row.machine_id);
        const m = bootState.machines[mid];
        if (!m) continue;
        const dbStatus = String(row.status);
        const dbWallPassed = Boolean(row.wall_passed);
        if (dbStatus !== m.status || dbWallPassed !== m.wallPassed) {
          await sql`
            UPDATE thermite_machines
            SET status = ${m.status}, wall_passed = ${m.wallPassed}, updated_at = NOW()
            WHERE machine_id = ${mid}
          `;
          if ((dbStatus === "retired") !== (m.status === "retired")) {
            retiredMembershipChanged = true;
          }
        }
      }
      if (retiredMembershipChanged) {
        const syncedRows = await sql<{ machine_id: string; public_key: string }>`
          SELECT machine_id, public_key FROM thermite_machines WHERE status <> 'retired'
        `;
        const syncedRunners: NatsRunnerEntry[] = syncedRows.map((r) => ({
          machineId: String(r.machine_id),
          publicKey: String(r.public_key),
        }));
        await rawBus
          .syncUsersConfig({
            configPath: natsUsersConfigPath,
            controlPubKey: controlKey.publicKey,
            systemPubKey: systemKey.publicKey,
            runners: syncedRunners,
            includeJetstream: !omitJetstream,
            fileMode: 0o644,
          })
          .catch((err) => {
            log(`NATS users.conf resync after boot machine reconciliation skipped: ${errMsg(err)}`);
          });
        for (const r of syncedRunners) {
          await rawBus.ensureRunnerConsumer(r.machineId).catch(() => {});
        }
      }
      const activeJobAttemptIds = new Set<string>();
      const reattachingAttemptIds = new Set<string>();
      for (const j of Object.values(bootState.jobs)) {
        if (j.status === "running" || j.status === "cancelling") {
          const isDurableReattachable =
            j.status === "running" &&
            j.evalContinuation !== undefined &&
            !j.jobId.startsWith("preview:") &&
            j.kind !== "worker_preview" &&
            j.executionRole !== "worker_preview" &&
            bootState.runs[j.runId]?.status === "running";
          if (isDurableReattachable) {
            reattachingJobs.set(j.jobId, { job: j, confirmedActive: false });
            const rset = bootReattachJobsByMachine.get(j.machineId) ?? new Set<string>();
            rset.add(j.jobId);
            bootReattachJobsByMachine.set(j.machineId, rset);
            if (j.attemptId) {
              activeJobAttemptIds.add(j.attemptId);
              reattachingAttemptIds.add(j.attemptId);
            }
          } else {
            const set = bootOrphanJobsByMachine.get(j.machineId) ?? new Set<string>();
            set.add(j.jobId);
            bootOrphanJobsByMachine.set(j.machineId, set);
            if (j.attemptId) activeJobAttemptIds.add(j.attemptId);
          }
        }
      }
      // Boot orphan cleanup: abort submitted attempts with 0 active jobs so they never stay stuck.
      for (const att of Object.values(bootState.attempts)) {
        if (att.status !== "submitted" || activeJobAttemptIds.has(att.attemptId)) continue;
        await server.record
          .dispatch({
            type: "attempt.aborted",
            runId: att.runId,
            attemptId: att.attemptId,
            laneId: att.laneId,
            outcome: "cancelled",
            reason: "orphaned_across_control_restart",
          })
          .catch(() => undefined);
      }
      // Boot orphan cleanup for P1 leases: release stale claimed ideas (except those tied to re-attaching jobs)
      const reattachingIdeaIds = new Set<string>();
      for (const aid of reattachingAttemptIds) {
        const iid = bootState.attempts[aid]?.ideaId;
        if (iid) reattachingIdeaIds.add(iid);
      }
      for (const idea of Object.values(bootState.ideas)) {
        if (
          idea.status !== "claimed" ||
          !idea.claimedByLaneId ||
          idea.claimToken === undefined ||
          reattachingIdeaIds.has(idea.ideaId)
        ) {
          continue;
        }
        await server.record
          .dispatch({
            type: "idea.released",
            runId: idea.runId,
            ideaId: idea.ideaId,
            claimToken: idea.claimToken,
            reason: "control_restarted",
            infra: true,
          })
          .catch(() => undefined);
      }
      for (const r of Object.values(bootState.runs)) {
        if (!r.teacherRun) continue;
        await server.record
          .dispatch({
            type: "teacher.timed_out",
            runId: r.runId,
            token: r.teacherRun.token,
            reason: "control_restarted",
          })
          .catch(() => undefined);
      }
    }

    // 11. Create PluginHost with bound localUrl & register default statistical judge
    const activeCallerGrants = new Set<PolicyGrant>();
    const cloneFrozenGrant = (g: PolicyGrant): PolicyGrant => {
      const copy = structuredClone(g);
      Object.freeze(copy.capabilities);
      if (copy.scope) Object.freeze(copy.scope);
      return Object.freeze(copy);
    };
    const withHookTimeout: PluginHookTimeoutRunner = async <T>(
      fn: () => Promise<T>,
      timeoutMs: number,
    ): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          fn(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new PluginHookTimeoutError(timeoutMs));
            }, timeoutMs);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const isAllowNonAirGappedWorkers = async (): Promise<boolean> => {
      if (await isOfflineMode().catch(() => true)) return false;
      const webApi = realPluginHost?.getProvidedApi<WebProvidedApi>("web");
      if (!webApi) return false;
      return Boolean(await webApi.isAllowNonAirGappedWorkers().catch(() => false));
    };
    const controlRecord = server.record;
    const reactorHost = createEventReactorHost({
      sql,
      getState: () => controlRecord.getState(),
      getDoor: () => doorRef,
      isOfflineMode,
      clock,
      shutdownSignal: rootScope.signal,
      log,
    });
    reactorHostRef = reactorHost;
    const rawPluginHost = createPluginHost({
      thermiteVersion: THERMITE_VERSION.replace(/-.+$/, ""),
      localUrl: serverUrl,
      isOfflineMode,
      isAllowNonAirGappedWorkers,
      withHookTimeout,
      eventReactors: reactorHost.pluginHostBridge,
      onEventError: ({ pluginName, eventType, error }) => {
        if (!closed) log(`plugin ${pluginName} onEvent(${eventType}) error: ${errMsg(error)}`);
      },
      verifyGrant: (g) => activeCallerGrants.has(g),
      callAction: async <N extends CoreActionName>(
        name: N,
        input: InputOf<N>,
        grant: PolicyGrant | null,
      ): Promise<OutputOf<N>> => {
        if (!doorRef) throw new ThermiteError("INTERNAL", "Control door not initialized.");
        if (!grant) throw new ThermiteError("UNAUTHORIZED", "Plugin grant required.");
        return doorRef.execute(name, input, {
          principalId: `plugin:${grant.id}`,
          grant,
          nowMs: clock.now(),
        });
      },
      registerPluginActions: (p, bindings) => {
        const wrapped: readonly PluginActionBinding[] = bindings.map((b) => ({
          def: b.def,
          handler: async (input, ctx) => {
            const frozen = cloneFrozenGrant(ctx.grant);
            activeCallerGrants.add(frozen);
            try {
              return await b.handler(input, { ...ctx, grant: frozen });
            } finally {
              activeCallerGrants.delete(frozen);
            }
          },
        }));
        doorRef?.registerPluginActions(p, wrapped);
        registeredPluginActionSlugs.add(p);
        notifyPluginActionsChanged();
      },
      unregisterPluginActions: (p) => {
        doorRef?.unregisterPluginActions(p);
        registeredPluginActionSlugs.delete(p);
        notifyPluginActionsChanged();
      },
      dispatchMachineArtifactOp,
    });
    const pluginHost: PluginHost = {
      ...rawPluginHost,
      async load(spec) {
        const manifest = await rawPluginHost.load(spec);
        loadedPluginOrder.push(manifest.name);
        return manifest;
      },
      async unload(name) {
        try {
          await rawPluginHost.unload(name);
        } finally {
          const idx = loadedPluginOrder.lastIndexOf(name);
          if (idx >= 0) loadedPluginOrder.splice(idx, 1);
        }
      },
    };
    realPluginHost = pluginHost;

    // Register Core default Teacher kickoff hook through the same t.registerHook pipeline so plugins
    // can customize priority/topic or observe run.started cleanly (REQ-134).
    pluginHost.registerCoreHook(
      "run.started",
      (input) => {
        const liveRun = recordRef?.getState().runs[input.runId];
        if (liveRun?.status !== "running" || liveRun.advisorsPaused) return undefined;
        if (resolveBreakerConfig(liveRun.config).teacherIntervalMs <= 0) return undefined;
        return { triggerTeacher: { reason: "kickoff" } };
      },
      { priority: 100 },
    );

    const cal = await registerDefaultJudge(
      pluginHost,
      opts.judgeOptions ?? { aaBlocks: DEFAULT_AA_BLOCKS },
    );
    if (!cal.ok) {
      throw new ThermiteError(
        "INTERNAL",
        `Default statistical judge failed calibration: ${cal.detail}`,
      );
    }

    // 12. Load bundled git-sync plugin (seeding default-enabled DB row, preserving persisted settings, and respecting enabled=FALSE across restarts)
    const [existingCountBeforeGitSync] = await sql<{ n: string | number }>`
      SELECT COUNT(*) AS n FROM thermite_plugins
    `;
    await sql`
      INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
      VALUES (${GIT_SYNC_MANIFEST.name}, ${GIT_SYNC_MANIFEST.version}, ${GIT_SYNC_MANIFEST.description}, 'bundled:git-sync', '{}'::jsonb, TRUE)
      ON CONFLICT (name) DO NOTHING
    `;
    const [gitSyncRow] = await sql<{ enabled: boolean; settings: unknown }>`
      SELECT enabled, settings FROM thermite_plugins WHERE name = 'git-sync'
    `.catch(() => []);
    if (gitSyncRow?.enabled !== false) {
      await loadBundledPlugin(gitSyncSpec, gitSyncRow ? parseRowSettings(gitSyncRow.settings) : {});
    }

    // 12b. Seed initial optional & bundled plugins once per database & load enabled plugins
    const [bootRow] = await sql<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'plugins_bootstrap'
    `;
    const bootVal =
      bootRow && typeof bootRow.value === "string"
        ? (JSON.parse(bootRow.value) as Record<string, unknown>)
        : ((bootRow?.value ?? null) as Record<string, unknown> | null);
    const recordedSlugs = Array.isArray(bootVal?.slugs)
      ? bootVal.slugs.filter((s): s is string => typeof s === "string")
      : null;
    const recordedBundledSlugs = Array.isArray(bootVal?.bundledSeededSlugs)
      ? bootVal.bundledSeededSlugs.filter((s): s is string => typeof s === "string")
      : [];
    const existingPluginCount = Number(existingCountBeforeGitSync?.n ?? 0);
    // Recover once if an earlier podman-compose boot marked seeded=true with 0 plugins seeded.
    const needsBootstrap =
      !bootVal?.seeded ||
      (recordedSlugs === null && existingPluginCount === 0 && enablePlugins.length > 0);
    const seededSlugs = new Set<string>(recordedSlugs ?? []);
    const bundledSeededSlugs = new Set<string>(recordedBundledSlugs);
    let bootstrapDirty = false;
    if (needsBootstrap) {
      for (const slug of enablePlugins) {
        if (seededSlugs.has(slug)) continue;
        const effective = await resolveEffectivePluginDir(slug, {
          pluginsDir,
          dataDir,
          bundledSlugs: bundledPluginSlugs,
        });
        if (!effective) {
          log(
            `Skipping bootstrap plugin "${slug}": plugin.json not found in pluginsDir or overlay`,
          );
          continue;
        }
        await sql`
          INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
          VALUES (${effective.manifest.name}, ${effective.manifest.version}, ${effective.manifest.description}, ${slug}, '{}'::jsonb, TRUE)
          ON CONFLICT (name) DO NOTHING
        `;
        seededSlugs.add(slug);
      }
      bootstrapDirty = true;
    }
    for (const [slug, spec] of BUNDLED_PLUGINS) {
      if (spec.core === true) {
        // Core bundled plugins self-heal on every boot: restore missing or disabled DB rows
        // while preserving any persisted plugin settings JSONB.
        await sql`
          INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
          VALUES (${spec.manifest.name}, ${spec.manifest.version}, ${spec.manifest.description}, ${`bundled:${slug}`}, '{}'::jsonb, TRUE)
          ON CONFLICT (name) DO UPDATE SET
            version = EXCLUDED.version,
            description = EXCLUDED.description,
            source = EXCLUDED.source,
            enabled = TRUE
        `;
        if (!bundledSeededSlugs.has(slug)) {
          bundledSeededSlugs.add(slug);
          seededSlugs.add(slug);
          bootstrapDirty = true;
        }
        continue;
      }
      if (bundledSeededSlugs.has(slug)) continue;
      await sql`
        INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
        VALUES (${spec.manifest.name}, ${spec.manifest.version}, ${spec.manifest.description}, ${`bundled:${slug}`}, '{}'::jsonb, ${spec.defaultEnabled})
        ON CONFLICT (name) DO NOTHING
      `;
      bundledSeededSlugs.add(slug);
      if (spec.defaultEnabled) seededSlugs.add(slug);
      bootstrapDirty = true;
    }
    if (bootstrapDirty) {
      await sql`
        INSERT INTO thermite_settings (section, value, updated_at)
        VALUES ('plugins_bootstrap', ${JSON.stringify({
          seeded: true,
          slugs: [...seededSlugs],
          bundledSeededSlugs: [...bundledSeededSlugs],
        })}::jsonb, NOW())
        ON CONFLICT (section) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `;
    }

    if (thermyDisabled) {
      // Reconcile any previously enabled DB row so plugins.list cleanly reports Thermy as disabled.
      await sql`
        UPDATE thermite_plugins
        SET enabled = FALSE
        WHERE name = ${THERMY_PLUGIN_MANIFEST.name} AND enabled = TRUE
      `;
    }

    const enabledPlugins = await sql<{
      name: string;
      version: string;
      source: string;
      settings: unknown;
    }>`
      SELECT name, version, source, settings FROM thermite_plugins WHERE enabled = TRUE ORDER BY name
    `;
    for (const row of enabledPlugins) {
      const rowName = String(row.name);
      if (pluginHost.getPlugin(rowName)) continue;
      const rawSettings = parseRowSettings(row.settings);
      const bundled = BUNDLED_PLUGINS.get(rowName);
      if (bundled) {
        try {
          await loadBundledPlugin(bundled, rawSettings);
        } catch (err) {
          log(`Failed to load bundled plugin "${rowName}": ${errMsg(err)}`);
        }
        continue;
      }
      const slug = PLUGIN_SLUG_STRICT_RE.test(rowName)
        ? rowName
        : derivePluginSlugFromSource(String(row.source ?? ""));
      if (!slug) {
        log(`Skipping enabled plugin "${rowName}": invalid slug.`);
        continue;
      }
      const effective = await resolveEffectivePluginDir(slug, {
        pluginsDir,
        dataDir,
        bundledSlugs: bundledPluginSlugs,
      });
      if (!effective) {
        log(
          `Skipping enabled plugin "${rowName}": plugin.json not found in pluginsDir or overlay.`,
        );
        continue;
      }
      try {
        const loaded = await loadPluginFromDisk({
          pluginsDir: effective.pluginsRoot,
          slug,
          sql,
          secrets,
          pluginHost,
          settings: rawSettings,
          onLog: log,
        });
        if (loaded.version !== String(row.version)) {
          await sql`
            UPDATE thermite_plugins
            SET version = ${loaded.version}, description = ${loaded.description}
            WHERE name = ${rowName}
          `;
        }
      } catch (err) {
        log(`Failed to load plugin "${rowName}": ${errMsg(err)}`);
      }
    }
    // Guarantee every core bundled plugin is loaded even if DB rows were altered concurrently.
    for (const [slug, spec] of BUNDLED_PLUGINS) {
      if (spec.core !== true || pluginHost.getPlugin(spec.manifest.name)) continue;
      try {
        await loadBundledPlugin(spec, {});
      } catch (err) {
        log(`Failed to load core bundled plugin "${slug}": ${errMsg(err)}`);
      }
    }

    // HIGH-08: Immediately revoke any still-within-TTL artifact prep tokens (e.g. thm_ml_v2) for jobs finished before restart.
    await revokeBootFinishedJobPrepTokens(server.record.getState(), pluginHost, clock.now());

    const existing = await sql<CampaignRow>`
      SELECT campaign_id, name, mode, yaml, repo_url, git_credential_id FROM thermite_campaigns
    `;
    for (const c of existing) {
      const p = parseCampaignYaml(String(c.yaml ?? ""));
      if (p.manifest?.score?.metric) {
        campaignScoreMetric.set(c.campaign_id, p.manifest.score.metric);
      }
      const remoteUrl = c.repo_url?.trim() || p.manifest?.repo?.trim() || null;
      const slug = sanitizeId(p.manifest?.name || c.name || c.campaign_id, c.campaign_id);
      const bareRepoPath = join(reposDir, `${slug}.git`);
      const gitCredentialId = c.git_credential_id ?? null;
      if (remoteUrl) {
        campaignRepos.set(c.campaign_id, {
          repoId: slug,
          bareRepoPath,
          remoteUrl,
          gitCredentialId,
        });
      } else if (slug && existsSync(join(bareRepoPath, "HEAD"))) {
        campaignRepos.set(c.campaign_id, {
          repoId: slug,
          bareRepoPath,
          remoteUrl: null,
          gitCredentialId,
        });
      }
    }

    bootReady = true;
    if (pendingReattachResults.length > 0 && resumeReattachedJobFn) {
      const queued = pendingReattachResults.splice(0, pendingReattachResults.length);
      for (const item of queued) {
        void resumeReattachedJobFn(item.job, item.msg).catch((err) => {
          if (!closed) {
            log(`queued re-attached job ${item.job.jobId} continuation failed: ${errMsg(err)}`);
          }
        });
      }
    }
    const expireUnconfirmedReattachingJobs = async () => {
      if (closed || !recordRef) return;
      for (const [jid, entry] of [...reattachingJobs.entries()]) {
        if (entry.confirmedActive) continue;
        if (entry.timer) clearTimeout(entry.timer);
        reattachingJobs.delete(jid);
        bootReattachJobsByMachine.get(entry.job.machineId)?.delete(jid);
        const curJob = recordRef.getState().jobs[jid];
        if (!curJob || curJob.status === "finished") continue;
        await recordRef
          .dispatch({
            type: "job.finished",
            jobId: jid,
            runId: curJob.runId,
            machineId: curJob.machineId,
            outcome: "cancelled",
            error: "orphaned_across_control_restart",
          })
          .catch(() => {});
      }
    };

    bootGraceUntil = clock.now() + Math.max(0, opts.bootGraceMs ?? DEFAULT_BOOT_GRACE_MS);
    rootScope.interval(
      "control-clock-tick",
      opts.clockTickMs ?? CONTROL_CLOCK_TICK_MS,
      async () => {
        if (closed || !recordRef) return;
        const now = clock.now();
        await recordRef.dispatch({
          type: "clock.tick",
          now,
          ...(now < bootGraceUntil ? { skipHeartbeatExpiry: true } : {}),
        });
        if (now >= bootGraceUntil) {
          if (reattachingJobs.size > 0) await expireUnconfirmedReattachingJobs();
          if (runsAwaitingBootReconnect.size > 0) {
            resumeWaitingBootReconnectRuns(recordRef.getState());
          }
        }
      },
      {
        onError: (err) => {
          if (!closed) log(`clock.tick error: ${errMsg(err)}`);
        },
      },
    );
    startTelemetryGcTask({
      scope: rootScope,
      sql,
      getSettings: getObservabilitySettings,
      getActiveRunningRunIds: () => {
        const cur = server?.record.getState();
        if (!cur) return [];
        return Object.values(cur.runs)
          .filter((r) => r.status === "running" || r.status === "bootstrapping")
          .map((r) => r.runId);
      },
      now: () => clock.now(),
      onError: (err) => {
        if (!closed) log(`telemetry-gc error: ${errMsg(err)}`);
      },
    });
    void rootScope.spawn(
      "llm-perf-backfill",
      async (sig) => {
        const res = await backfillLlmPerfColumns(sql, { signal: sig });
        if (!closed && res.updated > 0) {
          log(
            `llm-perf-backfill: updated ${res.updated} rows in ${res.batches} batch(es)${res.completed ? "" : " (interrupted)"}`,
          );
        }
      },
      {
        onError: (err) => {
          if (!closed) log(`llm-perf-backfill error: ${errMsg(err)}`);
        },
      },
    );

    if (opts.autoResumeRuns !== false) {
      const bootNowState = server.record.getState();
      for (const r of Object.values(bootNowState.runs)) {
        if (r.status === "running") {
          if (runNeedsBootReconnect(bootNowState, r)) {
            runsAwaitingBootReconnect.add(r.runId);
            const summary =
              "Waiting for runner reconnect after Control restart before resuming run.";
            log(`run ${r.runId}: ${summary}`);
            publishLive(r.runId, { type: "control.waiting_reconnect", summary });
          } else {
            startRunLoop(r.runId);
          }
        } else if (r.status === "bootstrapping") {
          startBootstrapLoop(r.runId);
        }
      }
      scheduleAutoRecoverNoMachineRuns(bootNowState);
      scheduleAutoRecoverInfraPausedRuns(bootNowState);
      if (runsAwaitingBootReconnect.size > 0) {
        void rootScope.spawn(
          "boot-reconnect-deadline",
          async (sig) => {
            while (
              !closed &&
              !sig.aborted &&
              runsAwaitingBootReconnect.size > 0 &&
              clock.now() < bootGraceUntil
            ) {
              const waitMs = Math.max(1, bootGraceUntil - clock.now());
              const completed = await clock.sleep(waitMs, sig);
              if (!completed) return;
            }
            if (closed || sig.aborted || !recordRef || runsAwaitingBootReconnect.size === 0) return;
            await recordRef.dispatch({ type: "clock.tick", now: clock.now() });
            resumeWaitingBootReconnectRuns(recordRef.getState());
          },
          {
            onError: (err) => {
              if (!closed) log(`boot-reconnect-deadline error: ${errMsg(err)}`);
            },
          },
        );
      }
    }

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (!closePromise) {
        closePromise = (async () => {
          closed = true;
          for (const wake of [...hbWaiters]) wake();
          hbWaiters.clear();
          for (const probe of selfTestJobs.values()) clearTimeout(probe.timer);
          selfTestJobs.clear();
          runsAwaitingReverify.clear();
          runsAwaitingBootReconnect.clear();
          runsAutoPausedOfflineMachine.clear();
          noMachineRecoverInFlight.clear();
          for (const ac of infraRecoverTimers.values()) ac.abort();
          infraRecoverTimers.clear();
          infraRecoverAttempts.clear();
          infraRecoverInFlight.clear();
          bootPreexistingMachineIds.clear();
          bootOrphanJobsByMachine.clear();
          bootReattachJobsByMachine.clear();
          for (const entry of reattachingJobs.values()) {
            if (entry.timer) clearTimeout(entry.timer);
          }
          reattachingJobs.clear();
          pendingReattachResults.length = 0;
          bootOrphanCancelIds.clear();
          cancelledJobMirror.clear();
          const slotDones: Promise<void>[] = [];
          for (const slot of runSlots.values()) {
            if (slot.state === "idle") continue;
            abortSlotTurns(slot, "shutdown");
            if (slot.state === "draining") slot.restartAfterDrain = false;
            else slot.restartQueued = false;
            void slot.runScope.close("shutdown");
            slotDones.push(slot.done);
          }
          for (const slot of bootstrapSlots.values()) {
            if (slot.state === "idle") continue;
            if (slot.state === "draining") slot.restartAfterDrain = false;
            else slot.restartQueued = false;
            void slot.scope.close("shutdown");
            slotDones.push(slot.done);
          }
          for (const [jid, p] of [...pendingJobs.entries()]) {
            p.cleanup();
            pendingJobs.delete(jid);
            p.reject(new ThermiteError("CONFLICT", `Control shutting down; job ${jid} aborted.`));
          }
          await Promise.allSettled(slotDones);
          runSlots.clear();
          activeRunRevisions.clear();
          bootstrapSlots.clear();
          runLiveBuffer.clearAll();
          steeringRegistry.clearAll();
          for (const c of [laneCompaction, resetShelvedWip, zeroWakeAcs, queueEmptyState])
            c.clear();
          laneResetAbort.clear();
          wipHandoffLanes.clear();
          await rootScope.close("shutdown");
          await effectRouter.drain();
          await Promise.allSettled([...pendingResumes]);
          pendingResumes.clear();
          for (const sid of [...harnessDeltaBuffers.keys()]) flushHarnessDelta(sid);
          if (reactorHostRef) {
            await reactorHostRef.drain({ graceMs: 5_000 }).catch(() => {});
          }
          await unloadAllPlugins();
          await server?.close();
          await logIngestWriter.close().catch(() => {});
          await llmExchangeStore.close().catch(() => {});
          await metricRollupWriter.close().catch(() => {});
          if (ownedBus) await ownedBus.close().catch(() => {});
          if (ownedSql) await ownedSql.end().catch(() => {});
        })();
      }
      return closePromise;
    };

    return {
      server,
      kb,
      url: server.url,
      port: server.port,
      dataDir,
      wallId: wall.id,
      wallProof,
      natsUsersConfigPath,
      pluginHost,
      getAgentExtensionApprovals,
      isOfflineMode,
      activeRunIds: () => [...runSlots.keys()],
      drainEffects: () => effectRouter.drain(),
      close,
    };
  } catch (err) {
    await rootScopeRef?.close("boot_error").catch(() => {});
    if (reactorHostRef) await reactorHostRef.drain({ graceMs: 3_000 }).catch(() => {});
    await unloadAllPlugins().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (logIngestRef) await logIngestRef.close().catch(() => {});
    if (llmStoreRef) await llmStoreRef.close().catch(() => {});
    if (ownedBus) await ownedBus.close().catch(() => {});
    if (ownedSql) await ownedSql.end().catch(() => {});
    throw err;
  }
}
