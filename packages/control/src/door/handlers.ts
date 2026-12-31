import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fromPublic } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import {
  type CampaignProgressOut,
  type CoreActionHandlers,
  createDoorExecutor,
  type DoorAuth,
  type DoorExecutor,
  type InputOf,
  isDirectOwnerSessionAuth,
  isOwnerSessionAuth,
  type JobStepResultOut,
  normalizeInboxItemRef,
  type OutputOf,
  type PluginUpdateSource,
  type RegistrySource,
  ResourcePoolEntrySchema,
  type RunArtifactSyncPreview,
  RunParallelismConfigSchema,
  resolveInstallUrls,
  type SystemPluginUpdateEntry,
  type TemplateSource,
  type TemplateSummary,
} from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import {
  applyCampaignManifestPatch,
  buildUnifiedDiff,
  type CampaignManifest,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  diffRuntimeMounts,
  explainTeacherBootstrap,
  findEditableDockerfileCopyOverlaps,
  findEditableJudgeScriptOverlaps,
  formatEditableDockerfileCopyWarnings,
  formatEditableJudgeScriptOverlapWarnings,
  getCampaignFieldTiers,
  isUnpinnedRuntimeImage,
  isValidGitBaseRef,
  manifestToRunConfig,
  needsTeacherBootstrap,
  normalizeManifestResearchQuestions,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
  selectNextGoalForLane,
  stableJson,
  validateEditablePaths,
  validateManifestRuntimeWarnings,
} from "@thermite/core/campaign";
import { isThermiteError, ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import { isRemoteGitUrl, validateSafeRepoUrl } from "@thermite/core/git";
import * as M from "@thermite/core/machine";
import { isLoopbackHost, isValidSafeHttpsUrl } from "@thermite/core/net";
import {
  AGENT_EXTENSION_APPROVALS_SETTING_KEY,
  type AgentExtensionApprovalRecord,
  AgentExtensionApprovalsListSchema,
  type PluginHost,
  type PluginManifest,
  type PluginSql,
  parseAgentExtensionApprovals,
  type ThemeMeta,
} from "@thermite/core/plugin";
import {
  type ActorRef,
  type CoreCapability,
  evaluatePolicy,
  type InternalPrincipalKind,
  type PolicyGrant,
  type PrincipalKind,
} from "@thermite/core/policy";
import {
  DEFAULT_PRICING_SETTINGS,
  estimateApiModelCostUsd,
  isSubscriptionPlanProvider,
  PRICING_SETTING_KEY,
  type PricingSettings,
  PricingSettingsPatchSchema,
  resolvePricingSettings,
} from "@thermite/core/providers";
import {
  classifyRunnerVersion,
  compareSemver,
  DEFAULT_SYSTEM_REGISTRIES,
  isSystemRegistryActive,
  isValidRegistryUrl,
  isVersionNewer,
  mergeSystemRegistriesSettings,
  type PluginRegistryEntryV1,
  type PluginTier,
  type ReleasesRegistryV1,
  resolveLatestControlVersion,
  resolveSystemRegistriesSettings,
  SYSTEM_REGISTRY_KEYS,
  type SystemRegistriesSettings,
  SystemRegistriesSettingsPatchSchema,
  TEMPLATE_ID_RE,
} from "@thermite/core/registries";
import {
  type ObservabilitySettings,
  ObservabilitySettingsPatchSchema,
  resolveObservabilitySettings,
} from "@thermite/core/telemetry";
import * as A from "../auth/index.ts";
import type { ControlBus, SyncUsersConfigOptions } from "../bus/index.ts";
import {
  computeHostProportionalLimits,
  MATMUL_CPU_SAMPLE_YAML,
  parseCampaignYaml,
} from "../campaigns/index.ts";
import * as Prog from "../campaigns/progress.ts";
import {
  assertSafeLocalGitPath,
  createGitPreflightCache,
  type GitCredentialStore,
  type GitPreflightCache,
} from "../git/index.ts";
import {
  createKnowledgeStore,
  getVirtualAttemptLogItem,
  isVirtualAttemptLogId,
  type KbCollection,
  type KbItemRecord,
  type KbVersionRecord,
  type KnowledgeStore,
  parseVirtualAttemptLogId,
} from "../kb/index.ts";
import { installPluginFromGit } from "../plugins/git-install.ts";
import { normalizeBranchRef } from "../plugins/git-sync/pull.ts";
import {
  createPluginSlugMutex,
  derivePluginSlugFromSource,
  getLoadedPluginCssEntry,
  getManifestSecretSettingKeys,
  getPluginUiAssetHash,
  isBundledPluginSlug,
  isMinThermiteCompatible,
  PLUGIN_SLUG_STRICT_RE,
  type PluginSlugMutex,
  partitionPluginSecretSettings,
  readLocalPluginManifest,
  removePluginOverlay,
  resolveEffectivePluginDir,
  resolvePluginOverlayRoot,
  resolvePluginsDir,
  sealAndStripPluginSecretSettings,
} from "../plugins/loader.ts";
import { applyLocalPluginUpdate, applyRemotePluginUpdate } from "../plugins/updater.ts";
import { createProviderModelCache, type ProviderModelCache } from "../providers/cache.ts";
import { getProviderCatalogEntry, loadProviderCatalog } from "../providers/catalog.ts";
import {
  createProviderAuthCoordinator,
  type ProviderAuthCoordinator,
  type ProviderAuthSummary,
} from "../providers/refresh.ts";
import type { ResolveProviderHost } from "../providers/ssrf.ts";
import type {
  ProviderRecord,
  ProviderStore,
  UpdateProviderConfigInput,
} from "../providers/store.ts";
import {
  type AttemptArtifactStore,
  type ControlRecord,
  deleteCampaignDraft,
  getCampaignDraft,
  getControlStateIndex,
  listCampaignDrafts,
  markCampaignDraftLaunched,
  resolveDraftOwnerPrincipalId,
  saveCampaignDraft,
} from "../record/index.ts";
import {
  createSystemRegistryClient,
  extractTemplateDeviceFromYaml,
  type SystemRegistryClient,
} from "../registries.ts";
import {
  computeRemainingResources,
  formatMachineResourcesSummary,
  formatRemainingResourcesSummary,
  formatRequestedResources,
  getMatchingGpuDevices,
  machineHasRemainingHeadroom,
  machineMatchesResources,
  validateRunComputeAllocation,
} from "../resources.ts";
import type { SecretsStore } from "../secrets.ts";
import {
  assertRequestedScopeAllowed,
  buildTelemetryScopeContext,
  type CostRollup,
  createTelemetryQueryStore,
  deleteExplorerView,
  getRunCostCache,
  invalidateRunCostCache,
  listExplorerViews,
  loadEffectiveAttemptCosts,
  loadEffectiveRunCosts,
  runAnalyticsQuery,
  saveExplorerView,
  type TelemetryQueryStore,
  type TelemetryScopeContext,
} from "../telemetry/index.ts";
import { computeMirrorCacheKey, createWorktreeManager, resolveBareRef } from "../walls/worktree.ts";
import * as LH from "./local-host.ts";
import { invalidateActiveThemeCache } from "./portal.ts";
import * as RD from "./run-data.ts";

type S = string;
type Row = Record<S, unknown>;
export type OnReverifyMachine = (machineId: S) => Promise<{ queued: true; machineId: S }>;
export type OnPruneMachineCache = (
  machineId: S,
  opts?: Readonly<{
    maxCacheGb?: number;
    all?: boolean;
    scope?: "images" | "artifacts" | "build_cache" | "all";
    runId?: S;
  }>,
) => Promise<{ queued: true; machineId: S; jobId?: S }>;
export type OnSetMachineArtifactStorage = (
  machineId: S,
  artifactStorage: M.ArtifactStorageTarget,
) => Promise<{
  machineId: S;
  artifactStorage: M.ArtifactStorageTarget;
  previousStorage?: M.ArtifactStorageTarget;
  updatedAt: S;
}>;
export type OnSetMachineArtifactPlugins = (
  machineId: S,
  artifactPlugins: readonly S[],
) => Promise<{
  machineId: S;
  artifactPlugins: S[];
  previousArtifactPlugins?: S[];
  availableArtifactProviders?: S[];
  updatedAt: S;
}>;
export type OnRunCampaignUpdated = (info: {
  runId: S;
  tier: M.CampaignEditTier;
  applyMode?: M.ModelApplyMode;
  calibrateAA: boolean;
  epochBumped: boolean;
  requiresRebaseline: boolean;
  judgeEpoch: number;
  artifactSyncRequired?: boolean;
  pendingArtifactSync?: M.PendingArtifactSyncState;
}) => void;
export type BootstrapLogResponse = Readonly<{ entries: readonly Row[] }>;
export type GetBootstrapLog = (runId: S) => BootstrapLogResponse | Promise<BootstrapLogResponse>;
export type GetActiveCampaignRevision = (runId: S) => number | undefined;
export type GetActiveWorkerLaneIds = (runId: S) => readonly S[] | undefined;
export type GetResearchSources = (runId: S, judgeEpoch?: number) => Prog.LiveResearchSources | null;
export type PluginInstallHookResult = Readonly<{
  name: S;
  version: S;
  description: S;
  persistedSettings?: Readonly<Record<S, unknown>>;
}>;
export type OnPluginInstall = (input: {
  source: S;
  settings?: Readonly<Record<S, S>>;
}) => Promise<PluginInstallHookResult | null | undefined>;
export type OnPluginUninstall = (pluginName: S) => Promise<void>;
export type OnPluginSetEnabled = (pluginName: S, enabled: boolean) => Promise<void>;
export type OnTerminalInput = (input: {
  runId: S;
  laneId?: S;
  data: S;
  actor: S;
  runStatus: M.RunStatus;
  knownLaneIds: readonly S[];
  nowMs: number;
}) => Promise<{ delivery: "live" | "queued" }> | { delivery: "live" | "queued" };
export type LaneResetLaneOutcome = OutputOf<"runs.reset_lane">["lanes"][number];
export type OnLaneReset = (
  input: Omit<InputOf<"runs.reset_lane">, "mode" | "idempotencyKey"> & {
    mode: M.LaneResetMode;
    actor: ActorRef;
    nowMs: number;
  },
) => Promise<OutputOf<"runs.reset_lane">>;
type D1 = { record: ControlRecord; sql: PluginSql; bus?: ControlBus; kb?: KnowledgeStore };
type D2 = { pluginHost?: PluginHost; natsUrl: S; installedPluginPrefixes?: readonly S[] };
type NUC = Omit<SyncUsersConfigOptions, "runners">;
type D3 = {
  wsFallbackUrl?: S;
  busCaPem?: S;
  dataDir?: S;
  reposDir?: S;
  controlRequestsDir?: S;
  natsUsersConfig?: NUC;
  machineTransports?: ReadonlyMap<S, S>;
  providerStore?: ProviderStore;
  providerModelCache?: ProviderModelCache;
  providerAuthCoordinator?: ProviderAuthCoordinator;
  gitCredentialStore?: GitCredentialStore;
  gitPreflightCache?: GitPreflightCache;
  allowLoopbackGit?: boolean;
  resolveGitHost?: ResolveProviderHost;
  registryClient?: SystemRegistryClient;
  registryFetch?: typeof fetch;
  resolveRegistryHost?: ResolveProviderHost;
  allowLoopbackRegistryForTests?: boolean;
  secrets?: SecretsStore;
  controlVersion?: S;
  pluginMutex?: PluginSlugMutex;
  corePluginSlugs?: readonly S[];
  telemetryStore?: TelemetryQueryStore;
  attemptArtifacts?: AttemptArtifactStore;
  getObservabilitySettings?: () => ObservabilitySettings;
  onObservabilitySettingsUpdated?: (settings: ObservabilitySettings) => void;
  getPricingSettings?: () => PricingSettings;
  onPricingSettingsUpdated?: (settings: PricingSettings) => void;
  getAgentExtensionApprovals?: () => Promise<readonly AgentExtensionApprovalRecord[]>;
  resolveProviderHost?: ResolveProviderHost;
  onRunConfigUpdated?: (runId: S, applyMode?: M.ModelApplyMode) => void;
  onRunCampaignUpdated?: OnRunCampaignUpdated;
  pluginsDir?: S | null;
  bundledPluginManifests?: readonly PluginManifest[];
  onPluginInstall?: OnPluginInstall;
  onPluginUninstall?: OnPluginUninstall;
  onPluginSetEnabled?: OnPluginSetEnabled;
  onReverifyMachine?: OnReverifyMachine;
  onPruneMachineCache?: OnPruneMachineCache;
  onSetMachineArtifactStorage?: OnSetMachineArtifactStorage;
  onSetMachineArtifactPlugins?: OnSetMachineArtifactPlugins;
  onTerminalInput?: OnTerminalInput;
  onLaneReset?: OnLaneReset;
  getBootstrapLog?: GetBootstrapLog;
  getActiveCampaignRevision?: GetActiveCampaignRevision;
  getActiveWorkerLaneIds?: GetActiveWorkerLaneIds;
  getResearchSources?: GetResearchSources;
  now?: () => number;
  installUrl?: S;
  appTarballUrl?: S;
};
export type DoorHandlerDeps = Readonly<D1 & D2 & D3>;
type PR = {
  name: S;
  version: S;
  description: S;
  enabled: boolean;
  uiEntry?: S;
  cssEntry?: S;
  theme?: ThemeMeta;
  seededByDefault?: boolean;
  core?: boolean;
  bundled?: boolean;
  tier?: PluginTier;
  bundledVersion?: S;
  overlayVersion?: S;
  latestVersion?: S;
  updateAvailable?: boolean;
  updateSource?: PluginUpdateSource;
  updateSummary?: S;
  changelogUrl?: S;
  registrySource?: RegistrySource;
  minThermite?: S;
  compatible?: boolean;
  restartRecommended?: boolean;
};
const toKbCol = ({
  collectionId,
  name,
  kind,
  campaignId,
  description,
  autoGrantNewCampaigns,
  itemCount,
  updatedAt,
}: KbCollection) => ({
  collectionId,
  name,
  kind,
  ...(campaignId !== undefined ? { campaignId } : {}),
  ...(description !== undefined ? { description } : {}),
  autoGrantNewCampaigns,
  itemCount,
  updatedAt,
});
const sliceKbContent = (content: S, offset?: number, maxChars?: number) => {
  const totalChars = content.length;
  const start = offset !== undefined ? Math.min(offset, totalChars) : 0;
  const end = maxChars !== undefined ? Math.min(start + maxChars, totalChars) : totalChars;
  const sliced = start === 0 && end === totalChars ? content : content.slice(start, end);
  const truncated = end < totalChars;
  return {
    content: sliced,
    totalChars,
    truncated,
    nextOffset: truncated ? end : null,
  };
};
const toKbItemDetail = (
  item: KbItemRecord,
  versions?: readonly KbVersionRecord[],
  contentOverride?: S,
) => ({
  itemId: str(item.itemId),
  collectionId: item.collectionId,
  runId: item.runId,
  slot: item.slot,
  kind: item.kind,
  path: item.path,
  ref: item.ref,
  ...(item.mime !== undefined ? { mime: item.mime } : {}),
  ...(item.filename !== undefined ? { filename: item.filename } : {}),
  ...(item.rawSha256 !== undefined ? { rawSha256: item.rawSha256 } : {}),
  virtual: false,
  version: item.version,
  title: item.title,
  content: contentOverride ?? item.content,
  outcome: item.outcome,
  authority: item.authority,
  meta: { ...item.meta },
  updatedAt: item.updatedAt,
  ...(versions
    ? {
        versions: versions.map((v) => ({
          version: v.version,
          title: v.title,
          body: v.body,
          path: v.path,
          by: v.by,
          at: v.at,
          meta: { ...v.meta },
        })),
      }
    : {}),
});
const toIdeaPayloadOut = (p: M.IdeaPayload) => {
  if (p.mode === "goal") {
    return {
      mode: "goal" as const,
      ...(p.targetGoalIds ? { targetGoalIds: [...p.targetGoalIds] } : {}),
      ...(p.baseAttemptId !== undefined ? { baseAttemptId: p.baseAttemptId } : {}),
      ...(p.forceBase === true ? { forceBase: true } : {}),
      ...(p.filesHint ? { filesHint: [...p.filesHint] } : {}),
      ...(p.strategyTag !== undefined ? { strategyTag: p.strategyTag } : {}),
    };
  }
  if (p.mode === "hill_climb") {
    return {
      mode: "hill_climb" as const,
      ...(p.hypothesis !== undefined ? { hypothesis: p.hypothesis } : {}),
      ...(p.expectedDirection !== undefined ? { expectedDirection: p.expectedDirection } : {}),
      ...(p.baseAttemptId !== undefined ? { baseAttemptId: p.baseAttemptId } : {}),
      ...(p.filesHint ? { filesHint: [...p.filesHint] } : {}),
    };
  }
  return {
    mode: "research" as const,
    ...(p.questionId !== undefined ? { questionId: p.questionId } : {}),
    ...(p.hypothesisId !== undefined ? { hypothesisId: p.hypothesisId } : {}),
    ...(p.researchPath !== undefined ? { researchPath: p.researchPath } : {}),
    ...(p.seedUrls ? { seedUrls: [...p.seedUrls] } : {}),
    ...(p.stance !== undefined ? { stance: p.stance } : {}),
  };
};
const toIdeaOut = (idea: M.IdeaState) => ({
  ideaId: idea.ideaId,
  runId: idea.runId,
  title: idea.title,
  ...(idea.body !== undefined ? { body: idea.body } : {}),
  priority: idea.priority,
  ...(idea.score !== undefined ? { score: idea.score } : {}),
  status: idea.status,
  ...(idea.laneId !== undefined ? { laneId: idea.laneId } : {}),
  payload: toIdeaPayloadOut(idea.payload),
  provenance: {
    producerKind: idea.provenance.producerKind,
    producerId: idea.provenance.producerId,
    ...(idea.provenance.actor ? { actor: { ...idea.provenance.actor } } : {}),
    ...(idea.provenance.sourceAttemptId !== undefined
      ? { sourceAttemptId: idea.provenance.sourceAttemptId }
      : {}),
    ...(idea.provenance.parentIdeaId !== undefined
      ? { parentIdeaId: idea.provenance.parentIdeaId }
      : {}),
    ...(idea.provenance.novel !== undefined ? { novel: idea.provenance.novel } : {}),
  },
  dedupeKey: idea.dedupeKey,
  endorsements: idea.endorsements,
  endorsedBy: [...idea.endorsedBy],
  enqueuedAt: idea.enqueuedAt,
  updatedAt: idea.updatedAt,
  ...(idea.claimedByLaneId !== undefined ? { claimedByLaneId: idea.claimedByLaneId } : {}),
  ...(idea.claimToken !== undefined ? { claimToken: idea.claimToken } : {}),
  ...(idea.claimedAt !== undefined ? { claimedAt: idea.claimedAt } : {}),
  ...(idea.leaseUntil !== undefined ? { leaseUntil: idea.leaseUntil } : {}),
  releaseRetries: idea.releaseRetries,
  ...(idea.lastReleaseReason !== undefined ? { lastReleaseReason: idea.lastReleaseReason } : {}),
  ...(idea.completedAttemptId !== undefined ? { completedAttemptId: idea.completedAttemptId } : {}),
  ...(idea.completedAt !== undefined ? { completedAt: idea.completedAt } : {}),
  ...(idea.completedOutcome !== undefined ? { completedOutcome: idea.completedOutcome } : {}),
  ...(idea.dismissedReason !== undefined ? { dismissedReason: idea.dismissedReason } : {}),
  ...(idea.supersededByIdeaId !== undefined ? { supersededByIdeaId: idea.supersededByIdeaId } : {}),
  ...(idea.dismissedAt !== undefined ? { dismissedAt: idea.dismissedAt } : {}),
});
const str = String;
const rnd = (p: S) => `${p}_${randomBytes(8).toString("hex")}`;
const iso = (ms: number) => new Date(ms).toISOString();
const cp = <T>(a?: readonly T[]) => (a ? [...a] : undefined);
const filt = <V>(m: Readonly<Record<S, V>>, fn: (v: V) => boolean) => Object.values(m).filter(fn);
const jp = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const toG = (g: PolicyGrant) => {
  const s = g.scope;
  const scope = s
    ? {
        ...(s.campaignIds ? { campaignIds: cp(s.campaignIds) } : {}),
        ...(s.runIds ? { runIds: cp(s.runIds) } : {}),
        ...(s.collectionIds ? { collectionIds: cp(s.collectionIds) } : {}),
      }
    : undefined;
  return { ...g, capabilities: [...g.capabilities], scope };
};
const fail = (c: ThermiteErrorCode, m: S): never => {
  throw new ThermiteError(c, m);
};
const must = <T>(v: T | undefined, m: S): T => v ?? fail("NOT_FOUND", m);
const check = (ok: unknown, c: ThermiteErrorCode, m: S) => {
  if (!ok) fail(c, m);
};
const devMatches = (m: M.MachineState, dev: S) => M.machineMatchesDevicePool(m, dev);
const finNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
function inferMetricUnit(metricName?: S): S | undefined {
  const clean = metricName?.trim();
  if (!clean) return undefined;
  if (clean.endsWith("_ms") || clean === "ms") return "ms";
  if (clean.endsWith("_us") || clean === "us") return "us";
  if (clean.endsWith("_ns") || clean === "ns") return "ns";
  if (clean.endsWith("_s") || clean === "s") return "s";
  if (clean.endsWith("_pct") || clean === "pct") return "%";
  return clean;
}
const EFFORTS = new Set<S>(["default", "off", "low", "medium", "high", "xhigh", "max"]);
const SECRET_PATCH_KEYS = new Set(
  "apiKey accessToken refreshToken serviceAccount privateKey private_key pat gitToken git_token sshKey sshPrivateKey passphrase".split(
    " ",
  ),
);
const GIT_SETTINGS_SECRET_KEY_RE =
  /^(?:token|secret|password|passwd|github_?token|gitlab_?token|gitea_?token)$/i;
const SECRET_ENV_KEY_RE =
  /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH|CREDENTIAL)S?(?:$|_)/i;
const EMBEDDED_URL_CREDS_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const MAX_CAMPAIGN_YAML_BYTES = 65_536;
const BLOCKER_NEED_TAG_RE =
  /(?:^|[_:-])(trial_err|yaml|campaign|epoch_baseline|build_loop)(?:$|[_:-])/i;
const BLOCKER_NEED_SUMMARY_RE =
  /disallowed editable path|invalid thermite\.yaml|campaign .* not found|epoch baseline|build_loop/i;
const sha256Hex = (text: S): S => createHash("sha256").update(text, "utf8").digest("hex");
const computeJudgeDigest = (manifest: CampaignManifest, rawExtra?: Record<S, unknown>): S =>
  `sha256:${sha256Hex(canonicalizeJudgeContract(manifest, rawExtra))}`;
const sanitizeRepoId = (raw: S, fallback: S): S => {
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean && clean !== "." && !clean.includes("..") ? clean.slice(0, 64) : fallback;
};
function assertNoSecretsOrUrlCreds(val: unknown, pathLabel = "", inEnv = false, depth = 0): void {
  if (depth > 10 || val === null || val === undefined) return;
  if (typeof val === "string") {
    if (EMBEDDED_URL_CREDS_RE.test(val)) {
      fail(
        "VALIDATION_ERROR",
        `Embedded URL credentials are not allowed${pathLabel ? ` in "${pathLabel}"` : ""}.`,
      );
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      assertNoSecretsOrUrlCreds(val[i], `${pathLabel}[${i}]`, inEnv, depth + 1);
    }
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<S, unknown>)) {
      const nextPath = pathLabel ? `${pathLabel}.${k}` : k;
      if (SECRET_PATCH_KEYS.has(k)) {
        fail("VALIDATION_ERROR", `Secret key "${nextPath}" is not allowed in campaign config.`);
      }
      if (inEnv && SECRET_ENV_KEY_RE.test(k)) {
        fail("VALIDATION_ERROR", `Secret-shaped env key "${nextPath}" is not allowed.`);
      }
      assertNoSecretsOrUrlCreds(v, nextPath, inEnv || k === "env", depth + 1);
    }
  }
}
function assertNoGitSettingsSecrets(val: unknown, pathLabel = "git", depth = 0): void {
  if (depth > 10 || val === null || val === undefined) return;
  if (typeof val === "string") {
    if (EMBEDDED_URL_CREDS_RE.test(val)) {
      fail(
        "VALIDATION_ERROR",
        `Embedded URL credentials are not allowed in "${pathLabel}". Store credentials in Setup › Git & Sync instead.`,
      );
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      assertNoGitSettingsSecrets(val[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<S, unknown>)) {
      const nextPath = pathLabel ? `${pathLabel}.${k}` : k;
      if (SECRET_PATCH_KEYS.has(k) || GIT_SETTINGS_SECRET_KEY_RE.test(k)) {
        fail(
          "VALIDATION_ERROR",
          `Secret key "${nextPath}" is not allowed in settings. Use Setup › Git & Sync credentials instead.`,
        );
      }
      assertNoGitSettingsSecrets(v, nextPath, depth + 1);
    }
  }
}
function isEligibleConfigBlockerNeed(n: M.NeedState): boolean {
  if (n.status !== "open") return false;
  if (n.kind === "audit_hold" || n.kind === "audit_timeout" || n.kind === "approval") return false;
  if (n.kind === "build_loop") return true;
  if (n.kind !== "custom" || n.scope.attemptId !== undefined) return false;
  return BLOCKER_NEED_TAG_RE.test(n.needId) || BLOCKER_NEED_SUMMARY_RE.test(n.summary);
}
const asEffort = (v: unknown): M.ReasoningEffort | undefined =>
  typeof v === "string" && EFFORTS.has(v) ? (v as M.ReasoningEffort) : undefined;
const trimOpt = (v: unknown): S | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const posInt = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;

function defaultModelOf(p: ProviderRecord): S | undefined {
  const mids = Array.isArray(p.config.modelIds) ? p.config.modelIds.map(trimOpt) : [];
  return (
    trimOpt(p.config.defaultModel) ??
    mids.find(Boolean) ??
    getProviderCatalogEntry(p.kind)?.defaultModels?.[0]
  );
}
function pickProvider(
  enabled: readonly ProviderRecord[],
  wsDef: ProviderRecord | undefined,
  spec?: M.ModelSpec,
) {
  if (spec?.providerId) return enabled.find((p) => p.id === spec.providerId);
  if (spec?.providerKind)
    return wsDef?.kind === spec.providerKind
      ? wsDef
      : enabled.find((p) => p.kind === spec.providerKind);
  return wsDef;
}
function toProviderSummary(p: ProviderRecord, defaultId: S | null, auth?: ProviderAuthSummary) {
  const [defaultModel, defaultEffort, contextWindow] = [
    trimOpt(p.config.defaultModel),
    asEffort(p.config.defaultEffort),
    posInt(p.config.contextWindow),
  ];
  const temperature =
    typeof p.config.temperature === "number" &&
    Number.isFinite(p.config.temperature) &&
    p.config.temperature >= 0 &&
    p.config.temperature <= 2
      ? p.config.temperature
      : undefined;
  const topP =
    typeof p.config.topP === "number" &&
    Number.isFinite(p.config.topP) &&
    p.config.topP > 0 &&
    p.config.topP <= 1
      ? p.config.topP
      : undefined;
  const modelIds = Array.isArray(p.config.modelIds)
    ? p.config.modelIds.map(trimOpt).filter((x): x is S => Boolean(x))
    : undefined;
  return {
    id: p.id,
    kind: p.kind,
    name: p.name,
    authKind: p.authKind,
    apiShape: p.apiShape,
    baseUrl: p.baseUrl,
    enabled: p.enabled,
    hasSecret: p.hasSecret,
    isDefault: p.enabled && defaultId === p.id,
    ...(defaultModel && { defaultModel }),
    ...(defaultEffort && { defaultEffort }),
    ...(modelIds?.length ? { modelIds } : {}),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(temperature !== undefined && { temperature }),
    ...(topP !== undefined && { topP }),
    ...(auth
      ? {
          authStatus: auth.authStatus,
          ...(auth.tokenExpiresAt ? { tokenExpiresAt: auth.tokenExpiresAt } : {}),
          canRefresh: auth.canRefresh,
          ...(auth.authError ? { authError: auth.authError } : {}),
          ...(auth.authCheckedAt ? { authCheckedAt: auth.authCheckedAt } : {}),
        }
      : {}),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}
function validateSpecRef<T extends M.ModelSpec | M.ModelSpecPatch>(
  spec: T,
  byId: ReadonlyMap<S, ProviderRecord>,
): T {
  const pid = trimOpt(spec.providerId);
  if (!pid) return spec;
  const p = must(byId.get(pid), `Provider "${pid}" not found.`);
  check(p.enabled, "VALIDATION_ERROR", `Provider "${pid}" is disabled.`);
  return spec.providerKind === undefined ? ({ ...spec, providerKind: p.kind } as T) : spec;
}
function validateAdvisorsPatch(
  adv: M.AdvisorModelsConfigPatch | null | undefined,
  byId: ReadonlyMap<S, ProviderRecord>,
): M.AdvisorModelsConfigPatch | null | undefined {
  if (adv === undefined || adv === null) return adv;
  return {
    ...(adv.teachers !== undefined && {
      teachers: adv.teachers
        ? adv.teachers.map((spec) => validateSpecRef(spec, byId))
        : adv.teachers,
    }),
    ...(adv.combiner !== undefined && {
      combiner: adv.combiner ? validateSpecRef(adv.combiner, byId) : adv.combiner,
    }),
    ...(adv.combinerEnabled !== undefined && { combinerEnabled: adv.combinerEnabled }),
    ...(adv.auditor !== undefined && {
      auditor: adv.auditor ? validateSpecRef(adv.auditor, byId) : adv.auditor,
    }),
    ...(adv.reviewer !== undefined && {
      reviewer: adv.reviewer ? validateSpecRef(adv.reviewer, byId) : adv.reviewer,
    }),
  };
}
function validateModelsPatch(
  rawM: M.RunModelConfigPatch,
  byId: ReadonlyMap<S, ProviderRecord>,
): M.RunModelConfigPatch {
  const m = M.stripLegacyRunModelConfigPatch(rawM) ?? {};
  const mapObj = <V extends M.ModelSpec | M.ModelSpecPatch | null | undefined>(
    r: Readonly<Record<S, V>> | null | undefined,
  ) =>
    r && typeof r === "object"
      ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ? validateSpecRef(v, byId) : v]))
      : r;
  return {
    ...(m.default !== undefined && {
      default: m.default ? validateSpecRef(m.default, byId) : m.default,
    }),
    ...(m.fallback !== undefined && {
      fallback: m.fallback ? validateSpecRef(m.fallback, byId) : m.fallback,
    }),
    ...(m.roles !== undefined && { roles: mapObj(m.roles) as M.RunModelConfigPatch["roles"] }),
    ...(m.lanes !== undefined && { lanes: mapObj(m.lanes) as M.RunModelConfigPatch["lanes"] }),
    ...(m.advisors !== undefined && { advisors: validateAdvisorsPatch(m.advisors, byId) }),
  };
}
function resolveActiveModel(
  r: M.RunState,
  runAttempts: readonly M.AttemptState[],
  byId: ReadonlyMap<S, ProviderRecord>,
): M.AttemptModelProvenance | undefined {
  const last = [...runAttempts].reverse().find((a) => a.model !== undefined);
  if (last?.model) return last.model;
  const spec = M.resolveRunModelSpec(r.config, "worker");
  const prov = spec.providerId
    ? byId.get(spec.providerId)
    : spec.providerKind
      ? [...byId.values()].find((p) => p.enabled && p.kind === spec.providerKind)
      : undefined;
  const modelId = spec.modelId ?? (prov ? defaultModelOf(prov) : undefined);
  if (!modelId) return undefined;
  const [providerId, providerKind] = [spec.providerId ?? prov?.id, spec.providerKind ?? prov?.kind];
  const effort = spec.effort ?? (prov ? asEffort(prov.config.defaultEffort) : undefined);
  return {
    ...(providerId && { providerId }),
    ...(providerKind && { providerKind }),
    ...(prov?.name && { providerName: prov.name }),
    modelId,
    ...(effort && { effort }),
    ...(r.config.harness && { harness: r.config.harness }),
  };
}

type CampaignMeta = Readonly<{
  campaignId: S;
  name: S;
  mode: S;
  repoUrl: S | null;
  manifest?: CampaignManifest;
}>;

function extractAttemptMetrics(a: M.AttemptState, direction?: "min" | "max", mode?: S) {
  const extra = a.verdict?.metrics?.extra;
  const candidatePrimary = finNum(a.verdict?.metrics?.primary) ?? finNum(extra?.candidatePrimary);
  const metricDelta = finNum(a.metricDelta) ?? finNum(a.verdict?.metricDelta);
  let baselinePrimary = finNum(extra?.baselinePrimary) ?? finNum(extra?.baseline);
  if (
    baselinePrimary === undefined &&
    candidatePrimary !== undefined &&
    candidatePrimary > 0 &&
    (mode === "hill_climb" || finNum(extra?.meanLogRatio) !== undefined)
  ) {
    const mlr = finNum(extra?.meanLogRatio);
    const factor =
      mlr !== undefined
        ? Math.exp(mlr)
        : metricDelta !== undefined && 1 + metricDelta / 100 > 0
          ? 1 + metricDelta / 100
          : undefined;
    if (factor !== undefined && Number.isFinite(factor) && factor > 0) {
      const est = direction === "max" ? candidatePrimary / factor : candidatePrimary * factor;
      if (Number.isFinite(est)) baselinePrimary = Number(est.toFixed(6));
    }
  }
  const sparkPoint = candidatePrimary ?? finNum(a.verdict?.score);
  return { candidatePrimary, baselinePrimary, metricDelta, sparkPoint };
}

function formatAssignedDeviceLabel(
  m: M.MachineState,
  targetDevice: S,
  resources?: Pick<M.MachineResourceAllocation, "gpuCount" | "deviceIds">,
): S {
  if (resources?.deviceIds?.length) {
    const firstDev = m.devices.find((d) => d.id === resources.deviceIds?.[0]);
    if (firstDev) {
      return resources.deviceIds.length > 1
        ? `${resources.deviceIds.length}x ${firstDev.name}`
        : firstDev.name;
    }
  }
  if (resources?.gpuCount && resources.gpuCount > 0) {
    const gpus = getMatchingGpuDevices(m, targetDevice);
    if (gpus.length > 0) {
      const first = gpus[0]?.name ?? targetDevice;
      return resources.gpuCount > 1 ? `${resources.gpuCount}x ${first}` : first;
    }
  }
  const matched = m.devices.filter((d) => M.deviceMatchesPool(d, targetDevice));
  if (matched.length > 0) {
    const first = matched[0]?.name ?? targetDevice;
    return matched.length > 1 && targetDevice !== "cpu" ? `${matched.length}x ${first}` : first;
  }
  if (m.devices.length > 0) return m.devices[0]?.name ?? targetDevice;
  return targetDevice.toUpperCase();
}
function assertNKey(pk: S): void {
  check(pk.startsWith("U"), "VALIDATION_ERROR", "Runner NKey must start with 'U'.");
  try {
    fromPublic(pk).getPublicKey();
  } catch {
    fail("VALIDATION_ERROR", "Invalid Ed25519 NKey public key.");
  }
}
function sanitizeMachineSlice(
  raw: unknown,
  prefix: S,
  requireMachineId: boolean,
): {
  machineId?: S;
  cpuCores?: number;
  memoryMb?: number;
  gpuCount?: number;
  gpuMemoryMb?: number;
  deviceIds?: S[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", `${prefix} must be an object.`);
  }
  const src = raw as Record<S, unknown>;
  const out: {
    machineId?: S;
    cpuCores?: number;
    memoryMb?: number;
    gpuCount?: number;
    gpuMemoryMb?: number;
    deviceIds?: S[];
  } = {};
  if (src.cpuCores !== undefined) {
    if (
      typeof src.cpuCores !== "number" ||
      !Number.isFinite(src.cpuCores) ||
      src.cpuCores <= 0 ||
      src.cpuCores > 1024
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `${prefix}.cpuCores must be a positive number (<= 1024).`,
      );
    }
    out.cpuCores = src.cpuCores;
  }
  if (src.memoryMb !== undefined) {
    if (typeof src.memoryMb !== "number" || !Number.isInteger(src.memoryMb) || src.memoryMb <= 0) {
      throw new ThermiteError("VALIDATION_ERROR", `${prefix}.memoryMb must be a positive integer.`);
    }
    out.memoryMb = src.memoryMb;
  }
  if (src.gpuCount !== undefined) {
    if (
      typeof src.gpuCount !== "number" ||
      !Number.isInteger(src.gpuCount) ||
      src.gpuCount < 0 ||
      src.gpuCount > 64
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `${prefix}.gpuCount must be a non-negative integer (<= 64).`,
      );
    }
    out.gpuCount = src.gpuCount;
  }
  if (src.gpuMemoryMb !== undefined) {
    if (
      typeof src.gpuMemoryMb !== "number" ||
      !Number.isInteger(src.gpuMemoryMb) ||
      src.gpuMemoryMb <= 0
    ) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `${prefix}.gpuMemoryMb must be a positive integer.`,
      );
    }
    out.gpuMemoryMb = src.gpuMemoryMb;
  }
  if (src.machineId !== undefined) {
    if (typeof src.machineId !== "string") {
      throw new ThermiteError("VALIDATION_ERROR", `${prefix}.machineId must be a string.`);
    }
    const trimmed = src.machineId.trim();
    if (trimmed) out.machineId = trimmed;
  }
  if (requireMachineId && !out.machineId) {
    throw new ThermiteError("VALIDATION_ERROR", `${prefix}.machineId is required.`);
  }
  if (src.deviceIds !== undefined) {
    if (!Array.isArray(src.deviceIds) || src.deviceIds.length > 64) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `${prefix}.deviceIds must be an array of up to 64 device IDs.`,
      );
    }
    const cleaned: S[] = [];
    for (const did of src.deviceIds) {
      if (typeof did !== "string" || !did.trim()) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `${prefix}.deviceIds entries must be non-empty strings.`,
        );
      }
      const t = did.trim();
      if (!cleaned.includes(t)) cleaned.push(t);
    }
    if (cleaned.length > 0) out.deviceIds = cleaned;
  }
  return out;
}
const BRIEFING_KB_ITEM_MAX_CHARS = 8_000;
const BRIEFING_INLINE_MAX_CHARS = 16_000;

function sliceBriefingContent(
  raw: S,
  maxChars: number,
  opts?: Readonly<{ itemId?: number; title?: S }>,
): { content: S; warning?: S } {
  if (raw.length <= maxChars) return { content: raw };
  const total = raw.length;
  const label = opts?.title?.trim() || "Run briefing";
  if (opts?.itemId !== undefined) {
    const footer = `\n\n[TRUNCATED at ${maxChars} / ${total} chars — call kb_read({ itemId: ${opts.itemId}, offset: ${maxChars} }) (or kb.item_get via MCP/CLI) for remainder]`;
    return {
      content: `${raw.slice(0, maxChars)}${footer}`,
      warning: `Briefing KB item #${opts.itemId} ("${label}") was truncated from ${total} to ${maxChars} chars; agents can read the remainder with kb_read({ itemId: ${opts.itemId}, offset: ${maxChars} }).`,
    };
  }
  const footer = `\n\n[TRUNCATED at ${maxChars} / ${total} chars]`;
  return {
    content: `${raw.slice(0, maxChars)}${footer}`,
    warning: `Inline briefing "${label}" was truncated from ${total} to ${maxChars} chars.`,
  };
}

function sanitizeResources(raw: unknown): M.ResourceAllocation | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "resources must be an object.");
  }
  const src = raw as Record<S, unknown>;
  const { deviceIds: _ignoreTopDevices, ...flat } = sanitizeMachineSlice(src, "resources", false);
  const out: {
    cpuCores?: number;
    memoryMb?: number;
    gpuCount?: number;
    gpuMemoryMb?: number;
    machineId?: S;
    machines?: M.MachineResourceAllocation[];
    pools?: M.ResourcePoolEntry[];
  } = { ...flat };
  if (src.machines !== undefined) {
    if (!Array.isArray(src.machines) || src.machines.length === 0 || src.machines.length > 64) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "resources.machines must be a non-empty array (<= 64 machines).",
      );
    }
    const seen = new Set<S>();
    const machines: M.MachineResourceAllocation[] = [];
    for (let idx = 0; idx < src.machines.length; idx += 1) {
      const m = sanitizeMachineSlice(src.machines[idx], `resources.machines[${idx}]`, true);
      const mid = m.machineId ?? "";
      if (seen.has(mid)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Duplicate machineId "${mid}" in resources.machines.`,
        );
      }
      seen.add(mid);
      machines.push({
        machineId: mid,
        ...(m.cpuCores !== undefined ? { cpuCores: m.cpuCores } : {}),
        ...(m.memoryMb !== undefined ? { memoryMb: m.memoryMb } : {}),
        ...(m.gpuCount !== undefined ? { gpuCount: m.gpuCount } : {}),
        ...(m.gpuMemoryMb !== undefined ? { gpuMemoryMb: m.gpuMemoryMb } : {}),
        ...(m.deviceIds?.length ? { deviceIds: m.deviceIds } : {}),
      });
    }
    out.machines = machines;
  }
  if (src.pools !== undefined) {
    if (!Array.isArray(src.pools) || src.pools.length === 0 || src.pools.length > 64) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "resources.pools must be a non-empty array (<= 64 pools).",
      );
    }
    const seenPools = new Set<S>();
    const pools: M.ResourcePoolEntry[] = [];
    for (let idx = 0; idx < src.pools.length; idx += 1) {
      const parsedPool = ResourcePoolEntrySchema.safeParse(src.pools[idx]);
      if (!parsedPool.success) {
        const msg = parsedPool.error.issues[0]?.message ?? "invalid pool entry";
        throw new ThermiteError("VALIDATION_ERROR", `resources.pools[${idx}]: ${msg}`);
      }
      const entry = parsedPool.data;
      if (seenPools.has(entry.poolId)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Duplicate poolId "${entry.poolId}" in resources.pools.`,
        );
      }
      seenPools.add(entry.poolId);
      pools.push(entry);
    }
    out.pools = pools;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
function sanitizeParallelism(raw: unknown): M.RunParallelismConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = RunParallelismConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? "invalid parallelism config";
    throw new ThermiteError("VALIDATION_ERROR", `parallelism: ${msg}`);
  }
  return Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
}
const PARSE_YAML_LRU_MAX = 256;
const PARSE_YAML_MAX_CACHE_CHARS = 512_000;
const parseYamlLru = new Map<S, ReturnType<typeof parseCampaignYaml>>();

function parseCampaignYamlCached(
  yaml: S,
  opts?: Parameters<typeof parseCampaignYaml>[1],
): ReturnType<typeof parseCampaignYaml> {
  if (yaml.length > PARSE_YAML_MAX_CACHE_CHARS) {
    return parseCampaignYaml(yaml, opts);
  }
  const key = `${opts?.strict ? "1:" : "0:"}${yaml}`;
  const hit = parseYamlLru.get(key);
  if (hit) {
    parseYamlLru.delete(key);
    parseYamlLru.set(key, hit);
    return hit;
  }
  const parsed = parseCampaignYaml(yaml, opts);
  parseYamlLru.set(key, parsed);
  while (parseYamlLru.size > PARSE_YAML_LRU_MAX) {
    const oldest = parseYamlLru.keys().next().value;
    if (oldest === undefined) break;
    parseYamlLru.delete(oldest);
  }
  return parsed;
}

const EMPTY_ATTEMPTS: readonly M.AttemptState[] = [];
const EMPTY_JOBS_LIST: readonly M.JobState[] = [];
const EMPTY_NEEDS_LIST: readonly M.NeedState[] = [];
const EMPTY_JOBS_RECORD: Readonly<Record<S, M.JobState>> = Object.freeze({});

const RESET_BLOCKED = new Set(["completed", "closed", "bootstrapping", "awaiting_confirmation"]);

export function validateLaneResetRequest(
  state: M.ControlState,
  input: Readonly<{ runId: S; laneId: S; mode: M.LaneResetMode; note?: S }>,
) {
  const { runId, laneId, mode, note } = input;
  const run = must(state.runs[runId], `Run "${runId}" not found.`);
  check(!RESET_BLOCKED.has(run.status), "CONFLICT", `Run "${runId}" is ${run.status}.`);
  check(run.mode !== "research", "CONFLICT", "Lane reset unsupported for research runs.");
  check(mode !== "pause" || note === undefined, "VALIDATION_ERROR", 'No "note" on pause.');
  const wl = run.campaignYaml
    ? parseCampaignYamlCached(run.campaignYaml).manifest?.parallelism?.workerLanes
    : undefined;
  const configured = M.resolveConfiguredWorkerLaneIds(run, wl);
  const isAll = laneId === "all";
  check(isAll || configured.includes(laneId), "VALIDATION_ERROR", `Unknown lane "${laneId}".`);
  const targetLaneIds = isAll ? [...configured] : [laneId];
  const actionableLaneIds: S[] = [];
  const skippedReasons = new Map<S, S>();
  for (const lid of targetLaneIds) {
    const lane = run.lanes[lid];
    const paused = lane?.status === "paused";
    const need = M.hasOpenBlockingNeedOnLane(state, runId, lid);
    const pr = lane?.pauseReason;
    const held = paused && (mode === "resume" ? pr !== "manual" : pr != null && pr !== "manual");
    if ((mode === "pause" || mode === "resume") && (need || held)) {
      const why = need ? `${need.kind} (${need.needId})` : `pauseReason=${pr ?? "unknown"}`;
      check(isAll, "CONFLICT", `Lane "${lid}" held (${why}); use needs.resolve/promotions.`);
      skippedReasons.set(lid, "need_paused");
    } else if (mode === "resume" && !paused) skippedReasons.set(lid, "already_active");
    else actionableLaneIds.push(lid);
  }
  return { actionableLaneIds, skippedReasons, targetLaneIds };
}

type LaneResetExecOpts = Readonly<{
  runId: S;
  mode: M.LaneResetMode;
  actor: ActorRef;
  reason?: S;
  getGen?: (lid: S) => number;
  aborted?: ReadonlyMap<S, boolean>;
  shelveWip?: (lid: S, r?: M.RunState, l?: M.LaneState) => Promise<M.LaneShelvedWip | undefined>;
  postReset?: (lid: S, state: M.ControlState, gen: number) => boolean;
}>;

export async function executeLaneResetPlan(
  record: ControlRecord,
  plan: ReturnType<typeof validateLaneResetRequest>,
  opts: LaneResetExecOpts,
): Promise<LaneResetLaneOutcome[]> {
  const { runId, mode, actor, reason } = opts;
  const out: LaneResetLaneOutcome[] = [];
  for (const lid of plan.targetLaneIds) {
    const [stNow, skip] = [record.getState(), plan.skippedReasons.get(lid)];
    const run = stNow.runs[runId];
    const lane = run?.lanes[lid];
    const prev = opts.getGen?.(lid) ?? lane?.sessionGen ?? 0;
    let [post, gen, discardedWip, queuedNote] = [lane, prev, false, false];
    if (!skip) {
      const nextGen = mode === "pause" ? prev : prev + 1;
      let [shelved, clearActiveIdea] = [undefined as M.LaneShelvedWip | undefined, false];
      if (mode === "discard_wip") {
        shelved = await opts.shelveWip?.(lid, run, lane);
        discardedWip = Boolean(shelved || lane?.wipCommitRef || lane?.wipRef || lane?.lastPreview);
        const claimed = Object.values(stNow.ideas).find(
          (i) => i.runId === runId && i.status === "claimed" && i.claimedByLaneId === lid,
        );
        const [iid, att] = [lane?.activeIdeaId ?? claimed?.ideaId, Object.values(stNow.attempts)];
        const isSub = (id?: S) =>
          id !== undefined &&
          att.some((a) => a.runId === runId && a.status === "submitted" && a.ideaId === id);
        clearActiveIdea = iid !== undefined && !isSub(iid);
        if (claimed?.claimToken !== undefined && !isSub(claimed.ideaId)) {
          const relEv = {
            type: "idea.released" as const,
            runId,
            ideaId: claimed.ideaId,
            claimToken: claimed.claimToken,
            reason: reason || "operator_discard_wip",
            infra: true,
          };
          await record.dispatch(relEv).catch(() => undefined);
        }
      }
      const resEv = {
        type: "lane.reset" as const,
        runId,
        laneId: lid,
        mode,
        sessionGen: nextGen,
        actor,
        ...(shelved ? { shelved } : {}),
        ...(clearActiveIdea ? { clearActiveIdea: true } : {}),
        ...(reason ? { reason } : {}),
      };
      const res = await record.dispatch(resEv);
      post = res.state.runs[runId]?.lanes[lid];
      gen = Math.max(post?.sessionGen ?? nextGen, nextGen);
      queuedNote = opts.postReset?.(lid, res.state, gen) === true;
    }
    out.push({
      laneId: lid,
      status: post?.status === "paused" ? "paused" : "active",
      pauseReason: post?.pauseReason ?? null,
      previousSessionGen: prev,
      sessionGen: gen,
      abortedInFlightTurn: !skip && opts.aborted?.get(lid) === true,
      discardedWip,
      queuedNote,
      skippedReason: skip ?? null,
    });
  }
  return out;
}

export function createControlDoor(deps: DoorHandlerDeps): DoorExecutor {
  const { record, sql: q, bus, pluginHost, natsUrl } = deps;
  const st = () => record.getState();
  const disp = (ev: M.DomainEvent) => record.dispatch(ev);
  const resetIdem = new Map<S, { fp: S; p: Promise<OutputOf<"runs.reset_lane">> }>();
  const effectiveDataDir = deps.dataDir?.trim() || process.env.THERMITE_DATA_DIR?.trim() || "";
  const assertSafeLocalRepoUrl = async (rawUrl: S | undefined, label?: S): Promise<void> => {
    const trimmed = rawUrl?.trim();
    if (!trimmed) return;
    const v = validateSafeRepoUrl(trimmed);
    if (!v.ok)
      throw new ThermiteError("VALIDATION_ERROR", label ? `${label}: ${v.error}` : v.error);
    if (v.parsed.transport === "local") {
      await assertSafeLocalGitPath(trimmed, { dataDir: effectiveDataDir });
    }
  };
  const collectSafeLocalRepoError = async (rawUrl: S | undefined, label?: S): Promise<S | null> =>
    assertSafeLocalRepoUrl(rawUrl, label).then(
      () => null,
      (err) => (err instanceof Error ? err.message : String(err)),
    );
  const readLocalRepoDockerfileText = async (
    repoUrl: S | undefined,
    relPath: S | undefined,
  ): Promise<S | undefined> => {
    const trimmedRepo = repoUrl?.trim();
    const cleanRel = relPath
      ?.trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "");
    if (!trimmedRepo || !cleanRel || cleanRel.startsWith("/") || cleanRel.split("/").includes(".."))
      return undefined;
    const v = validateSafeRepoUrl(trimmedRepo);
    if (!v.ok || v.parsed.transport !== "local") return undefined;
    try {
      const realRoot = await realpath(
        await assertSafeLocalGitPath(trimmedRepo, { dataDir: effectiveDataDir }),
      );
      const realFile = await realpath(resolve(realRoot, cleanRel));
      const rel = relative(realRoot, realFile);
      if (!rel || rel.startsWith("..") || rel.startsWith("/")) return undefined;
      const fst = await lstat(realFile);
      if (!fst.isFile() || fst.size <= 0 || fst.size >= 64 * 1024) return undefined;
      const buf = await readFile(realFile);
      return buf.byteLength > 0 && buf.byteLength < 64 * 1024 ? buf.toString("utf8") : undefined;
    } catch {
      return undefined;
    }
  };
  const collectManifestAdvisories = (manifest: CampaignManifest, dockerfileText?: S) => {
    const scriptWarnings = formatEditableJudgeScriptOverlapWarnings(
      findEditableJudgeScriptOverlaps(manifest),
    );
    const dfSrc = dockerfileText ?? manifest.runtime?.dockerfileInline;
    const runtimeWarnings = dfSrc
      ? formatEditableDockerfileCopyWarnings(
          findEditableDockerfileCopyOverlaps(dfSrc, manifest.editable_paths, {
            context: manifest.runtime?.context,
          }),
        )
      : [];
    return { warnings: [...scriptWarnings, ...runtimeWarnings], runtimeWarnings };
  };
  const runAt = new Map<S, S>();
  const kb =
    deps.kb ??
    createKnowledgeStore({
      sql: q,
      pluginHost,
      bus,
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
    });
  let localObsSettings = resolveObservabilitySettings();
  const getObsSettings = (): ObservabilitySettings =>
    deps.getObservabilitySettings ? deps.getObservabilitySettings() : localObsSettings;
  let localPricingSettings: PricingSettings = DEFAULT_PRICING_SETTINGS;
  const getPricingSettings = (): PricingSettings =>
    deps.getPricingSettings ? deps.getPricingSettings() : localPricingSettings;
  const loadPricingSettings = async (): Promise<PricingSettings> => {
    if (deps.getPricingSettings) return deps.getPricingSettings();
    const [row] = await q<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = ${PRICING_SETTING_KEY}
    `.catch(() => []);
    localPricingSettings = resolvePricingSettings(row ? jp<unknown>(row.value) : undefined);
    return localPricingSettings;
  };
  const telemetry =
    deps.telemetryStore ??
    createTelemetryQueryStore({
      sql: q,
      getSettings: getObsSettings,
      getPricingSettings,
      now: deps.now,
    });
  const resolvedPluginsDir = deps.pluginsDir === undefined ? resolvePluginsDir() : deps.pluginsDir;
  const controlVersion = deps.controlVersion ?? THERMITE_VERSION;
  const pluginMutex = deps.pluginMutex ?? createPluginSlugMutex();
  const bundledPluginSlugs = new Set<S>([
    "git-sync",
    "nats",
    "dashboards",
    "notebooks",
    ...(deps.bundledPluginManifests ?? []).map((m) => m.name),
  ]);
  const bundledManifestsByName = new Map<S, PluginManifest>(
    (deps.bundledPluginManifests ?? []).map((m) => [m.name, m]),
  );
  const corePluginSlugs = new Set<S>(["dashboards", "notebooks", ...(deps.corePluginSlugs ?? [])]);
  const restartRecommendedPlugins = new Set<S>();
  let fallbackSecrets: SecretsStore | undefined;
  const getPluginSecrets = (): SecretsStore => {
    if (deps.secrets) return deps.secrets;
    if (!fallbackSecrets) {
      const mem = new Map<S, S>();
      const store: SecretsStore = {
        get: async (scope, key) => mem.get(`${scope}:${key}`) ?? null,
        set: async (scope, key, val) => {
          if (val === null) mem.delete(`${scope}:${key}`);
          else mem.set(`${scope}:${key}`, val);
        },
        forPlugin: (pluginName) => ({
          get: (key) => store.get(`plugin:${pluginName}`, key),
          set: (key, val) => store.set(`plugin:${pluginName}`, key, val),
        }),
      };
      fallbackSecrets = store;
    }
    return fallbackSecrets;
  };
  const modelCache =
    deps.providerModelCache ??
    createProviderModelCache(
      deps.resolveProviderHost ? { resolveHost: deps.resolveProviderHost } : undefined,
    );
  const authCoord =
    deps.providerAuthCoordinator ??
    (deps.providerStore
      ? createProviderAuthCoordinator({
          providerStore: deps.providerStore,
          modelCache,
          now: deps.now,
        })
      : undefined);
  const gitPreflightCache = deps.gitPreflightCache ?? createGitPreflightCache({ now: deps.now });
  const inspectMirrorsDir =
    deps.reposDir ??
    (deps.dataDir
      ? join(deps.dataDir, "repos")
      : join(tmpdir(), `thermite-inspect-repos-${process.pid}`));
  const inspectWorktreesDir = deps.dataDir
    ? join(deps.dataDir, "worktrees")
    : join(tmpdir(), `thermite-inspect-worktrees-${process.pid}`);
  const inspectWorktreeManager = createWorktreeManager({
    mirrorsDir: inspectMirrorsDir,
    worktreesDir: inspectWorktreesDir,
    ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
    ...(deps.gitCredentialStore
      ? {
          resolveAuth: (repoUrl: S, explicitCredId?: S | null) =>
            deps.gitCredentialStore
              ? deps.gitCredentialStore.resolveAuth(repoUrl, explicitCredId)
              : Promise.resolve(null),
        }
      : {}),
    allowLoopback: deps.allowLoopbackGit,
    resolveHost: deps.resolveGitHost,
  });
  const loadRegistriesSettings = async (): Promise<SystemRegistriesSettings> => {
    const [row] = await q<{ value: unknown }>`
      SELECT value FROM thermite_settings WHERE section = 'registries'
    `;
    return resolveSystemRegistriesSettings(row ? jp<unknown>(row.value) : undefined);
  };
  const registryClient =
    deps.registryClient ??
    createSystemRegistryClient({
      getSettings: loadRegistriesSettings,
      now: deps.now,
      ...(deps.registryFetch ? { fetch: deps.registryFetch } : {}),
      ...(deps.resolveRegistryHost ? { resolveHost: deps.resolveRegistryHost } : {}),
      allowLoopback: deps.allowLoopbackRegistryForTests === true,
      localVersion: controlVersion,
    });
  const isAllowedRegistrySettingUrl = (url: S): boolean => {
    if (isValidSafeHttpsUrl(url)) return true;
    if (deps.allowLoopbackRegistryForTests === true && isValidRegistryUrl(url)) {
      const parsed = URL.parse(url);
      if (parsed && isLoopbackHost(parsed.hostname)) return true;
    }
    return false;
  };
  const loadProviders = async () => {
    if (!deps.providerStore) return null;
    const [list, explicit] = await Promise.all([
      deps.providerStore.listProviders(),
      deps.providerStore.getWorkspaceDefaultProviderId(),
    ]);
    const enabled = list.filter((p) => p.enabled);
    const wsDef = enabled.find((p) => p.id === explicit) ?? enabled[0];
    return {
      list,
      enabled,
      wsDef,
      defId: wsDef?.id ?? null,
      byId: new Map(list.map((p) => [p.id, p])),
    };
  };
  const loadProvidersById = async () =>
    (await loadProviders())?.byId ?? new Map<S, ProviderRecord>();
  const buildDryRunModelCheck = async (manifest: CampaignManifest | undefined, warnings: S[]) => {
    for (const w of manifest?.modelWarnings ?? []) if (!warnings.includes(w)) warnings.push(w);
    const spec = manifest?.models?.default ?? manifest?.model;
    const ps = await loadProviders();
    const specMeta = {
      ...(spec?.providerId && { providerId: spec.providerId }),
      ...(spec?.providerKind && { providerKind: spec.providerKind }),
      ...(spec?.modelId && { modelId: spec.modelId }),
      ...(spec?.effort && { effort: spec.effort }),
    };
    if (!ps)
      return spec
        ? {
            ok: false,
            source: "yaml" as const,
            ...specMeta,
            summary: "No provider store configured.",
          }
        : undefined;
    const src = spec ? ("yaml" as const) : ("workspace_default" as const);
    const prov = spec ? pickProvider(ps.enabled, ps.wsDef, spec) : ps.wsDef;
    if (!prov) {
      if (!spec)
        return {
          ok: false,
          source: "none" as const,
          summary: "No enabled model provider connected in Setup.",
        };
      const target = spec.providerKind ?? spec.providerId ?? "enabled provider";
      warnings.push(`No enabled provider matches YAML model hint ("${target}").`);
      return {
        ok: false,
        source: src,
        ...specMeta,
        summary: `No enabled provider matches "${target}".`,
      };
    }
    const [modelId, effort] = [
      spec?.modelId ?? defaultModelOf(prov),
      spec?.effort ?? asEffort(prov.config.defaultEffort),
    ];
    const base = {
      source: src,
      providerId: prov.id,
      providerKind: prov.kind,
      providerName: prov.name,
      ...(effort && { effort }),
    };
    if (!modelId) {
      const lbl = spec ? "Matched" : "Workspace default";
      warnings.push(`${lbl} provider "${prov.name}" has no default model configured.`);
      return { ok: false, ...base, summary: `${lbl} provider ${prov.name} has no default model.` };
    }
    const ef = effort && effort !== "default" ? ` (${effort})` : "";
    const pfx = spec ? "Model from YAML" : "Workspace default";
    const overrides: Array<[S, M.ModelSpec | undefined]> = [
      ["models.fallback", manifest?.models?.fallback],
      ...Object.entries(manifest?.models?.roles ?? {}).map(
        ([k, v]) => [`models.roles.${k}`, v] as [S, M.ModelSpec | undefined],
      ),
      ...Object.entries(manifest?.models?.lanes ?? {}).map(
        ([k, v]) => [`models.lanes.${k}`, v] as [S, M.ModelSpec | undefined],
      ),
      ...(manifest?.models?.advisors?.teachers ?? []).map(
        (v, idx) => [`models.advisors.teachers[${idx}]`, v] as [S, M.ModelSpec | undefined],
      ),
      ["models.advisors.combiner", manifest?.models?.advisors?.combiner],
      ["models.advisors.auditor", manifest?.models?.advisors?.auditor],
      ["models.advisors.reviewer", manifest?.models?.advisors?.reviewer],
    ];
    let firstOverrideErr: S | undefined;
    for (const [loc, ovSpec] of overrides) {
      if (!ovSpec) continue;
      if (!ovSpec.providerId && !ovSpec.providerKind) continue;
      const matchedProv = pickProvider(ps.enabled, ps.wsDef, ovSpec);
      if (!matchedProv) {
        const target = ovSpec.providerKind ?? ovSpec.providerId ?? "enabled provider";
        const msg = `No enabled provider matches ${loc} ("${target}").`;
        if (!warnings.includes(msg)) warnings.push(msg);
        if (!firstOverrideErr) firstOverrideErr = msg;
      }
    }
    const willBootstrap = Boolean(manifest && needsTeacherBootstrap(manifest));
    if (willBootstrap) {
      const baseModels: M.RunModelConfig = {
        default: {
          providerId: prov.id,
          providerKind: prov.kind,
          modelId,
          ...(effort ? { effort } : {}),
        },
        ...(manifest?.models?.roles ? { roles: manifest.models.roles } : {}),
        ...(manifest?.models?.advisors ? { advisors: manifest.models.advisors } : {}),
      };
      const teacher1 = M.resolveAdvisorModelSpec(
        {
          mode: manifest?.mode ?? "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          models: baseModels,
        },
        "teacher",
      );
      if (teacher1 && (teacher1.providerId || teacher1.providerKind)) {
        const tProv = pickProvider(ps.enabled, ps.wsDef, teacher1);
        if (!tProv) {
          const target = teacher1.providerKind ?? teacher1.providerId ?? "enabled provider";
          const msg = `No enabled provider matches Teacher 1 bootstrap model ("${target}").`;
          if (!warnings.includes(msg)) warnings.push(msg);
          if (!firstOverrideErr) firstOverrideErr = msg;
        } else if (!(teacher1.modelId ?? defaultModelOf(tProv))) {
          const msg = `Teacher 1 provider "${tProv.name}" has no default model configured for bootstrap.`;
          if (!warnings.includes(msg)) warnings.push(msg);
          if (!firstOverrideErr) firstOverrideErr = msg;
        }
      }
    }
    if (firstOverrideErr) {
      return { ok: false, ...base, modelId, summary: firstOverrideErr };
    }
    return { ok: true, ...base, modelId, summary: `${pfx}: ${prov.name} / ${modelId}${ef}` };
  };
  const syncRunners = async () => {
    if (!bus) return;
    if (!deps.natsUsersConfig) return bus.reloadServer();
    const r = await q`SELECT machine_id,public_key FROM thermite_machines WHERE status<>'retired'`;
    const runners = r.map((x) => ({ machineId: str(x.machine_id), publicKey: str(x.public_key) }));
    await bus.syncUsersConfig({ ...deps.natsUsersConfig, runners });
  };
  const mapM = (r: Row) => {
    const [machineId, name] = [str(r.machine_id), str(r.name)];
    const l = st().machines[machineId];
    const rawDevs = l?.devices ?? jp<M.DeviceInfo[]>(r.devices);
    const devices = rawDevs.map((d) => ({
      ...d,
      capabilities: cp(d.capabilities),
      ...(d.fractionalCapabilities
        ? {
            fractionalCapabilities: {
              ...d.fractionalCapabilities,
              modes: [...d.fractionalCapabilities.modes],
            },
          }
        : {}),
      ...(d.cpuTopology
        ? {
            cpuTopology: {
              ...d.cpuTopology,
              groups: d.cpuTopology.groups.map((g) => ({
                ...g,
                logicalCpus: [...g.logicalCpus],
                primaryLogicalCpus: [...g.primaryLogicalCpus],
                ...(g.smtSiblings ? { smtSiblings: g.smtSiblings.map((pair) => [...pair]) } : {}),
              })),
            },
          }
        : {}),
    }));
    const wallPlugin = l?.wallPlugin ?? str(r.wall_plugin);
    const wallVersion = l?.wallVersion ?? str(r.wall_version);
    const status = l?.status ?? (r.status as M.MachineStatus);
    const wallPassed = l?.wallPassed ?? Boolean(r.wall_passed);
    const transport = deps.machineTransports?.get(machineId);
    const base = {
      machineId,
      name,
      status,
      wallPlugin,
      wallVersion,
      ...(l?.wallBoundary ? { wallBoundary: l.wallBoundary } : {}),
      wallPassed,
      ...(l?.runnerVersion ? { runnerVersion: l.runnerVersion } : {}),
      devices,
    };
    return {
      ...base,
      ...(l !== undefined ? { degraded: l.degraded } : {}),
      ...(l?.degradedReason ? { degradedReason: l.degradedReason } : {}),
      ...(l !== undefined ? { infraCrashStreak: l.infraCrashStreak } : {}),
      ...(transport ? { transport } : {}),
      ...(l?.wallDetail ? { wallDetail: l.wallDetail } : {}),
      ...(l?.wallProofDigest ? { wallProofDigest: l.wallProofDigest } : {}),
      ...(l?.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: iso(l.lastHeartbeatAt) } : {}),
      ...(l
        ? { activeJobs: [...new Set([...l.activeJobs, ...(l.reportedActiveJobs ?? [])])] }
        : {}),
      ...(l
        ? (() => {
            const curState = st();
            const activeJobsForMachine =
              getControlStateIndex(curState).activeJobsRecordByMachine.get(machineId) ??
              EMPTY_JOBS_RECORD;
            const machineLeaseState = { jobs: activeJobsForMachine };
            const externalLeases = deps.pluginHost?.getExternalMachineLeases?.(machineId);
            return {
              telemetry: l.telemetry.map((t) => {
                const leaseSum = M.deriveDeviceLeaseSummary(
                  machineLeaseState,
                  machineId,
                  t.id,
                  externalLeases,
                );
                const allocatedMilliShare = t.allocatedMilliShare ?? leaseSum.allocatedMilli;
                const activeSlots = t.activeSlots ?? leaseSum.activeJobIds.length;
                return {
                  id: t.id,
                  ...(t.utilizationPct !== undefined ? { utilizationPct: t.utilizationPct } : {}),
                  ...(t.memoryUsedBytes !== undefined
                    ? { memoryUsedBytes: Math.max(0, Math.trunc(t.memoryUsedBytes)) }
                    : {}),
                  ...(t.memoryFreeBytes !== undefined
                    ? { memoryFreeBytes: Math.max(0, Math.trunc(t.memoryFreeBytes)) }
                    : {}),
                  ...(t.temperatureC !== undefined ? { temperatureC: t.temperatureC } : {}),
                  ...(allocatedMilliShare > 0 || t.allocatedMilliShare !== undefined
                    ? { allocatedMilliShare: Math.max(0, Math.trunc(allocatedMilliShare)) }
                    : {}),
                  ...(activeSlots > 0 || t.activeSlots !== undefined
                    ? { activeSlots: Math.max(0, Math.trunc(activeSlots)) }
                    : {}),
                  ...(t.isolationMode !== undefined ? { isolationMode: t.isolationMode } : {}),
                  drained: t.drained,
                };
              }),
            };
          })()
        : {}),
      ...(l?.deviceProbes
        ? {
            deviceProbes: l.deviceProbes.map((dp) => ({
              ok: Boolean(dp.ok),
              devicePluginId: dp.devicePluginId,
              probes: { ...dp.probes },
              ...(dp.detail !== undefined ? { detail: dp.detail } : {}),
            })),
          }
        : {}),
      ...(l?.runtimeCapabilities
        ? {
            runtimeCapabilities: {
              ...(l.runtimeCapabilities.containerEngine !== undefined
                ? { containerEngine: l.runtimeCapabilities.containerEngine }
                : {}),
              ...(l.runtimeCapabilities.cdiReady !== undefined
                ? { cdiReady: l.runtimeCapabilities.cdiReady }
                : {}),
              ...(l.runtimeCapabilities.allowDockerfileBuild !== undefined
                ? { allowDockerfileBuild: l.runtimeCapabilities.allowDockerfileBuild }
                : {}),
              ...(l.runtimeCapabilities.imagePolicyMode !== undefined
                ? { imagePolicyMode: l.runtimeCapabilities.imagePolicyMode }
                : {}),
              ...(l.runtimeCapabilities.requireDigestPin !== undefined
                ? { requireDigestPin: l.runtimeCapabilities.requireDigestPin }
                : {}),
              ...(l.runtimeCapabilities.cacheUsedBytes !== undefined
                ? { cacheUsedBytes: Math.max(0, Math.trunc(l.runtimeCapabilities.cacheUsedBytes)) }
                : {}),
              ...(l.runtimeCapabilities.cacheLimitBytes !== undefined
                ? {
                    cacheLimitBytes: Math.max(0, Math.trunc(l.runtimeCapabilities.cacheLimitBytes)),
                  }
                : {}),
              ...(l.runtimeCapabilities.defaultImage !== undefined
                ? { defaultImage: l.runtimeCapabilities.defaultImage }
                : {}),
              ...(l.runtimeCapabilities.artifactStorage !== undefined
                ? { artifactStorage: l.runtimeCapabilities.artifactStorage }
                : {}),
              ...(l.runtimeCapabilities.artifactStorageLocked !== undefined
                ? { artifactStorageLocked: l.runtimeCapabilities.artifactStorageLocked }
                : {}),
              ...(l.runtimeCapabilities.artifactCacheUsedBytes !== undefined
                ? {
                    artifactCacheUsedBytes: Math.max(
                      0,
                      Math.trunc(l.runtimeCapabilities.artifactCacheUsedBytes),
                    ),
                  }
                : {}),
              ...(l.runtimeCapabilities.artifactCacheLimitBytes !== undefined
                ? {
                    artifactCacheLimitBytes: Math.max(
                      0,
                      Math.trunc(l.runtimeCapabilities.artifactCacheLimitBytes),
                    ),
                  }
                : {}),
              ...(l.runtimeCapabilities.artifactProviders !== undefined
                ? { artifactProviders: [...l.runtimeCapabilities.artifactProviders] }
                : {}),
              ...(l.runtimeCapabilities.availableArtifactProviders !== undefined
                ? {
                    availableArtifactProviders: [
                      ...l.runtimeCapabilities.availableArtifactProviders,
                    ],
                  }
                : {}),
              ...(l.runtimeCapabilities.artifactPluginsLocked !== undefined
                ? { artifactPluginsLocked: l.runtimeCapabilities.artifactPluginsLocked }
                : {}),
              ...(l.runtimeCapabilities.ctrlLane !== undefined
                ? { ctrlLane: l.runtimeCapabilities.ctrlLane }
                : {}),
              ...(l.runtimeCapabilities.notebooksSupported !== undefined
                ? { notebooksSupported: l.runtimeCapabilities.notebooksSupported }
                : {}),
              ...(l.runtimeCapabilities.allowNotebookEgress !== undefined
                ? { allowNotebookEgress: l.runtimeCapabilities.allowNotebookEgress }
                : {}),
              ...(l.runtimeCapabilities.allowHostHiddenInputs !== undefined
                ? { allowHostHiddenInputs: l.runtimeCapabilities.allowHostHiddenInputs }
                : {}),
            },
          }
        : {}),
      ...(l?.artifacts
        ? {
            artifacts: l.artifacts.map((a) => ({
              name: a.name,
              kind: a.kind,
              ...(a.sizeBytes !== undefined
                ? { sizeBytes: Math.max(0, Math.trunc(a.sizeBytes)) }
                : {}),
              available: Boolean(a.available),
              ...(a.provider !== undefined ? { provider: a.provider } : {}),
              ...(a.source !== undefined ? { source: a.source } : {}),
              ...(a.revision !== undefined ? { revision: a.revision } : {}),
              ...(a.digest !== undefined ? { digest: a.digest } : {}),
              ...(a.format !== undefined ? { format: a.format } : {}),
              ...(a.storageTarget !== undefined ? { storageTarget: a.storageTarget } : {}),
              ...(a.storage !== undefined ? { storage: a.storage } : {}),
              ...(a.managed !== undefined ? { managed: a.managed } : {}),
              ...(a.hasPickleWeights !== undefined ? { hasPickleWeights: a.hasPickleWeights } : {}),
              ...(a.activeRuns !== undefined
                ? { activeRuns: Math.max(0, Math.trunc(a.activeRuns)) }
                : {}),
              ...(a.verifiedAt !== undefined ? { verifiedAt: a.verifiedAt } : {}),
              ...(a.tags !== undefined ? { tags: [...a.tags] } : {}),
              ...(a.lastUsedAt !== undefined
                ? { lastUsedAt: Math.max(0, Math.trunc(a.lastUsedAt)) }
                : {}),
            })),
          }
        : {}),
    };
  };
  const loadCampaignMeta = async (
    campaignIds?: S | readonly S[],
  ): Promise<Map<S, CampaignMeta>> => {
    let rows: Row[];
    if (typeof campaignIds === "string") {
      rows =
        await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns WHERE campaign_id=${campaignIds}`;
    } else if (Array.isArray(campaignIds)) {
      const uniqIds = [...new Set(campaignIds.filter(Boolean))];
      if (uniqIds.length === 0) return new Map();
      rows =
        uniqIds.length === 1
          ? await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns WHERE campaign_id=${uniqIds[0] ?? ""}`
          : await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns WHERE campaign_id = ANY(${uniqIds}::text[])`;
    } else {
      rows = await q`SELECT campaign_id,name,mode,yaml,repo_url FROM thermite_campaigns`;
    }
    const map = new Map<S, CampaignMeta>();
    for (const row of rows) {
      const cid = str(row.campaign_id);
      let manifest: CampaignManifest | undefined;
      try {
        manifest = parseCampaignYamlCached(str(row.yaml ?? "")).manifest;
      } catch {
        manifest = undefined;
      }
      map.set(cid, {
        campaignId: cid,
        name: str(row.name ?? ""),
        mode: str(row.mode ?? ""),
        repoUrl: row.repo_url == null ? null : str(row.repo_url),
        manifest,
      });
    }
    return map;
  };
  const loadMachineNames = async (): Promise<Map<S, S>> => {
    const rows = await q`SELECT machine_id,name FROM thermite_machines`;
    return new Map(rows.map((r) => [str(r.machine_id), str(r.name)]));
  };
  const hydrateRunCreatedAt = async (runIds: readonly S[], curState?: M.ControlState) => {
    const missing = runIds.filter((id) => {
      const sRun = curState?.runs[id];
      if (sRun && typeof sRun.createdAt === "number" && Number.isFinite(sRun.createdAt)) {
        return false;
      }
      return !runAt.has(id);
    });
    if (!missing.length) return;
    const rows =
      missing.length === 1
        ? await q`SELECT run_id,at FROM thermite_events WHERE type='run.created' AND run_id=${missing[0] ?? ""}`
        : await q`SELECT run_id,at FROM thermite_events WHERE type='run.created' AND run_id = ANY(${missing}::text[])`;
    for (const row of rows) {
      const rid = row.run_id == null ? "" : str(row.run_id);
      const at = Number(row.at);
      if (rid && Number.isFinite(at) && !runAt.has(rid)) runAt.set(rid, iso(at));
    }
  };
  const resolveRunCampaignName = (
    r: M.RunState,
    campaigns: ReadonlyMap<S, CampaignMeta>,
  ): S | undefined => {
    const cmp = campaigns.get(r.campaignId);
    const runParsed =
      r.campaignYaml !== undefined ? parseCampaignYamlCached(r.campaignYaml) : undefined;
    const manifest = runParsed?.manifest ?? cmp?.manifest;
    return (
      (r.campaignRevision && r.campaignRevision > 0 && runParsed?.manifest?.name) ||
      cmp?.name ||
      manifest?.name ||
      undefined
    );
  };
  const effManifest = (r: M.RunState, campaigns: ReadonlyMap<S, CampaignMeta>) =>
    (r.campaignYaml !== undefined ? parseCampaignYamlCached(r.campaignYaml).manifest : undefined) ??
    campaigns.get(r.campaignId)?.manifest;
  const buildProvidersAuthSig = (providersById: ReadonlyMap<S, ProviderRecord>): S => {
    const parts: S[] = [];
    for (const [id, prov] of providersById.entries()) {
      if (
        isSubscriptionPlanProvider({
          authKind: prov.authKind,
          apiShape: prov.apiShape,
          providerKind: prov.kind,
        })
      ) {
        parts.push(`${id}:${prov.authKind}:${prov.apiShape}`);
      }
    }
    parts.sort();
    return parts.join("|");
  };
  const buildUsageSig = (u: M.UsageTotals | undefined): S =>
    u ? `${u.calls}:${u.inputTokens}:${u.outputTokens}:${u.costUsd ?? "n"}` : "none";
  const costCache = getRunCostCache(q);
  const loadEffectiveRunCostByRunId = async (
    runIds: readonly S[],
    modelSubCost: boolean,
    curState?: M.ControlState,
    providersById?: ReadonlyMap<S, ProviderRecord>,
  ): Promise<ReadonlyMap<S, CostRollup>> => {
    const out = new Map<S, CostRollup>();
    if (runIds.length === 0 || !q.unsafe) return out;
    const provSig = providersById ? buildProvidersAuthSig(providersById) : "";
    const missingIds: S[] = [];
    const keyByRun = new Map<S, S>();
    for (const rid of runIds) {
      const uSig = buildUsageSig(curState?.runs[rid]?.usage);
      const cacheKey = `r:${rid}\0${modelSubCost ? 1 : 0}\0${provSig}\0${uSig}`;
      keyByRun.set(rid, cacheKey);
      const cached = costCache.get(cacheKey);
      if (cached.hit) {
        if (cached.value) out.set(rid, cached.value);
      } else {
        missingIds.push(rid);
      }
    }
    if (missingIds.length > 0) {
      const fresh = await loadEffectiveRunCosts(q, missingIds, modelSubCost);
      for (const rid of missingIds) {
        const rollup = fresh.get(rid) ?? null;
        const cacheKey = keyByRun.get(rid);
        if (cacheKey) costCache.set(cacheKey, rid, rollup);
        if (rollup) out.set(rid, rollup);
      }
    }
    return out;
  };
  const loadEffectiveAttemptCostByRun = async (
    runId: S,
    attemptIds: readonly S[],
    modelSubCost: boolean,
    curState?: M.ControlState,
    providersById?: ReadonlyMap<S, ProviderRecord>,
  ): Promise<ReadonlyMap<S, CostRollup>> => {
    const out = new Map<S, CostRollup>();
    if (attemptIds.length === 0 || !q.unsafe) return out;
    const provSig = providersById ? buildProvidersAuthSig(providersById) : "";
    const missingIds: S[] = [];
    const keyByAtt = new Map<S, S>();
    for (const aid of attemptIds) {
      const uSig = buildUsageSig(curState?.attempts[aid]?.usage);
      const cacheKey = `a:${runId}\0${aid}\0${modelSubCost ? 1 : 0}\0${provSig}\0${uSig}`;
      keyByAtt.set(aid, cacheKey);
      const cached = costCache.get(cacheKey);
      if (cached.hit) {
        if (cached.value) out.set(aid, cached.value);
      } else {
        missingIds.push(aid);
      }
    }
    if (missingIds.length > 0) {
      const fresh = await loadEffectiveAttemptCosts(q, runId, missingIds, modelSubCost);
      for (const aid of missingIds) {
        const rollup = fresh.get(aid) ?? null;
        const cacheKey = keyByAtt.get(aid);
        if (cacheKey) costCache.set(cacheKey, runId, rollup);
        if (rollup) out.set(aid, rollup);
      }
    }
    return out;
  };
  const applyEffectiveUsageCost = (
    usage: M.UsageTotals | undefined,
    rollup: CostRollup | undefined,
    modelSubCost: boolean,
    fallbackModel?: Readonly<{
      modelId?: S;
      providerId?: S;
      providerKind?: S;
    }>,
    providersById?: ReadonlyMap<S, ProviderRecord>,
  ): M.UsageTotals | undefined => {
    if (!usage) return undefined;
    if (rollup) {
      if (!rollup.hasSubscriptionRows) return usage;
      if (modelSubCost) {
        const base = usage.costUsd;
        const nextCost =
          rollup.effectiveCostUsd !== null
            ? base !== null && Number.isFinite(base)
              ? Math.max(base, rollup.effectiveCostUsd)
              : rollup.effectiveCostUsd
            : base;
        return nextCost === usage.costUsd ? usage : { ...usage, costUsd: nextCost };
      }
      return rollup.effectiveCostUsd === usage.costUsd
        ? usage
        : { ...usage, costUsd: rollup.effectiveCostUsd };
    }
    const prov = fallbackModel?.providerId
      ? providersById?.get(fallbackModel.providerId)
      : undefined;
    const isSub = isSubscriptionPlanProvider({
      authKind: prov?.authKind ?? null,
      apiShape: prov?.apiShape ?? null,
      providerKind: fallbackModel?.providerKind ?? prov?.kind ?? null,
    });
    if (!isSub) return usage;
    if (!modelSubCost) {
      return usage.costUsd === null ? usage : { ...usage, costUsd: null };
    }
    if (usage.costUsd !== null && usage.costUsd > 0) return usage;
    const est = estimateApiModelCostUsd(fallbackModel?.modelId, {
      tokensIn: usage.inputTokens,
      tokensOut: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      applyLongContext: usage.calls <= 1,
    });
    if (est === null) return usage;
    const rounded = Math.round(est * 1e6) / 1e6;
    return rounded === usage.costUsd ? usage : { ...usage, costUsd: rounded };
  };
  const toRun = (
    r: M.RunState,
    ctx: {
      curState: M.ControlState;
      campaigns: ReadonlyMap<S, CampaignMeta>;
      machineNames: ReadonlyMap<S, S>;
      providersById: ReadonlyMap<S, ProviderRecord>;
      effectiveCostByRunId?: ReadonlyMap<S, CostRollup>;
      skipCostRollup?: boolean;
      modelSubscriptionCostWithApiPricing?: boolean;
      pluginProgress?: CampaignProgressOut;
      pluginProgressResolved?: boolean;
      detailProgress?: Awaited<ReturnType<typeof Prog.buildRunDetailProgress>>;
      kbResearchArchivedCountByRunId?: ReadonlyMap<S, number>;
    },
  ) => {
    const { runId, campaignId, mode, status } = r;
    const { curState, campaigns, machineNames, providersById } = ctx;
    const stateIdx = getControlStateIndex(curState);
    const cmp = campaigns.get(campaignId);
    const runParsed =
      r.campaignYaml !== undefined ? parseCampaignYamlCached(r.campaignYaml) : undefined;
    const manifest = runParsed?.manifest ?? cmp?.manifest;
    const campaignName =
      (r.campaignRevision && r.campaignRevision > 0 && runParsed?.manifest?.name) ||
      cmp?.name ||
      manifest?.name ||
      undefined;
    const primaryEnabled = Prog.hasPrimaryMetric(mode, manifest);
    const metricName = primaryEnabled ? manifest?.score?.metric : undefined;
    const metricDirection = primaryEnabled ? manifest?.score?.direction : undefined;
    const gitOnChampion = r.config.gitPolicy?.onChampion ?? manifest?.git?.onChampion;
    const gitBranch = r.config.gitPolicy?.branch ?? manifest?.git?.branch;
    const currentEpoch = r.judgeEpoch ?? 1;

    const runAttempts = stateIdx.attemptsByRun.get(runId) ?? EMPTY_ATTEMPTS;
    const epochAttempts = runAttempts.filter(
      (a) => (a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) === currentEpoch,
    );
    const attemptsCount = runAttempts.length;
    let promotedCount = 0;
    let heldCount = 0;
    let invalidCount = 0;
    for (const a of runAttempts) {
      if (a.status === "promoted") promotedCount += 1;
      else if (a.status === "held") heldCount += 1;
      if (a.status === "invalidated" || a.verdict?.outcome === "invalid") invalidCount += 1;
    }
    const openNeedsCount = (stateIdx.openNeedsByRun.get(runId) ?? EMPTY_NEEDS_LIST).length;

    let [baselineMetric, championMetric, championDeltaPct, sparkline] = [
      undefined as number | undefined,
      undefined as number | undefined,
      undefined as number | undefined,
      undefined as number[] | undefined,
    ];
    if (primaryEnabled) {
      const judged = epochAttempts.filter((a) => a.verdict !== undefined);
      const sparkPoints: number[] = [];
      baselineMetric =
        r.epochBaseline?.judgeEpoch === currentEpoch && r.epochBaseline.status === "measured"
          ? finNum(r.epochBaseline.primary)
          : undefined;
      for (const a of judged) {
        const m = extractAttemptMetrics(a, metricDirection, mode);
        if (baselineMetric === undefined && m.baselinePrimary !== undefined) {
          baselineMetric = m.baselinePrimary;
        }
        if (m.sparkPoint !== undefined) sparkPoints.push(m.sparkPoint);
      }
      if (baselineMetric === undefined && sparkPoints.length > 0) baselineMetric = sparkPoints[0];
      sparkline = sparkPoints.length > 0 ? sparkPoints.slice(-40) : undefined;
      const champAttempt =
        (r.championAttemptId ? curState.attempts[r.championAttemptId] : undefined) ??
        [...epochAttempts].reverse().find((a) => a.status === "promoted");
      championMetric = champAttempt
        ? extractAttemptMetrics(champAttempt, metricDirection, mode).sparkPoint
        : undefined;
      const rawDelta =
        baselineMetric !== undefined && championMetric !== undefined && baselineMetric !== 0
          ? metricDirection === "min"
            ? ((baselineMetric - championMetric) / Math.abs(baselineMetric)) * 100
            : ((championMetric - baselineMetric) / Math.abs(baselineMetric)) * 100
          : champAttempt
            ? (finNum(champAttempt.metricDelta) ?? finNum(champAttempt.verdict?.metricDelta))
            : undefined;
      championDeltaPct =
        rawDelta !== undefined && Number.isFinite(rawDelta)
          ? Number(rawDelta.toFixed(2))
          : undefined;
    }
    const listProg = Prog.summarizeRunForList({
      run: r,
      state: curState,
      manifest,
      repoUrl: cmp?.repoUrl ?? null,
      pluginHost,
      metricName,
      baselineMetric,
      championMetric,
      championDeltaPct,
      pluginProgress: ctx.detailProgress?.campaignProgress ?? ctx.pluginProgress,
      pluginProgressResolved: Boolean(ctx.detailProgress) || ctx.pluginProgressResolved,
      ...(ctx.detailProgress?.research ? { detailResearch: ctx.detailProgress.research } : {}),
      ...(!ctx.detailProgress && mode === "research"
        ? { liveResearchSources: deps.getResearchSources?.(runId, currentEpoch) ?? undefined }
        : {}),
      ...(ctx.kbResearchArchivedCountByRunId?.has(runId)
        ? { kbResearchArchivedCount: ctx.kbResearchArchivedCountByRunId.get(runId) }
        : {}),
    });

    const targetDevice = manifest?.device ?? "cpu";
    const allocs = M.getMachineAllocations(r.config.resources);
    let assignedMachineName: S | undefined;
    let assignedDeviceLabel: S | undefined;
    if (allocs.length > 1) {
      const names = allocs.map((a) => machineNames.get(a.machineId) ?? a.machineId);
      assignedMachineName =
        names.length <= 3 ? names.join(", ") : `${names[0]}, ${names[1]} +${names.length - 2}`;
      const firstMach = curState.machines[allocs[0]?.machineId ?? ""];
      if (firstMach) {
        const baseLbl = formatAssignedDeviceLabel(firstMach, targetDevice, allocs[0]);
        assignedDeviceLabel = `${baseLbl} (${allocs.length} nodes)`;
      }
    } else {
      let assignedId = allocs[0]?.machineId;
      if (!assignedId) {
        const runJobs = stateIdx.jobsByRun.get(runId) ?? EMPTY_JOBS_LIST;
        const activeJob =
          runJobs.find((j) => j.status === "running" || j.status === "cancelling") ??
          runJobs[runJobs.length - 1];
        assignedId = activeJob?.machineId;
      }
      if (!assignedId) {
        const onlineMatching = Object.values(curState.machines).filter(
          (m) => m.status === "online" && devMatches(m, targetDevice),
        );
        if (onlineMatching.length === 1) assignedId = onlineMatching[0]?.machineId;
      }
      const assignedMachine = assignedId ? curState.machines[assignedId] : undefined;
      assignedMachineName = assignedId ? (machineNames.get(assignedId) ?? assignedId) : undefined;
      assignedDeviceLabel = assignedMachine
        ? formatAssignedDeviceLabel(assignedMachine, targetDevice, allocs[0] ?? r.config.resources)
        : undefined;
    }
    const activeModel = resolveActiveModel(r, runAttempts, providersById);
    const effectiveUsage = ctx.skipCostRollup
      ? r.usage
      : applyEffectiveUsageCost(
          r.usage,
          ctx.effectiveCostByRunId?.get(runId),
          ctx.modelSubscriptionCostWithApiPricing ?? true,
          activeModel
            ? {
                modelId: activeModel.modelId,
                providerId: activeModel.providerId,
                providerKind: activeModel.providerKind,
              }
            : undefined,
          providersById,
        );

    const createdAtStr =
      typeof r.createdAt === "number" && Number.isFinite(r.createdAt)
        ? iso(r.createdAt)
        : (runAt.get(runId) ?? iso(0));

    return {
      runId,
      campaignId,
      ...(campaignName ? { campaignName } : {}),
      mode,
      status,
      live: r.config.live,
      createdAt: createdAtStr,
      ...(r.archivedAt !== undefined ? { archivedAt: iso(r.archivedAt) } : {}),
      ...(r.config.resources ? { resources: { ...r.config.resources } } : {}),
      ...(metricName ? { metricName } : {}),
      ...(metricDirection ? { metricDirection } : {}),
      ...(gitOnChampion ? { gitOnChampion } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      attemptsCount,
      promotedCount,
      heldCount,
      invalidCount,
      openNeedsCount,
      ...(championMetric !== undefined ? { championMetric } : {}),
      ...(baselineMetric !== undefined ? { baselineMetric } : {}),
      ...(championDeltaPct !== undefined ? { championDeltaPct } : {}),
      ...(sparkline ? { sparkline } : {}),
      ...(assignedMachineName ? { assignedMachineName } : {}),
      ...(assignedDeviceLabel ? { assignedDeviceLabel } : {}),
      ...(r.config.models ? { models: r.config.models } : {}),
      ...(activeModel ? { activeModel } : {}),
      ...(effectiveUsage ? { usage: effectiveUsage } : {}),
      ...(r.bootstrap
        ? (() => {
            const { proposal, ...bRest } = r.bootstrap;
            if (!proposal) return { bootstrap: bRest };
            const { runtime, ...pRest } = proposal;
            return {
              bootstrap: {
                ...bRest,
                proposal: {
                  ...pRest,
                  ...(runtime
                    ? {
                        runtime: {
                          ...runtime,
                          ...(runtime.buildArgs ? { buildArgs: { ...runtime.buildArgs } } : {}),
                          ...(runtime.mounts
                            ? { mounts: runtime.mounts.map((mt) => ({ ...mt })) }
                            : {}),
                          ...(runtime.env ? { env: { ...runtime.env } } : {}),
                          ...(runtime.hostEnvAllowlist
                            ? { hostEnvAllowlist: [...runtime.hostEnvAllowlist] }
                            : {}),
                        },
                      }
                    : {}),
                },
              },
            };
          })()
        : {}),
      campaignRevision: r.campaignRevision ?? 0,
      judgeEpoch: currentEpoch,
      ...(r.judgeContractDigest ? { judgeContractDigest: r.judgeContractDigest } : {}),
      ...(r.startup ? { startup: { ...r.startup } } : {}),
      ...(r.runtimePrepare
        ? (() => {
            const { artifacts, ...rest } = r.runtimePrepare;
            return {
              runtimePrepare: {
                ...rest,
                ...(artifacts ? { artifacts: artifacts.map((a) => ({ ...a })) } : {}),
              },
            };
          })()
        : {}),
      ...(r.latestRuntimeImageDigest ? { runtimeImageDigest: r.latestRuntimeImageDigest } : {}),
      ...listProg,
    };
  };
  const reqRun = (id: S) => must(st().runs[id], `Run "${id}" not found.`);
  const reqAtt = (rid: S, aid: S) => {
    const a = must(st().attempts[aid], `Attempt "${aid}" not found.`);
    return a.runId === rid ? a : fail("NOT_FOUND", `Attempt "${aid}" not found.`);
  };
  const campaignEditLocks = new Map<S, Promise<void>>();
  const withRunCampaignLock = async <T>(runId: S, fn: () => Promise<T>): Promise<T> => {
    const prev = campaignEditLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    campaignEditLocks.set(runId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (campaignEditLocks.get(runId) === tail) {
        campaignEditLocks.delete(runId);
      }
    }
  };
  const setRun = async <K extends M.RunStatus>(id: S, s: K, actor: ActorRef, why?: S) => {
    reqRun(id);
    await disp({ type: "run.status_changed", runId: id, status: s, reason: why ?? s, actor });
    return { runId: id, status: s };
  };
  const setRunArchived = async (id: S, archived: boolean, actor: ActorRef) => {
    reqRun(id);
    await disp({ type: "run.archived_changed", runId: id, archived, actor });
    const next = st().runs[id];
    const archivedAt = next?.archivedAt !== undefined ? iso(next.archivedAt) : null;
    return { runId: id, archived: archivedAt !== null, archivedAt };
  };
  const setMach = async <K extends "draining" | "retired">(machineId: S, status: K) => {
    const [existing] = await q<{ machine_id: S; status: S }>`
      SELECT machine_id, status FROM thermite_machines WHERE machine_id = ${machineId}
    `;
    check(existing, "NOT_FOUND", `Machine "${machineId}" not found.`);
    const reportedActive =
      status === "retired" ? [...(st().machines[machineId]?.reportedActiveJobs ?? [])] : [];
    const trackedJobIds =
      status === "retired"
        ? new Set(
            Object.values(st().jobs)
              .filter((j) => j.machineId === machineId && j.status === "running")
              .map((j) => j.jobId),
          )
        : new Set<string>();
    await disp({ type: "machine.status_changed", machineId, status });
    await q`UPDATE thermite_machines SET status=${status},updated_at=NOW() WHERE machine_id=${machineId}`;
    if (status === "retired") {
      if (bus) {
        for (const jid of reportedActive) {
          if (!trackedJobIds.has(jid)) {
            await bus.cancelJob(machineId, jid, "machine_retired").catch(() => {});
          }
        }
        await bus.deleteRunnerConsumer?.(machineId).catch(() => {});
      }
      await syncRunners();
    }
    return { machineId, status };
  };
  const getSet = async (sec?: S) => {
    const rows = await q`SELECT section,value FROM thermite_settings ORDER BY section`;
    const f = sec ? rows.filter((x) => x.section === sec) : rows;
    const settings: Record<S, unknown> = Object.fromEntries(
      f.map((r) => [str(r.section), jp(r.value)]),
    );
    if (!sec || sec === "registries") {
      settings.registries = resolveSystemRegistriesSettings(settings.registries);
    }
    if (!sec || sec === PRICING_SETTING_KEY) {
      const resolvedPricing = resolvePricingSettings(settings[PRICING_SETTING_KEY]);
      localPricingSettings = resolvedPricing;
      settings[PRICING_SETTING_KEY] = resolvedPricing;
    }
    if (!sec || sec === AGENT_EXTENSION_APPROVALS_SETTING_KEY) {
      settings[AGENT_EXTENSION_APPROVALS_SETTING_KEY] = deps.getAgentExtensionApprovals
        ? await deps.getAgentExtensionApprovals()
        : parseAgentExtensionApprovals(settings[AGENT_EXTENSION_APPROVALS_SETTING_KEY]);
    }
    return { settings };
  };
  const ensureCampaignCollection = async (
    campaignId: S,
    campaignName: S,
  ): Promise<KbCollection> => {
    const existing = await kb.listCollections({ kind: "campaign", campaignId });
    if (existing[0]) return existing[0];
    return kb.createCollection({
      name: campaignName.trim() || campaignId,
      kind: "campaign",
      campaignId,
      description: `Knowledge collection for campaign "${campaignName.trim() || campaignId}".`,
    });
  };
  const modeReqsFor = (mode: M.RunMode): M.ModeRuntimeRequirements =>
    M.resolveModeRuntimeRequirements(mode, pluginHost?.campaigns.get(mode));
  const classifyMountForMachine = (
    mount: M.CampaignRuntimeMount,
    m: M.MachineState,
    allMachines: readonly M.MachineState[],
  ): Readonly<{ status: "cached" | "fetchable" | "missing"; estimatedBytes?: number }> => {
    const matchedArt = (m.artifacts ?? []).find((a) => {
      if (!a.available || a.name !== mount.artifact) return false;
      if (mount.digest && a.digest) return a.digest === mount.digest;
      if (!mount.digest && mount.revision && a.revision) return a.revision === mount.revision;
      return true;
    });
    if (matchedArt) {
      return {
        status: "cached",
        ...(matchedArt.sizeBytes !== undefined ? { estimatedBytes: matchedArt.sizeBytes } : {}),
      };
    }
    const providers = m.runtimeCapabilities?.artifactProviders ?? [];
    if (mount.source && mount.provider && providers.includes(mount.provider)) {
      let estimatedBytes: number | undefined;
      for (const peer of allMachines) {
        const ref = (peer.artifacts ?? []).find(
          (a) =>
            a.name === mount.artifact &&
            a.sizeBytes !== undefined &&
            (!mount.digest || !a.digest || a.digest === mount.digest),
        );
        if (ref?.sizeBytes !== undefined) {
          estimatedBytes = ref.sizeBytes;
          break;
        }
      }
      return {
        status: "fetchable",
        ...(estimatedBytes !== undefined ? { estimatedBytes } : {}),
      };
    }
    return { status: "missing" };
  };
  const buildArtifactSyncPreview = (
    mounts: readonly M.CampaignRuntimeMount[],
    matched: readonly M.MachineState[],
    allMachines: readonly M.MachineState[],
    machineNames: ReadonlyMap<S, S>,
  ): RunArtifactSyncPreview[] =>
    matched.map((m) => {
      let cachedCount = 0;
      let downloadCount = 0;
      let downloadBytes = 0;
      const missingArtifacts: S[] = [];
      const fetchableArtifacts: S[] = [];
      for (const mount of mounts) {
        const cls = classifyMountForMachine(mount, m, allMachines);
        if (cls.status === "cached") {
          cachedCount += 1;
        } else if (cls.status === "fetchable") {
          downloadCount += 1;
          fetchableArtifacts.push(mount.artifact);
          if (cls.estimatedBytes !== undefined) downloadBytes += cls.estimatedBytes;
        } else if (!mount.optional) {
          missingArtifacts.push(mount.artifact);
        }
      }
      const machineName = machineNames.get(m.machineId);
      const storageTarget = m.runtimeCapabilities?.artifactStorage;
      return {
        machineId: m.machineId,
        ...(machineName ? { machineName } : {}),
        ...(storageTarget ? { storageTarget } : {}),
        cachedCount,
        downloadCount,
        ...(downloadBytes > 0 ? { downloadBytes } : {}),
        missingArtifacts,
        ...(fetchableArtifacts.length ? { fetchableArtifacts } : {}),
      };
    });
  const evaluateRuntimeReadiness = (
    manifest: CampaignManifest,
    matched: readonly M.MachineState[],
    machineNames: ReadonlyMap<S, S>,
    modeReqs: M.ModeRuntimeRequirements,
  ) => {
    if (modeReqs.devicePolicy === "none") return undefined;
    const rt = manifest.runtime;
    const mounts = rt?.mounts ?? [];
    const hiddenMounts = manifest.judge?.hidden?.mounts ?? [];
    const hasHiddenInputs = Boolean(
      manifest.judge?.hidden?.repo ||
        hiddenMounts.length > 0 ||
        (manifest.judge?.hidden as { dynamic?: unknown } | undefined)?.dynamic,
    );
    const requiredArtifacts = [
      ...new Set([...mounts, ...hiddenMounts].filter((m) => !m.optional).map((m) => m.artifact)),
    ];
    const allMachines = Object.values(st().machines);
    const pinnedIds = M.getPinnedMachineIds(manifest.resources);
    const judgeEligibleMachines = (() => {
      const pools = manifest.resources?.pools ?? [];
      if (pools.length > 0) {
        const ordered = M.resolvePoolPrecedence(pools, { role: "judge" });
        const dedicated = ordered.filter((p) => p.role === "judge");
        const judgePools = dedicated.length > 0 ? dedicated : ordered;
        const judgePoolIds = new Set(
          judgePools.map((p) => p.machineId?.trim()).filter((id): id is string => Boolean(id)),
        );
        if (judgePools.every((p) => Boolean(p.machineId?.trim()))) {
          return matched.filter((m) => judgePoolIds.has(m.machineId));
        }
        const judgePinnedIds = new Set<string>(judgePoolIds);
        if (manifest.resources?.machineId?.trim()) {
          judgePinnedIds.add(manifest.resources.machineId.trim());
        }
        for (const ma of manifest.resources?.machines ?? []) {
          if (ma.machineId?.trim()) judgePinnedIds.add(ma.machineId.trim());
        }
        return M.filterMachinesByIsolationPreference(matched, judgePinnedIds);
      }
      return M.filterMachinesByIsolationPreference(matched, pinnedIds);
    })();
    const judgeEligibleIds = new Set(judgeEligibleMachines.map((m) => m.machineId));
    const normMountTarget = (t: S) => t.replace(/\/+$/, "") || "/";
    const publicTargets = mounts.map((x) => normMountTarget(x.target));
    const overlapsPublicTarget = (t: S) => {
      const nt = normMountTarget(t);
      return publicTargets.some(
        (pt) =>
          nt === pt ||
          nt === "/" ||
          pt === "/" ||
          nt.startsWith(`${pt}/`) ||
          pt.startsWith(`${nt}/`),
      );
    };
    const gpuPool = M.isGpuDevicePool(manifest.device);
    const devNorm = manifest.device.trim().toLowerCase();
    const wantsDockerfileBuild = Boolean(rt?.dockerfile || rt?.dockerfileInline);
    const hasUnpinnedImage = Boolean(rt?.image && isUnpinnedRuntimeImage(rt.image));
    const machineChecks = matched.map((m) => {
      const mName = machineNames.get(m.machineId);
      const label = mName ?? m.machineId;
      const issues: S[] = [];
      let deviceReady = true;
      for (const dp of m.deviceProbes ?? []) {
        if (dp.ok) continue;
        const pid = dp.devicePluginId.toLowerCase();
        const relevant =
          pid === `device-${devNorm}` ||
          pid.endsWith(`-${devNorm}`) ||
          (gpuPool && pid !== "device-cpu");
        if (relevant) {
          deviceReady = false;
          issues.push(
            dp.detail
              ? `${label}: ${dp.detail}`
              : `Machine ${label} failed device readiness probe (${dp.devicePluginId}).`,
          );
        }
      }
      if (gpuPool && m.runtimeCapabilities?.cdiReady === false && deviceReady) {
        deviceReady = false;
        issues.push(
          `Machine ${label} container device passthrough (CDI) is not ready for "${manifest.device}".`,
        );
      }
      if (wantsDockerfileBuild && m.runtimeCapabilities?.allowDockerfileBuild === false) {
        issues.push(`Machine ${label} disables Dockerfile builds (allowDockerfileBuild: false).`);
      }
      if (hasUnpinnedImage && m.runtimeCapabilities?.requireDigestPin === true) {
        issues.push(
          `Machine ${label} requires @sha256 digest-pinned runtime images (requireDigestPin: true).`,
        );
      }
      const missingArtifacts: S[] = [];
      const fetchableArtifacts: S[] = [];
      const cachedArtifacts: S[] = [];
      let estimatedDownloadBytes = 0;
      const checkMount = (mt: (typeof mounts)[number], hidden: boolean) => {
        if (hidden && overlapsPublicTarget(mt.target)) {
          issues.push(
            `Hidden judge mount target '${mt.target}' collides with a runtime.mounts target.`,
          );
        }
        const cls = classifyMountForMachine(mt, m, allMachines);
        if (cls.status === "cached") {
          if (!cachedArtifacts.includes(mt.artifact)) cachedArtifacts.push(mt.artifact);
        } else if (cls.status === "fetchable") {
          if (!fetchableArtifacts.includes(mt.artifact)) fetchableArtifacts.push(mt.artifact);
          if (cls.estimatedBytes !== undefined) estimatedDownloadBytes += cls.estimatedBytes;
        } else if (!mt.optional) {
          if (!missingArtifacts.includes(mt.artifact)) missingArtifacts.push(mt.artifact);
          const roleLbl = hidden ? "Judge machine" : "Machine";
          const artLbl = hidden ? "hidden judge artifact" : "artifact";
          issues.push(
            mt.provider
              ? `${roleLbl} ${label} is missing artifact provider "${mt.provider}" or cached ${artLbl} '${mt.artifact}'.`
              : `${roleLbl} ${label} is missing required ${hidden ? "hidden judge" : "read-only"} artifact '${mt.artifact}'. Register it in runner.json or select another ${hidden ? "judge " : ""}machine.`,
          );
        }
      };
      for (const mount of mounts) checkMount(mount, false);
      if (judgeEligibleIds.has(m.machineId)) {
        const isHostWall =
          m.wallBoundary === "app" || (!m.wallBoundary && m.wallPlugin === "wall-host");
        if (
          hasHiddenInputs &&
          isHostWall &&
          m.runtimeCapabilities?.allowHostHiddenInputs !== true
        ) {
          issues.push(
            `Machine ${label} runs wall-host (boundary=app) and refuses hidden judge inputs unless allowHostHiddenInputs: true is configured on the runner.`,
          );
        }
        for (const hm of hiddenMounts) checkMount(hm, true);
      }
      const storageTarget = m.runtimeCapabilities?.artifactStorage;
      const artifactsReady = missingArtifacts.length === 0;
      const ready = deviceReady && artifactsReady && issues.length === 0;
      return {
        machineId: m.machineId,
        ...(mName ? { name: mName } : {}),
        ready,
        deviceReady,
        artifactsReady,
        ...(missingArtifacts.length ? { missingArtifacts } : {}),
        ...(fetchableArtifacts.length ? { fetchableArtifacts } : {}),
        ...(cachedArtifacts.length ? { cachedArtifacts } : {}),
        ...(estimatedDownloadBytes > 0 ? { estimatedDownloadBytes } : {}),
        ...(storageTarget ? { storageTarget } : {}),
        ...(issues.length ? { issues } : {}),
      };
    });
    const anyReady = machineChecks.some((x) => x.ready);
    const judgeReady =
      !hasHiddenInputs ||
      (judgeEligibleIds.size > 0 &&
        machineChecks.some((x) => judgeEligibleIds.has(x.machineId) && x.ready));
    const overallReady = matched.length > 0 && anyReady && judgeReady;
    const issueChecks =
      hasHiddenInputs && judgeEligibleIds.size > 0
        ? machineChecks.filter((x) => judgeEligibleIds.has(x.machineId))
        : machineChecks;
    const aggIssues = overallReady ? [] : [...new Set(issueChecks.flatMap((x) => x.issues ?? []))];
    return {
      ready: overallReady,
      ...(requiredArtifacts.length ? { requiredArtifacts } : {}),
      machines: machineChecks,
      ...(aggIssues.length ? { issues: aggIssues } : {}),
    };
  };
  const assertComputePool = (
    curState: M.ControlState,
    mode: M.RunMode,
    device: S,
    resources: M.ResourceAllocation | undefined,
    opts?: { excludeRunId?: S; checkHeadroomOnAttached?: boolean },
  ) => {
    const modeReqs = modeReqsFor(mode);
    if (modeReqs.devicePolicy === "none") return;
    const allocs = M.getMachineAllocations(resources);
    if (allocs.length > 0) {
      const v = validateRunComputeAllocation(
        curState,
        mode,
        device,
        resources,
        opts?.excludeRunId,
        {
          checkHeadroom: opts?.checkHeadroomOnAttached ?? false,
          modeRequirements: modeReqs,
        },
      );
      check(v.ok, "VALIDATION_ERROR", v.errors.join(" "));
      return;
    }
    const v = M.validateComputePoolMatch({
      mode,
      device,
      machines: Object.values(curState.machines),
      modeRequirements: modeReqs,
      resources:
        M.isGpuDevicePool(device) && resources?.gpuCount === 0 ? { gpuCount: 0 } : undefined,
    });
    check(v.ok, "VALIDATION_ERROR", v.errors.join(" "));
  };
  const resolveAllowedMachineIdsForScope = (
    grant: PolicyGrant,
    actor: ActorRef,
    callerKind: PrincipalKind | InternalPrincipalKind | undefined,
    nowMs: number,
  ): ReadonlySet<S> | null => {
    if (!grant.scope?.runIds && !grant.scope?.campaignIds) return null;
    const state = st();
    const stateIdx = getControlStateIndex(state);
    const allowed = new Set<S>();
    for (const run of Object.values(state.runs)) {
      const dec = evaluatePolicy(
        grant,
        {
          capability: "compute:read",
          principalId: actor.principalId,
          ...(callerKind ? { callerKind } : {}),
          runId: run.runId,
          campaignId: run.campaignId,
        },
        nowMs,
      );
      if (!dec.ok) continue;
      for (const alloc of M.getMachineAllocations(run.config.resources)) {
        if (alloc.machineId) allowed.add(alloc.machineId);
      }
      for (const job of stateIdx.jobsByRun.get(run.runId) ?? []) {
        if (job.machineId) allowed.add(job.machineId);
      }
      if (run.runtimePrepare?.machineId) allowed.add(run.runtimePrepare.machineId);
      for (const mid of run.pendingArtifactSync?.requiredMachineIds ?? []) {
        if (mid) allowed.add(mid);
      }
      for (const mid of run.pendingArtifactSync?.readyMachineIds ?? []) {
        if (mid) allowed.add(mid);
      }
      for (const lane of Object.values(run.lanes)) {
        if (lane.lastPreview?.machineId) allowed.add(lane.lastPreview.machineId);
      }
      for (const wb of Object.values(run.workerBaselines ?? {})) {
        if (wb.machineId) allowed.add(wb.machineId);
      }
    }
    return allowed;
  };
  const resolveEffectiveCampaignScope = (grant: PolicyGrant): readonly S[] | undefined => {
    const gCamps = grant.scope?.campaignIds;
    const gRuns = grant.scope?.runIds;
    if (gCamps === undefined && gRuns === undefined) return undefined;
    const runCamps = gRuns
      ? [
          ...new Set(
            gRuns
              .map((rid) => st().runs[rid]?.campaignId)
              .filter((cid): cid is S => typeof cid === "string" && cid.length > 0),
          ),
        ]
      : undefined;
    if (gCamps !== undefined && runCamps !== undefined) {
      const set = new Set(gCamps);
      return runCamps.filter((cid) => set.has(cid));
    }
    return gCamps ?? runCamps ?? [];
  };
  const resolveScopedReadableCollectionsForGrant = async (
    grant: PolicyGrant,
  ): Promise<ReadonlySet<S> | null> => {
    const gCamps = grant.scope?.campaignIds;
    const gRuns = grant.scope?.runIds;
    const hasCamp = gCamps !== undefined;
    const hasRun = gRuns !== undefined;
    if (!hasCamp && !hasRun) return null;
    const effCamps = resolveEffectiveCampaignScope(grant) ?? [];
    const allowed = new Set<S>();
    if (hasRun && gRuns) {
      const campSet = hasCamp && gCamps ? new Set(gCamps) : null;
      const curRuns = st().runs;
      const targetRuns = gRuns
        .map((rid) => curRuns[rid])
        .filter((r): r is M.RunState => Boolean(r && (!campSet || campSet.has(r.campaignId))));
      const resolvedRuns = await Promise.all(
        targetRuns.map(async (run) => {
          const byRun = await kb.resolveReadableCollections({ runId: run.runId });
          if (byRun.collectionIds.length > 0) return byRun.collectionIds;
          const byCamp = await kb.resolveReadableCollections({ campaignId: run.campaignId });
          return byCamp.collectionIds;
        }),
      );
      for (const list of resolvedRuns) {
        for (const cid of list) allowed.add(cid);
      }
    } else if (effCamps.length > 0) {
      const byCamps = await kb.resolveReadableCollections({ campaignIds: effCamps });
      for (const cid of byCamps.collectionIds) allowed.add(cid);
    }
    return allowed;
  };
  const authorizeKbCollection = async (
    grant: PolicyGrant,
    col: KbCollection,
    mode: "read" | "write",
    auth: DoorAuth,
    precomputedScopedReadSet?: ReadonlySet<S> | null,
  ): Promise<boolean> => {
    if (col.kind === "private") {
      if (isOwnerSessionAuth(auth)) return true;
      return Boolean(grant.scope?.collectionIds?.includes(col.collectionId));
    }
    const gCols = grant.scope?.collectionIds;
    if (gCols?.includes(col.collectionId)) {
      return true;
    }
    const gCamps = grant.scope?.campaignIds;
    const gRuns = grant.scope?.runIds;
    const hasCamp = gCamps !== undefined;
    const hasRun = gRuns !== undefined;
    if (!hasCamp && !hasRun) {
      return gCols === undefined;
    }
    const effCamps = resolveEffectiveCampaignScope(grant) ?? [];
    if (mode === "write") {
      return col.campaignId !== undefined && effCamps.includes(col.campaignId);
    }
    const allowed =
      precomputedScopedReadSet !== undefined
        ? precomputedScopedReadSet
        : await resolveScopedReadableCollectionsForGrant(grant);
    return allowed ? allowed.has(col.collectionId) : false;
  };
  const writeKbAudit = async (
    action: S,
    capability: S,
    actor: ActorRef,
    nowMs: number,
    scope: Record<S, unknown>,
  ): Promise<void> => {
    await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},${action},${capability},${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(scope)}::jsonb)`;
  };
  const makeAttemptLogSnippetProvider =
    (grant: PolicyGrant, nowMs: number, auth: DoorAuth) =>
    async (rid: S, aid: S): Promise<S | undefined> => {
      const res = await telemetry
        .getAttemptLogs(
          { runId: rid, attemptId: aid, tailLines: 40, limit: 40 },
          buildTelemetryScope(grant, nowMs, auth.callerKind),
        )
        .catch(() => null);
      if (!res?.entries.length) return undefined;
      return res.entries
        .map((e) => e.message)
        .join("\n")
        .slice(0, 8_192);
    };
  const verifyReadableCollectionIds = async (
    ids: readonly S[] | undefined,
    grant: PolicyGrant,
    auth: DoorAuth,
  ): Promise<S[]> => {
    const uniqIds = [...new Set((ids ?? []).map((x) => x.trim()).filter(Boolean))];
    if (uniqIds.length === 0) return [];
    for (const cid of uniqIds) {
      const col = must(
        (await kb.getCollection(cid)) ?? undefined,
        `KB collection "${cid}" not found.`,
      );
      check(
        col.kind !== "private",
        "FORBIDDEN",
        `Private KB collection "${cid}" cannot be granted to campaigns or runs.`,
      );
      check(
        await authorizeKbCollection(grant, col, "read", auth),
        "FORBIDDEN",
        `KB collection "${cid}" is outside grant readable scope.`,
      );
    }
    return uniqIds;
  };
  const loadSeededPluginSlugs = async (): Promise<Set<S>> => {
    const [bootRow] =
      await q`SELECT value FROM thermite_settings WHERE section='plugins_bootstrap'`;
    const val = bootRow ? jp<Record<S, unknown>>(bootRow.value) : null;
    const slugs = Array.isArray(val?.slugs)
      ? val.slugs.filter((x): x is S => typeof x === "string")
      : [];
    return new Set(slugs);
  };
  const resetActiveThemeIfMatches = async (pluginName: S): Promise<void> => {
    const [themeRow] = await q`SELECT value FROM thermite_settings WHERE section='theme'`;
    if (!themeRow) return;
    const val = jp<Record<S, unknown> | null>(themeRow.value);
    if (val && typeof val === "object" && !Array.isArray(val) && val.plugin === pluginName) {
      const nextTheme = { ...val, plugin: null };
      await q`INSERT INTO thermite_settings (section,value,updated_at) VALUES ('theme',${JSON.stringify(nextTheme)}::jsonb,NOW()) ON CONFLICT (section) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`;
      invalidateActiveThemeCache(q);
    }
  };
  const pluginUiEntryOf = (name: S, version?: S): S | undefined => {
    const live = pluginHost?.getPlugin(name);
    const u = live?.extensions["com.usethermite"].uiEntry;
    if (!u?.startsWith(`/v1/plugins/${name}/`)) return undefined;
    const routePath = u.slice(`/v1/plugins/${name}`.length);
    const assetHash = getPluginUiAssetHash(name, pluginHost, routePath);
    const ver = assetHash ?? version ?? live?.version;
    return ver ? `${u}?v=${encodeURIComponent(ver)}` : u;
  };
  const collectPluginListState = async (
    refresh: boolean,
    nowMs: number,
    preloadedRegSettings?: SystemRegistriesSettings,
  ) => {
    const regSettings = preloadedRegSettings ?? (await loadRegistriesSettings());
    const pluginsActive = isSystemRegistryActive(regSettings, "plugins");
    const [rows, seeded, fetched] = await Promise.all([
      q<{ name: S; version: S; description: S; enabled: boolean }>`
        SELECT name,version,description,enabled FROM thermite_plugins ORDER BY name
      `,
      loadSeededPluginSlugs(),
      registryClient.getPlugins({ settings: regSettings, forceRefresh: refresh }),
    ]);

    const registrySource: RegistrySource = regSettings.offlineMode
      ? "offline"
      : !regSettings.plugins.enabled
        ? "bundled"
        : fetched.source === "remote"
          ? fetched.cached && !fetched.revalidated
            ? "cache"
            : "remote"
          : "bundled";
    const stale = pluginsActive && fetched.source !== "remote";
    const warning = stale
      ? (fetched.error ?? "Could not reach remote plugins registry; using bundled registry.")
      : undefined;
    const checkedAt = iso(fetched.fetchedAtMs ?? nowMs);
    const bundledReg =
      fetched.source === "remote" && registryClient.getBundledPlugins
        ? await registryClient.getBundledPlugins().catch(() => null)
        : null;
    const regByName = new Map<S, PluginRegistryEntryV1>();
    for (const p of bundledReg?.plugins ?? []) {
      regByName.set(p.name, p);
    }
    for (const p of fetched.data?.plugins ?? []) {
      regByName.set(p.name, p);
    }
    const cssOf = (name: S): S | undefined => getLoadedPluginCssEntry(pluginHost, name);

    const enrichInstalled = async (base: {
      name: S;
      version: S;
      description: S;
      enabled: boolean;
      uiEntry?: S;
      cssEntry?: S;
      seededByDefault?: boolean;
    }): Promise<PR> => {
      const regEntry = regByName.get(base.name);
      const isBundled =
        isBundledPluginSlug(base.name, bundledPluginSlugs) || regEntry?.bundled === true;
      const isCore = corePluginSlugs.has(base.name);
      const liveManifest = pluginHost?.getPlugin(base.name);
      const effective = isBundled
        ? null
        : await resolveEffectivePluginDir(base.name, {
            pluginsDir: resolvedPluginsDir,
            dataDir: deps.dataDir,
            bundledSlugs: bundledPluginSlugs,
          });
      const theme =
        liveManifest?.extensions["com.usethermite"].theme ??
        effective?.manifest.extensions["com.usethermite"].theme;
      const bundledVersion = isBundled
        ? (bundledManifestsByName.get(base.name)?.version ?? liveManifest?.version ?? base.version)
        : effective?.bundledManifest?.version;
      const overlayVersion = isBundled ? undefined : effective?.overlayManifest?.version;

      const localVer = effective?.manifest.version;
      const localHasNewer = Boolean(
        !isBundled && !isCore && localVer && isVersionNewer(localVer, base.version),
      );
      const localSource: PluginUpdateSource = effective?.source === "overlay" ? "local" : "bundled";
      const remoteEligible =
        !isBundled && !isCore && (registrySource === "remote" || registrySource === "cache");
      const remoteVer = remoteEligible ? regEntry?.version : undefined;
      const remoteHasNewer = Boolean(remoteVer && isVersionNewer(remoteVer, base.version));

      let latestVersion: S | undefined;
      let updateAvailable = false;
      let updateSource: PluginUpdateSource = "none";
      if (isBundled || isCore) {
        latestVersion = base.version;
        updateAvailable = false;
        updateSource = "none";
      } else if (
        localHasNewer &&
        localVer &&
        (!remoteHasNewer || !remoteVer || compareSemver(localVer, remoteVer) >= 0)
      ) {
        latestVersion = localVer;
        updateAvailable = true;
        updateSource = localSource;
      } else if (remoteHasNewer && remoteVer) {
        latestVersion = remoteVer;
        updateAvailable = true;
        updateSource = "remote";
      } else {
        latestVersion = remoteVer ?? localVer ?? regEntry?.version ?? base.version;
        updateAvailable = false;
        updateSource = "none";
      }

      const minThermite =
        (updateAvailable && updateSource === "remote" ? regEntry?.minThermite : undefined) ??
        (updateAvailable
          ? effective?.manifest.extensions["com.usethermite"].minThermite
          : undefined) ??
        liveManifest?.extensions["com.usethermite"].minThermite ??
        effective?.manifest.extensions["com.usethermite"].minThermite ??
        regEntry?.minThermite;
      const compatible = isMinThermiteCompatible(minThermite, controlVersion);

      return {
        name: base.name,
        version: base.version,
        description: base.description,
        enabled: base.enabled,
        ...(base.uiEntry ? { uiEntry: base.uiEntry } : {}),
        ...(base.cssEntry ? { cssEntry: base.cssEntry } : {}),
        ...(theme ? { theme } : {}),
        ...(base.seededByDefault ? { seededByDefault: true } : {}),
        core: isCore,
        bundled: isBundled,
        ...(regEntry?.tier ? { tier: regEntry.tier } : {}),
        ...(bundledVersion ? { bundledVersion } : {}),
        ...(overlayVersion ? { overlayVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        updateAvailable,
        updateSource,
        ...(regEntry?.updateSummary ? { updateSummary: regEntry.updateSummary } : {}),
        ...(regEntry?.changelogUrl ? { changelogUrl: regEntry.changelogUrl } : {}),
        registrySource,
        ...(minThermite ? { minThermite } : {}),
        compatible,
        restartRecommended: restartRecommendedPlugins.has(base.name),
      };
    };

    const byName = new Map<S, PR>();
    for (const r of rows) {
      const uiEntry = r.enabled ? pluginUiEntryOf(r.name, r.version) : undefined;
      const cssEntry = r.enabled ? cssOf(r.name) : undefined;
      byName.set(
        r.name,
        await enrichInstalled({
          ...r,
          ...(uiEntry ? { uiEntry } : {}),
          ...(cssEntry ? { cssEntry } : {}),
          ...(seeded.has(r.name) ? { seededByDefault: true } : {}),
        }),
      );
    }
    if (pluginHost) {
      for (const ep of pluginHost.routes.values()) {
        if (byName.has(ep.pluginName)) continue;
        const m = pluginHost.getPlugin(ep.pluginName);
        const uiEntry = m ? pluginUiEntryOf(m.name, m.version) : undefined;
        const cssEntry = m ? cssOf(m.name) : undefined;
        if (!m || (!uiEntry && !cssEntry)) continue;
        byName.set(
          m.name,
          await enrichInstalled({
            name: m.name,
            version: m.version,
            description: m.description,
            enabled: true,
            ...(uiEntry ? { uiEntry } : {}),
            ...(cssEntry ? { cssEntry } : {}),
            ...(seeded.has(m.name) ? { seededByDefault: true } : {}),
          }),
        );
      }
    }

    const available: Array<{
      name: S;
      version: S;
      description: S;
      source: S;
      installed: boolean;
      theme?: ThemeMeta;
      seededByDefault?: boolean;
      bundled?: boolean;
      core?: boolean;
      tier?: PluginTier;
      installable?: boolean;
      category?: S;
      minThermite?: S;
      compatible?: boolean;
    }> = [];
    const candidateDiskSlugs = new Set<S>();
    for (const dir of [resolvedPluginsDir, resolvePluginOverlayRoot(deps.dataDir)]) {
      if (!dir) continue;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !PLUGIN_SLUG_STRICT_RE.test(entry.name)) continue;
        if (byName.has(entry.name) || isBundledPluginSlug(entry.name, bundledPluginSlugs)) continue;
        candidateDiskSlugs.add(entry.name);
      }
    }
    for (const slug of candidateDiskSlugs) {
      const effective = await resolveEffectivePluginDir(slug, {
        pluginsDir: resolvedPluginsDir,
        dataDir: deps.dataDir,
        bundledSlugs: bundledPluginSlugs,
      });
      if (!effective) continue;
      const manifest = effective.manifest;
      const ext = manifest.extensions["com.usethermite"];
      const regEntry = regByName.get(manifest.name);
      const category = ext.category ?? regEntry?.category;
      const minThermite = ext.minThermite;
      available.push({
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        source: manifest.name,
        installed: false,
        bundled: false,
        core: false,
        ...(regEntry?.tier ? { tier: regEntry.tier } : {}),
        installable: true,
        ...(category ? { category } : {}),
        minThermite,
        compatible: isMinThermiteCompatible(minThermite, controlVersion),
        ...(ext.theme ? { theme: ext.theme } : {}),
        ...(seeded.has(manifest.name) ? { seededByDefault: true } : {}),
      });
    }
    const seenAvail = new Set(available.map((a) => a.name));
    for (const manifest of deps.bundledPluginManifests ?? []) {
      if (byName.has(manifest.name) || seenAvail.has(manifest.name)) continue;
      const ext = manifest.extensions["com.usethermite"];
      const regEntry = regByName.get(manifest.name);
      const category = ext.category ?? regEntry?.category;
      const minThermite = ext.minThermite;
      available.push({
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        source: manifest.name,
        installed: false,
        bundled: true,
        core: corePluginSlugs.has(manifest.name),
        ...(regEntry?.tier ? { tier: regEntry.tier } : {}),
        installable: true,
        ...(category ? { category } : {}),
        minThermite,
        compatible: isMinThermiteCompatible(minThermite, controlVersion),
        ...(ext.theme ? { theme: ext.theme } : {}),
        ...(seeded.has(manifest.name) ? { seededByDefault: true } : {}),
      });
      seenAvail.add(manifest.name);
    }
    for (const regEntry of regByName.values()) {
      if (regEntry.tier !== "pro" && regEntry.tier !== "enterprise") continue;
      if (byName.has(regEntry.name) || seenAvail.has(regEntry.name)) continue;
      available.push({
        name: regEntry.name,
        version: regEntry.version,
        description: regEntry.description,
        source: regEntry.name,
        installed: false,
        bundled: false,
        core: false,
        tier: regEntry.tier,
        installable: regEntry.installable ?? false,
        ...(regEntry.category ? { category: regEntry.category } : {}),
        minThermite: regEntry.minThermite,
        compatible: isMinThermiteCompatible(regEntry.minThermite, controlVersion),
      });
      seenAvail.add(regEntry.name);
    }
    const tierOrder = (tier?: PluginTier): number =>
      tier === "pro" ? 1 : tier === "enterprise" ? 2 : 0;
    available.sort((a, b) => tierOrder(a.tier) - tierOrder(b.tier) || a.name.localeCompare(b.name));
    return {
      plugins: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
      available,
      offlineMode: regSettings.offlineMode,
      registrySource,
      checkedAt,
      ...(stale ? { stale: true } : {}),
      ...(warning ? { warning } : {}),
    };
  };
  const evalRunPolicy = (
    grant: PolicyGrant,
    actor: ActorRef,
    callerKind: PrincipalKind | InternalPrincipalKind | undefined,
    capability: CoreCapability,
    run: M.RunState,
    nowMs: number,
  ) =>
    evaluatePolicy(
      grant,
      {
        capability,
        principalId: actor.principalId,
        ...(callerKind ? { callerKind } : {}),
        runId: run.runId,
        campaignId: run.campaignId,
      },
      nowMs,
    );
  const resolveRunCampaign = async (run: M.RunState) => {
    const [row] =
      await q`SELECT name,mode,yaml,repo_url FROM thermite_campaigns WHERE campaign_id=${run.campaignId}`;
    const hasSnapshot = run.campaignYaml !== undefined;
    if (!hasSnapshot && !row) {
      fail("NOT_FOUND", `Campaign "${run.campaignId}" not found.`);
    }
    const source: "run_snapshot" | "campaign_template" = hasSnapshot
      ? "run_snapshot"
      : "campaign_template";
    const yaml = hasSnapshot ? (run.campaignYaml ?? "") : str(row?.yaml ?? "");
    const revision = hasSnapshot ? (run.campaignRevision ?? 0) : 0;
    const judgeEpoch = run.judgeEpoch ?? 1;
    let rawObj: Record<S, unknown> = {};
    try {
      rawObj = parseSimpleYaml(yaml);
    } catch {
      rawObj = {};
    }
    const parsed = parseCampaignYaml(yaml);
    const yamlSha256 = sha256Hex(yaml);
    const judgeContractDigest =
      run.judgeContractDigest ??
      (parsed.manifest ? computeJudgeDigest(parsed.manifest, rawObj) : `sha256:${yamlSha256}`);
    const rowRepoUrl = row?.repo_url == null ? null : str(row.repo_url);
    const repoUrl = rowRepoUrl || parsed.manifest?.repo || null;
    const campaignName =
      (revision > 0 && parsed.manifest?.name) ||
      (row ? str(row.name ?? "") : "") ||
      parsed.manifest?.name ||
      run.campaignId;
    return {
      source,
      yaml,
      yamlSha256,
      revision,
      judgeEpoch,
      judgeContractDigest,
      repoUrl,
      campaignName,
      rawObj,
      parsed,
    };
  };
  const buildTelemetryScope = (
    grant: PolicyGrant,
    nowMs: number,
    callerKind?: PrincipalKind | InternalPrincipalKind,
    viaWebPairing?: boolean,
  ): TelemetryScopeContext =>
    buildTelemetryScopeContext(grant, st().runs, nowMs, callerKind, viaWebPairing);
  const requireScopedRun = (
    curState: M.ControlState,
    runId: S,
    grant: PolicyGrant,
    actor: ActorRef,
    callerKind: PrincipalKind | InternalPrincipalKind | undefined,
    nowMs: number,
  ): M.RunState => {
    const scopeCtx = buildTelemetryScope(grant, nowMs, callerKind);
    const run = curState.runs[runId];
    if (!run) {
      if (!scopeCtx.unrestricted) {
        return fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
      }
      return fail("NOT_FOUND", `Run "${runId}" not found.`);
    }
    const dec = evalRunPolicy(grant, actor, callerKind, "runs:read", run, nowMs);
    if (!dec.ok) return fail(dec.code, dec.reason);
    return run;
  };
  const assertScopedRunAccess = (
    grant: PolicyGrant,
    actor: ActorRef,
    callerKind: PrincipalKind | InternalPrincipalKind | undefined,
    runId: S,
    nowMs: number,
  ): void => {
    const run = st().runs[runId];
    if (run) {
      const dec = evalRunPolicy(grant, actor, callerKind, "runs:read", run, nowMs);
      if (!dec.ok) fail(dec.code, dec.reason);
      return;
    }
    const dec = evaluatePolicy(
      grant,
      {
        capability: "runs:read",
        principalId: actor.principalId,
        ...(callerKind ? { callerKind } : {}),
        runId,
      },
      nowMs,
    );
    if (!dec.ok) fail(dec.code, dec.reason);
  };
  const poolRoleLabel = (role: M.ResourcePoolRole): S =>
    M.isLanePoolRole(role) ? `lane:${role.laneId}` : role;
  const validateCpuPoolsAcrossTargets = (opts: {
    curState: M.ControlState;
    mode: M.RunMode;
    device: S;
    resources?: M.ResourceAllocation;
    matched?: readonly M.MachineState[];
    machineIds?: readonly S[];
    machineNames?: ReadonlyMap<S, S>;
  }): { errors: S[]; warnings: S[] } => {
    const modeReqs = modeReqsFor(opts.mode);
    if (modeReqs.devicePolicy === "none") return { errors: [], warnings: [] };
    const pools = opts.resources?.pools ?? [];
    const allocs = M.getMachineAllocations(opts.resources);
    const targetMap = new Map<S, M.MachineState>();
    const addTarget = (m: M.MachineState | undefined) => {
      if (m && !targetMap.has(m.machineId)) targetMap.set(m.machineId, m);
    };
    for (const pool of pools) {
      if (pool.machineId) addTarget(opts.curState.machines[pool.machineId]);
    }
    for (const alloc of allocs) {
      addTarget(opts.curState.machines[alloc.machineId]);
    }
    const hasUnscopedPools =
      pools.length === 0 ? allocs.length === 0 : pools.some((p) => !p.machineId);
    if (hasUnscopedPools) {
      if (opts.matched) {
        for (const m of opts.matched) addTarget(m);
      } else {
        const online = filt(opts.curState.machines, (m) => m.status === "online");
        const scoped = opts.machineIds
          ? online.filter((m) => opts.machineIds?.includes(m.machineId))
          : online;
        for (const m of scoped) {
          if (devMatches(m, opts.device)) addTarget(m);
        }
      }
      if (targetMap.size === 0 && opts.machineIds?.length) {
        for (const mid of opts.machineIds) {
          const m = opts.curState.machines[mid];
          if (m && devMatches(m, opts.device)) addTarget(m);
        }
      }
    }
    const hasCpuJudgePool =
      !M.isGpuDevicePool(opts.device) ||
      pools.some(
        (p) =>
          (p.role === "judge" || p.role === "shared") &&
          p.gpuShare === 0 &&
          !(p.devices?.length || p.deviceIds?.length),
      );
    const outErrors: S[] = [];
    const outWarnings: S[] = [];
    for (const m of targetMap.values()) {
      const mName = opts.machineNames?.get(m.machineId);
      const machineArg = mName ? { ...m, name: mName } : m;
      const poolsForMachine = hasCpuJudgePool
        ? pools
        : pools.filter(
            (p) =>
              (!p.machineId || p.machineId === m.machineId) &&
              (p.cpuSet !== undefined ||
                p.cpuCoreClass === "p_core" ||
                p.cpuCoreClass === "e_core" ||
                p.cpuSmtPolicy === "one_thread_per_core"),
          );
      if (!hasCpuJudgePool && poolsForMachine.length === 0) continue;
      const cpuRes = M.validateMachineCpuPools(poolsForMachine, machineArg, { mode: opts.mode });
      for (const e of cpuRes.errors) if (!outErrors.includes(e)) outErrors.push(e);
      for (const w of cpuRes.warnings) if (!outWarnings.includes(w)) outWarnings.push(w);
    }
    return { errors: outErrors, warnings: outWarnings };
  };
  const buildDryRunPoolCheck = (
    manifest: CampaignManifest | undefined,
    curState: M.ControlState,
    matched: readonly M.MachineState[],
    modeRequirements: M.ModeRuntimeRequirements,
    warnings: S[],
    errors: S[],
    machineIds?: readonly S[],
    machineNames?: ReadonlyMap<S, S>,
  ) => {
    if (!manifest) return undefined;
    const pools = manifest.resources?.pools ?? [];
    const parallelism = manifest.parallelism;
    if (modeRequirements.devicePolicy === "none" && pools.length === 0 && !parallelism) {
      return undefined;
    }
    const allMachines = Object.values(curState.machines);
    const timingGuard = M.checkHillClimbJudgeTimingGuard({
      mode: manifest.mode,
      pools: pools.length ? pools : undefined,
      parallelism,
      machines: allMachines,
    });
    const sharedContentionWarnings = M.checkSharedExclusivePoolContentionWarnings({
      mode: manifest.mode,
      pools: pools.length ? pools : undefined,
      parallelism,
      machines: matched.length ? matched : allMachines,
      devicePool: manifest.device,
    });
    const cpuValidation = validateCpuPoolsAcrossTargets({
      curState,
      mode: manifest.mode,
      device: manifest.device,
      resources: manifest.resources,
      matched,
      machineIds,
      machineNames,
    });
    const poolErrors: S[] = [...timingGuard.errors];
    const poolWarnings: S[] = [...timingGuard.warnings];
    for (const w of timingGuard.warnings) if (!warnings.includes(w)) warnings.push(w);
    for (const e of timingGuard.errors) if (!errors.includes(e)) errors.push(e);
    for (const w of sharedContentionWarnings) {
      if (!poolWarnings.includes(w)) poolWarnings.push(w);
      if (!warnings.includes(w)) warnings.push(w);
    }
    for (const w of cpuValidation.warnings) {
      if (!poolWarnings.includes(w)) poolWarnings.push(w);
      if (!warnings.includes(w)) warnings.push(w);
    }
    for (const e of cpuValidation.errors) {
      if (!poolErrors.includes(e)) poolErrors.push(e);
      if (!errors.includes(e)) errors.push(e);
    }

    const poolEntries: Array<{
      poolId: S;
      role: S;
      machineId?: S;
      effectiveSlots: number;
      uncappedSlots: number;
      cappedByRunnerLimit?: boolean;
      bottleneck?: S;
      errors?: S[];
      warnings?: S[];
    }> = [];
    let totalWorkerSlots = 0;
    let totalJudgeSlots = 0;

    if (pools.length > 0) {
      for (const pool of pools) {
        const machine = pool.machineId ? curState.machines[pool.machineId] : matched[0];
        const demand =
          pool.role === "judge"
            ? (parallelism?.judgeDemand ?? parallelism?.experimentDemand)
            : (parallelism?.workerDemand ?? parallelism?.experimentDemand);
        const slotRes = M.computePoolSlots({
          pool,
          machine,
          demand,
          devicePool: manifest.device,
        });
        for (const e of slotRes.errors) {
          if (!poolErrors.includes(e)) poolErrors.push(e);
          if (!errors.includes(e)) errors.push(e);
        }
        for (const w of slotRes.warnings) {
          if (!poolWarnings.includes(w)) poolWarnings.push(w);
          if (!warnings.includes(w)) warnings.push(w);
        }
        if (pool.role === "judge") {
          totalJudgeSlots += slotRes.effectiveSlots;
        } else if (pool.role === "shared") {
          totalWorkerSlots += slotRes.effectiveSlots;
          totalJudgeSlots += slotRes.effectiveSlots;
        } else {
          totalWorkerSlots += slotRes.effectiveSlots;
        }
        poolEntries.push({
          poolId: pool.poolId,
          role: poolRoleLabel(pool.role),
          ...(slotRes.machineId ? { machineId: slotRes.machineId } : {}),
          effectiveSlots: slotRes.effectiveSlots,
          uncappedSlots: slotRes.uncappedSlots,
          ...(slotRes.cappedByRunnerLimit ? { cappedByRunnerLimit: true } : {}),
          ...(slotRes.bottleneck ? { bottleneck: slotRes.bottleneck } : {}),
          ...(slotRes.errors.length ? { errors: [...slotRes.errors] } : {}),
          ...(slotRes.warnings.length ? { warnings: [...slotRes.warnings] } : {}),
        });
      }
    } else if (matched.length > 0) {
      const workerDemand = parallelism?.workerDemand ?? parallelism?.experimentDemand;
      const judgeDemand = parallelism?.judgeDemand ?? parallelism?.experimentDemand;
      for (const m of matched) {
        const synthPool: M.ResourcePoolEntry = {
          poolId: `shared:${m.machineId}`,
          role: "shared",
          machineId: m.machineId,
          ...(manifest.resources?.cpuCores !== undefined
            ? { cpuCores: manifest.resources.cpuCores }
            : {}),
          ...(manifest.resources?.memoryMb !== undefined
            ? { memoryMb: manifest.resources.memoryMb }
            : {}),
          ...(manifest.resources?.gpuCount !== undefined
            ? { gpuShare: manifest.resources.gpuCount }
            : {}),
          ...(manifest.resources?.gpuMemoryMb !== undefined
            ? { gpuMemoryMb: manifest.resources.gpuMemoryMb }
            : {}),
        };
        const wRes = M.computePoolSlots({
          pool: synthPool,
          machine: m,
          demand: workerDemand,
          devicePool: manifest.device,
        });
        const jRes = M.computePoolSlots({
          pool: synthPool,
          machine: m,
          demand: judgeDemand,
          devicePool: manifest.device,
        });
        totalWorkerSlots += wRes.effectiveSlots;
        totalJudgeSlots += jRes.effectiveSlots;
        for (const w of wRes.warnings) {
          if (!poolWarnings.includes(w)) poolWarnings.push(w);
          if (!warnings.includes(w)) warnings.push(w);
        }
        for (const e of wRes.errors) {
          if (!poolErrors.includes(e)) poolErrors.push(e);
        }
        poolEntries.push({
          poolId: synthPool.poolId,
          role: "shared",
          machineId: m.machineId,
          effectiveSlots: wRes.effectiveSlots,
          uncappedSlots: wRes.uncappedSlots,
          ...(wRes.cappedByRunnerLimit ? { cappedByRunnerLimit: true } : {}),
          ...(wRes.bottleneck ? { bottleneck: wRes.bottleneck } : {}),
          ...(wRes.warnings.length ? { warnings: [...wRes.warnings] } : {}),
        });
      }
    }

    return {
      ok: poolErrors.length === 0 && timingGuard.ok,
      totalWorkerSlots,
      totalJudgeSlots,
      ...(poolEntries.length ? { pools: poolEntries } : {}),
      timingGuardOk: timingGuard.ok,
      ...(poolErrors.length ? { errors: poolErrors } : {}),
      ...(poolWarnings.length ? { warnings: poolWarnings } : {}),
    };
  };
  const buildRunPoolUtilization = (
    run: M.RunState,
    curState: M.ControlState,
    manifest: CampaignManifest | undefined,
  ) => {
    const parallelism = run.config.parallelism ?? manifest?.parallelism;
    const pools = run.config.resources?.pools ?? manifest?.resources?.pools ?? [];
    const devicePool = run.devicePool ?? manifest?.device ?? "cpu";
    const runJobs = Object.values(curState.jobs).filter(
      (j) => j.runId === run.runId && j.status !== "finished",
    );
    const workerJobs = runJobs.filter(
      (j) => j.kind === "worker_preview" || j.executionRole === "worker_preview",
    );
    const judgeJobs = runJobs.filter(
      (j) => j.kind !== "worker_preview" && j.executionRole !== "worker_preview",
    );
    const allOnline = Object.values(curState.machines).filter((m) => m.status === "online");
    const targetMachines = (() => {
      const pinned = M.getMachineAllocations(run.config.resources)
        .map((a) => curState.machines[a.machineId])
        .filter((m): m is M.MachineState => Boolean(m));
      if (pinned.length > 0) return pinned;
      return allOnline.filter((m) => devMatches(m, devicePool));
    })();

    const laneList = Object.values(run.lanes).filter((l) => !M.isNonWorkerLaneId(l.laneId));
    const lanePools = pools.filter((p) => M.isLanePoolRole(p.role));
    const allocCount = M.getMachineAllocations(run.config.resources).length;
    const workerLanes = Math.max(
      1,
      Math.min(
        64,
        parallelism?.workerLanes ??
          (lanePools.length > 0 ? lanePools.length : Math.max(laneList.length, allocCount, 1)),
      ),
    );
    const configuredLanes = laneList.filter((l) => M.isConfiguredWorkerLaneId(run, l.laneId));
    const liveLaneIds = deps.getActiveWorkerLaneIds?.(run.runId);
    const pausedSummary = M.summarizeAllLanesPaused(curState, run, workerLanes);
    let activeWorkerLanes = 0;
    if (run.status === "running" && !pausedSummary.allPaused) {
      const activeIds = new Set<S>();
      for (const l of configuredLanes) {
        if (l.status === "active") activeIds.add(l.laneId);
      }
      if (liveLaneIds) {
        for (const lid of liveLaneIds) {
          if (M.isConfiguredWorkerLaneId(run, lid) && run.lanes[lid]?.status !== "paused") {
            activeIds.add(lid);
          }
        }
      } else if (
        configuredLanes.length === 0 &&
        run.startup?.stage === "ready" &&
        M.hasRunnableWorkerLane(run)
      ) {
        activeWorkerLanes = workerLanes;
      }
      if (activeWorkerLanes === 0) {
        activeWorkerLanes = Math.min(workerLanes, activeIds.size);
      }
    }
    const judgeConcurrency = Math.max(1, parallelism?.judgeConcurrency ?? 1);

    let workerSlotsTotal = 0;
    let judgeSlotsTotal = 0;
    const poolEntries: Array<{
      poolId: S;
      role: S;
      machineId?: S;
      effectiveSlots: number;
      activeJobs: number;
      allocatedMilliShare?: number;
      isolationMode?: M.GpuIsolationMode;
    }> = [];

    if (pools.length > 0) {
      for (const pool of pools) {
        const machine = pool.machineId ? curState.machines[pool.machineId] : targetMachines[0];
        const demand =
          pool.role === "judge"
            ? (parallelism?.judgeDemand ?? parallelism?.experimentDemand)
            : (parallelism?.workerDemand ?? parallelism?.experimentDemand);
        const slotRes = M.computePoolSlots({ pool, machine, demand, devicePool });
        if (pool.role === "judge") {
          judgeSlotsTotal += slotRes.effectiveSlots;
        } else if (pool.role === "shared") {
          workerSlotsTotal += slotRes.effectiveSlots;
          judgeSlotsTotal += slotRes.effectiveSlots;
        } else {
          workerSlotsTotal += slotRes.effectiveSlots;
        }
        const matchingJobs = runJobs.filter((j) => {
          if (j.resourceLease?.poolId) return j.resourceLease.poolId === pool.poolId;
          return pool.machineId ? j.machineId === pool.machineId : false;
        });
        const allocatedMilliShare = matchingJobs.reduce(
          (sum, j) => sum + (j.resourceLease?.gpuMilliShare ?? 0),
          0,
        );
        const isolationMode =
          matchingJobs.find((j) => j.resourceLease?.isolationMode)?.resourceLease?.isolationMode ??
          slotRes.devices[0]?.isolationMode;
        poolEntries.push({
          poolId: pool.poolId,
          role: poolRoleLabel(pool.role),
          ...(slotRes.machineId ? { machineId: slotRes.machineId } : {}),
          effectiveSlots: slotRes.effectiveSlots,
          activeJobs: matchingJobs.length,
          ...(allocatedMilliShare > 0 ? { allocatedMilliShare } : {}),
          ...(isolationMode ? { isolationMode } : {}),
        });
      }
    } else {
      const workerDemand = parallelism?.workerDemand ?? parallelism?.experimentDemand;
      const judgeDemand = parallelism?.judgeDemand ?? parallelism?.experimentDemand;
      for (const m of targetMachines) {
        const synthPool: M.ResourcePoolEntry = {
          poolId: `shared:${m.machineId}`,
          role: "shared",
          machineId: m.machineId,
        };
        const wRes = M.computePoolSlots({
          pool: synthPool,
          machine: m,
          demand: workerDemand,
          devicePool,
        });
        const jRes = M.computePoolSlots({
          pool: synthPool,
          machine: m,
          demand: judgeDemand,
          devicePool,
        });
        workerSlotsTotal += wRes.effectiveSlots;
        judgeSlotsTotal += jRes.effectiveSlots;
        const mJobs = runJobs.filter((j) => j.machineId === m.machineId);
        const allocatedMilliShare = mJobs.reduce(
          (sum, j) => sum + (j.resourceLease?.gpuMilliShare ?? 0),
          0,
        );
        const isolationMode =
          mJobs.find((j) => j.resourceLease?.isolationMode)?.resourceLease?.isolationMode ??
          wRes.devices[0]?.isolationMode;
        poolEntries.push({
          poolId: synthPool.poolId,
          role: "shared",
          machineId: m.machineId,
          effectiveSlots: wRes.effectiveSlots,
          activeJobs: mJobs.length,
          ...(allocatedMilliShare > 0 ? { allocatedMilliShare } : {}),
          ...(isolationMode ? { isolationMode } : {}),
        });
      }
    }

    return {
      workerLanes,
      activeWorkerLanes,
      judgeConcurrency,
      workerSlotsTotal,
      workerSlotsUsed: workerJobs.length,
      judgeSlotsTotal,
      judgeSlotsUsed: judgeJobs.length,
      ...(poolEntries.length ? { pools: poolEntries } : {}),
    };
  };
  const buildDryRunGitCheck = async (
    effectiveRepoUrl: S | undefined,
    gitCredentialId: S | undefined,
    manifest: CampaignManifest | undefined,
    warnings: S[],
    errors: S[],
  ) => {
    const requireRemotePush = manifest?.requireRemotePush === true;
    const hiddenRepoErr = await collectSafeLocalRepoError(
      manifest?.judge?.hidden?.repo?.url,
      "judge.hidden.repo.url",
    );
    if (hiddenRepoErr) {
      if (!errors.includes(hiddenRepoErr)) errors.push(hiddenRepoErr);
      if (!warnings.includes(hiddenRepoErr)) warnings.push(hiddenRepoErr);
    }
    if (!effectiveRepoUrl) {
      const probe = await gitPreflightCache.probe(undefined, null, { requireRemotePush });
      const gitWarnings = [...(probe.warnings ?? [])];
      if (probe.blockedByRequireRemotePush && probe.error && !errors.includes(probe.error)) {
        errors.push(probe.error);
      }
      for (const w of gitWarnings) if (!warnings.includes(w)) warnings.push(w);
      return {
        ok: !probe.blockedByRequireRemotePush && !hiddenRepoErr,
        readable: probe.readable,
        pushable: probe.pushable,
        resolvedGitMode: probe.resolvedGitMode,
        ...(probe.pushCheckMethod ? { pushCheckMethod: probe.pushCheckMethod } : {}),
        clonePath: "/git/runs/<runId>.git",
        summary:
          hiddenRepoErr ??
          probe.detail ??
          "No repository URL configured; Thermite will initialize an internal managed repository.",
        ...(gitWarnings.length ? { warnings: gitWarnings } : {}),
      };
    }
    const validated = validateSafeRepoUrl(effectiveRepoUrl);
    if (!validated.ok) {
      if (!errors.includes(validated.error)) errors.push(validated.error);
      if (!warnings.includes(validated.error)) warnings.push(validated.error);
      return {
        ok: false,
        readable: false,
        pushable: false,
        summary: validated.error,
      };
    }
    const parsed = validated.parsed;
    if (parsed.transport === "local") {
      const localErr = await collectSafeLocalRepoError(effectiveRepoUrl);
      if (localErr) {
        if (!errors.includes(localErr)) errors.push(localErr);
        if (!warnings.includes(localErr)) warnings.push(localErr);
        return {
          ok: false,
          repoUrl: effectiveRepoUrl,
          scheme: "local" as const,
          readable: false,
          pushable: false,
          summary: localErr,
        };
      }
      if (gitCredentialId) {
        const msg = "Git credentials cannot be used with a local repository.";
        return {
          ok: false,
          repoUrl: effectiveRepoUrl,
          scheme: "local" as const,
          readable: false,
          pushable: false,
          summary: msg,
        };
      }
      const probe = await gitPreflightCache.probe(effectiveRepoUrl, null, {
        requireRemotePush,
        allowLoopback: deps.allowLoopbackGit,
        resolveHost: deps.resolveGitHost,
        ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
      });
      const gitWarnings = [...(probe.warnings ?? [])];
      let ok = probe.readable && !probe.blockedByRequireRemotePush;
      if (!ok && probe.error && !errors.includes(probe.error)) errors.push(probe.error);
      let summary = probe.detail ?? "Local repository path (no credentials required).";
      if (ok && manifest?.baseRef) {
        const localGitDir =
          existsSync(join(parsed.repoPath, "HEAD")) && existsSync(join(parsed.repoPath, "objects"))
            ? parsed.repoPath
            : existsSync(join(parsed.repoPath, ".git", "HEAD"))
              ? join(parsed.repoPath, ".git")
              : null;
        const cacheDir = localGitDir
          ? null
          : inspectWorktreeManager.resolveCacheMirrorPath(
              computeMirrorCacheKey(effectiveRepoUrl, null),
            );
        const verifyDir =
          localGitDir ?? (cacheDir && existsSync(join(cacheDir, "HEAD")) ? cacheDir : null);
        if (verifyDir) {
          const resolved = await resolveBareRef(verifyDir, manifest.baseRef, 5_000);
          if (resolved) {
            summary = `${summary} Verified base_ref "${manifest.baseRef}" (${resolved.commitSha.slice(0, 12)}).`;
          } else {
            ok = false;
            const msg = `Base ref "${manifest.baseRef}" was not found in local repository "${effectiveRepoUrl}".`;
            summary = msg;
            if (!errors.includes(msg)) errors.push(msg);
          }
        } else {
          summary = `${summary} base_ref "${manifest.baseRef}" will be verified on mirror sync at launch.`;
        }
      }
      for (const w of gitWarnings) if (!warnings.includes(w)) warnings.push(w);
      return {
        ok: ok && !hiddenRepoErr,
        repoUrl: effectiveRepoUrl,
        scheme: "local" as const,
        readable: probe.readable,
        pushable: probe.pushable,
        resolvedGitMode: probe.resolvedGitMode,
        ...(probe.pushCheckMethod ? { pushCheckMethod: probe.pushCheckMethod } : {}),
        clonePath: "/git/runs/<runId>.git",
        summary: hiddenRepoErr ?? summary,
        ...(gitWarnings.length ? { warnings: gitWarnings } : {}),
      };
    }
    const match = deps.gitCredentialStore
      ? await deps.gitCredentialStore.matchSummary(effectiveRepoUrl, gitCredentialId ?? null)
      : gitCredentialId
        ? { matched: null, error: `Git credential "${gitCredentialId}" was not found.` }
        : { matched: null };
    if (match.error) {
      return {
        ok: false,
        repoUrl: effectiveRepoUrl,
        scheme: parsed.transport,
        readable: false,
        pushable: false,
        summary: match.error,
      };
    }
    const [gitSetRow] = await q`SELECT value FROM thermite_settings WHERE section = 'git'`;
    const liveGit = gitSetRow ? jp<{ mode?: S; remote?: S }>(gitSetRow.value) : null;
    const manifestOnChamp = manifest?.git?.onChampion;
    const effectiveOnChampion =
      manifestOnChamp && manifestOnChamp !== "none"
        ? manifestOnChamp
        : liveGit?.mode && liveGit.mode !== "none"
          ? liveGit.mode
          : "none";
    const gitWarnings: S[] = [];
    if (match.matched) {
      if (effectiveOnChampion === "pr" && match.matched.kind === "ssh_key") {
        const httpsEquiv = `https://${parsed.host}/${parsed.repoPath}.git`;
        const patMatch = deps.gitCredentialStore
          ? await deps.gitCredentialStore.matchSummary(httpsEquiv, null)
          : { matched: null };
        if (patMatch.matched?.kind !== "https_pat") {
          gitWarnings.push(
            `Champion sync mode "pr" requires an HTTPS PAT for forge PR/MR API calls; matched credential "${match.matched.name}" is an SSH key only.`,
          );
        }
      }
    } else {
      if (parsed.transport === "ssh") {
        gitWarnings.push(
          `No SSH key credential matches host "${parsed.host}". Add or generate an SSH deploy key in Setup › Git & Sync.`,
        );
      }
      if (
        effectiveOnChampion === "push" ||
        effectiveOnChampion === "pr" ||
        effectiveOnChampion === "tag"
      ) {
        gitWarnings.push(
          `Champion sync mode "${effectiveOnChampion}" has no matching Git credential for "${parsed.host}". Configure one in Setup › Git & Sync.`,
        );
      }
    }
    let authCtx = null;
    if (deps.gitCredentialStore) {
      try {
        authCtx = await deps.gitCredentialStore.resolveAuth(
          effectiveRepoUrl,
          gitCredentialId ?? null,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!errors.includes(msg)) errors.push(msg);
        return {
          ok: false,
          repoUrl: effectiveRepoUrl,
          scheme: parsed.transport,
          readable: false,
          pushable: false,
          summary: msg,
          ...(gitWarnings.length ? { warnings: gitWarnings } : {}),
        };
      }
    }
    let probe: Awaited<ReturnType<GitPreflightCache["probe"]>>;
    try {
      probe = await gitPreflightCache.probe(effectiveRepoUrl, authCtx, {
        credentialId: match.matched?.id ?? gitCredentialId ?? null,
        requireRemotePush,
        allowLoopback: deps.allowLoopbackGit,
        resolveHost: deps.resolveGitHost,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!errors.includes(msg)) errors.push(msg);
      if (!warnings.includes(msg)) warnings.push(msg);
      return {
        ok: false,
        repoUrl: effectiveRepoUrl,
        scheme: parsed.transport,
        readable: false,
        pushable: false,
        summary: msg,
        ...(gitWarnings.length ? { warnings: gitWarnings } : {}),
      };
    }
    for (const w of probe.warnings ?? []) {
      if (!gitWarnings.includes(w)) gitWarnings.push(w);
    }
    const ok = probe.readable && !probe.blockedByRequireRemotePush && !hiddenRepoErr;
    if (!ok && probe.error && !errors.includes(probe.error)) {
      errors.push(probe.error);
    }
    const matchedCredential = match.matched
      ? {
          id: match.matched.id,
          name: match.matched.name,
          kind: match.matched.kind,
          host: match.matched.host,
          pathPrefix: match.matched.pathPrefix,
        }
      : undefined;
    const baseSummary = match.matched
      ? (() => {
          const kindLabel = match.matched.kind === "https_pat" ? "HTTPS PAT" : "SSH key";
          const scope = match.matched.pathPrefix
            ? `${match.matched.host}/${match.matched.pathPrefix}`
            : match.matched.host;
          return `Matched ${kindLabel} "${match.matched.name}" (${scope}).`;
        })()
      : parsed.transport === "ssh"
        ? `No SSH credential matched for ${parsed.host}.`
        : `No Git credential matched for ${parsed.host} (public access only).`;
    let summary = ok ? baseSummary : (probe.error ?? probe.detail ?? baseSummary);
    if (ok && manifest?.baseRef) {
      const credCandidates = [
        match.matched?.id ?? gitCredentialId ?? null,
        ...(gitCredentialId ? [] : [null]),
      ];
      let cachedDir: S | null = null;
      for (const credId of new Set(credCandidates)) {
        const candidate = inspectWorktreeManager.resolveCacheMirrorPath(
          computeMirrorCacheKey(effectiveRepoUrl, credId),
        );
        if (existsSync(join(candidate, "HEAD"))) {
          cachedDir = candidate;
          break;
        }
      }
      if (cachedDir) {
        const resolved = await resolveBareRef(cachedDir, manifest.baseRef, 5_000);
        if (resolved) {
          summary = `${summary} Verified base_ref "${manifest.baseRef}" in cache (${resolved.commitSha.slice(0, 12)}).`;
        } else {
          const warn = `base_ref "${manifest.baseRef}" not found in local mirror cache yet — will fetch and verify fail-closed at launch.`;
          if (!gitWarnings.includes(warn)) gitWarnings.push(warn);
          summary = `${summary} ${warn}`;
        }
      } else {
        summary = `${summary} base_ref "${manifest.baseRef}" will be verified on mirror sync at launch.`;
      }
    }
    for (const w of gitWarnings) if (!warnings.includes(w)) warnings.push(w);
    return {
      ok,
      repoUrl: effectiveRepoUrl,
      scheme: parsed.transport,
      readable: probe.readable,
      pushable: probe.pushable,
      resolvedGitMode: probe.resolvedGitMode,
      ...(probe.pushCheckMethod ? { pushCheckMethod: probe.pushCheckMethod } : {}),
      clonePath: "/git/runs/<runId>.git",
      ...(matchedCredential ? { matchedCredential } : {}),
      summary,
      ...(gitWarnings.length ? { warnings: gitWarnings } : {}),
    };
  };
  let door!: DoorExecutor;
  const handlers: CoreActionHandlers = {
    "campaigns.list": ({ includeYaml }, { grant, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const listOpts = includeYaml !== undefined ? { includeYaml } : undefined;
      if (scopeCtx.unrestricted) return RD.listCampaigns(q, undefined, listOpts);
      const allowedCampaigns = resolveEffectiveCampaignScope(grant) ?? [];
      return RD.listCampaigns(q, allowedCampaigns, listOpts);
    },
    "campaigns.validate": async ({ yaml, repoUrl }) => {
      const parsed = parseCampaignYaml(yaml);
      const modeRequirements = modeReqsFor(parsed.mode);
      const errors = [...parsed.errors];
      const cleanRepoUrl = trimOpt(repoUrl);
      for (const [candidate, label] of [
        [cleanRepoUrl, undefined],
        [parsed.manifest?.repo, "repo"],
        [parsed.manifest?.judge?.hidden?.repo?.url, "judge.hidden.repo.url"],
      ] as const) {
        const err = await collectSafeLocalRepoError(candidate, label);
        if (err && !errors.includes(err)) errors.push(err);
      }
      if (parsed.manifest?.runtime !== undefined && !modeRequirements.supportsRuntimeConfig) {
        errors.push(
          `Mode "${parsed.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
        );
      }
      const adv = parsed.manifest
        ? collectManifestAdvisories(parsed.manifest)
        : { warnings: [], runtimeWarnings: [] };
      const runtimeWarnings = [
        ...(parsed.manifest ? validateManifestRuntimeWarnings(parsed.manifest) : []),
        ...adv.runtimeWarnings,
      ];
      const warnings = [...parsed.warnings];
      for (const w of adv.warnings) if (!warnings.includes(w)) warnings.push(w);
      return {
        valid: parsed.valid && errors.length === 0,
        errors,
        warnings,
        modeRequirements,
        ...(runtimeWarnings.length ? { runtimeWarnings } : {}),
      };
    },
    "campaigns.dry_run": async ({ yaml, machineIds: ids, repoUrl, gitCredentialId }) => {
      const p = parseCampaignYaml(yaml);
      const modePlugin = pluginHost?.campaigns.get(p.mode);
      const modeRequirements = modeReqsFor(p.mode);
      const dev = p.manifest?.device ?? "cpu";
      const curState = st();
      const on = filt(curState.machines, (m) => m.status === "online");
      const scoped = ids ? on.filter((m) => ids.includes(m.machineId)) : on;
      const matched =
        modeRequirements.devicePolicy === "none" ? [] : scoped.filter((m) => devMatches(m, dev));
      const matchedMachines = matched.map((m) => m.machineId);
      const ram = matched
        .flatMap((m) => m.devices)
        .find((d) => M.deviceMatchesPool(d, dev) && d.memoryBytes)?.memoryBytes;
      const lim = computeHostProportionalLimits({
        runnerRamBytes: ram,
        overrides: p.manifest?.limits,
      });
      const errors: S[] = [...p.errors];
      if (p.manifest?.runtime !== undefined && !modeRequirements.supportsRuntimeConfig) {
        errors.push(
          `Mode "${p.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
        );
      }
      const effectiveRepoUrl = trimOpt(repoUrl) ?? trimOpt(p.manifest?.repo);
      const localDfText =
        p.manifest?.runtime?.dockerfile && !p.manifest.runtime.dockerfileInline
          ? await readLocalRepoDockerfileText(effectiveRepoUrl, p.manifest.runtime.dockerfile)
          : undefined;
      const adv = p.manifest
        ? collectManifestAdvisories(p.manifest, localDfText)
        : { warnings: [], runtimeWarnings: [] };
      const runtimeWarnings = [
        ...(p.manifest ? validateManifestRuntimeWarnings(p.manifest) : []),
        ...adv.runtimeWarnings,
      ];
      if (
        p.valid &&
        modeRequirements.devicePolicy !== "none" &&
        matched.length > 0 &&
        matched.every((m) => !M.isContainerIsolatedMachine(m))
      ) {
        runtimeWarnings.push(
          "All matched machines run wall-host (app-level isolation without container boundaries); hidden judge inputs are refused by default unless allowHostHiddenInputs is enabled on the runner.",
        );
      }
      const warnings = [
        ...p.warnings,
        ...p.errors,
        ...(p.valid && modeRequirements.devicePolicy !== "none" && !matched.length
          ? [`No online machines match device "${dev}".`]
          : []),
      ];
      for (const w of adv.warnings) if (!warnings.includes(w)) warnings.push(w);
      const hwSummary = formatMachineResourcesSummary(matched);
      const reqRes = p.manifest?.resources;
      const allocs = M.getMachineAllocations(reqRes);
      const effectiveMemMb = allocs[0]?.memoryMb ?? reqRes?.memoryMb ?? lim.memoryMb;
      if (p.valid && modeRequirements.devicePolicy !== "none") {
        if (allocs.length > 0) {
          const pv = validateRunComputeAllocation(curState, p.mode, dev, reqRes, undefined, {
            checkHeadroom: false,
            modeRequirements,
          });
          for (const e of pv.errors) if (!errors.includes(e)) errors.push(e);
        } else if (ids?.length) {
          const synRes: M.ResourceAllocation = {
            machines: ids.map((machineId) => ({
              machineId,
              ...(reqRes?.cpuCores !== undefined ? { cpuCores: reqRes.cpuCores } : {}),
              ...(reqRes?.memoryMb !== undefined ? { memoryMb: reqRes.memoryMb } : {}),
              ...(reqRes?.gpuCount !== undefined ? { gpuCount: reqRes.gpuCount } : {}),
              ...(reqRes?.gpuMemoryMb !== undefined ? { gpuMemoryMb: reqRes.gpuMemoryMb } : {}),
            })),
          };
          const pv = validateRunComputeAllocation(curState, p.mode, dev, synRes, undefined, {
            checkHeadroom: false,
            modeRequirements,
          });
          for (const e of pv.errors) if (!errors.includes(e)) errors.push(e);
        } else {
          const pv = M.validateComputePoolMatch({
            mode: p.mode,
            device: dev,
            machines: Object.values(curState.machines),
            modeRequirements,
            resources:
              M.isGpuDevicePool(dev) && reqRes?.gpuCount === 0 ? { gpuCount: 0 } : undefined,
          });
          for (const e of pv.errors) if (!errors.includes(e)) errors.push(e);
        }
      }
      if (p.valid && matched.length > 0) {
        if (reqRes) {
          const reqDesc = formatRequestedResources(reqRes);
          if (allocs.length > 0) {
            for (const alloc of allocs) {
              const pinned = matched.find((m) => m.machineId === alloc.machineId);
              if (!pinned) {
                warnings.push(
                  `Pinned runner "${alloc.machineId}" is not among matched online "${dev}" machines.`,
                );
              } else if (!machineMatchesResources(pinned, dev, alloc)) {
                const avail = formatMachineResourcesSummary([pinned]) || "no capacity reported";
                warnings.push(
                  `Pinned runner "${alloc.machineId}" does not satisfy requested resources (${reqDesc}); available: ${avail}.`,
                );
              } else {
                const headroom = machineHasRemainingHeadroom(pinned, curState, alloc);
                if (!headroom.ok) {
                  const remText = formatRemainingResourcesSummary(headroom.remaining) || "none";
                  warnings.push(
                    `Not enough free compute on pinned runner "${alloc.machineId}" for requested resources (${reqDesc}) (remaining: ${remText}). Close another run, reduce requested resources, or add another machine.`,
                  );
                }
              }
            }
          } else {
            const physicallyMatching = matched.filter((m) =>
              machineMatchesResources(m, dev, reqRes),
            );
            if (physicallyMatching.length === 0) {
              const availList = matched
                .slice(0, 4)
                .map(
                  (m) =>
                    `${m.machineId} (${formatMachineResourcesSummary([m]) || "no capacity reported"})`,
                )
                .join("; ");
              warnings.push(
                `No matched online "${dev}" runner satisfies requested resources (${reqDesc}). Available runners: ${availList}.`,
              );
            } else {
              const withHeadroom = physicallyMatching.filter(
                (m) => machineHasRemainingHeadroom(m, curState, reqRes).ok,
              );
              if (withHeadroom.length === 0) {
                const remList = physicallyMatching
                  .slice(0, 4)
                  .map((m) => {
                    const rem = computeRemainingResources(m, curState);
                    return `${m.machineId} (${formatRemainingResourcesSummary(rem) || "no capacity reported"})`;
                  })
                  .join("; ");
                warnings.push(
                  `Not enough free compute on matching runners for requested resources (${reqDesc}) (remaining: ${remList}). Close another run, reduce requested resources, or add another machine.`,
                );
              }
            }
          }
        } else {
          const rems = matched.map((m) => ({
            m,
            rem: computeRemainingResources(m, curState),
          }));
          const allBusy = rems.every(({ rem }) => rem.reserved.runCount > 0);
          const anyConstrained =
            allBusy &&
            rems.every(
              ({ rem }) =>
                (rem.total.ramMb > 0 && rem.memoryMb < effectiveMemMb) ||
                (rem.total.cpuCores > 0 && rem.cpuCores <= 0),
            );
          if (anyConstrained) {
            const remList = rems
              .slice(0, 4)
              .map(
                ({ m, rem }) =>
                  `${m.machineId} (${formatRemainingResourcesSummary(rem) || "no capacity reported"})`,
              )
              .join("; ");
            warnings.push(
              `Remaining unallocated compute on matched runners is constrained by open runs (remaining: ${remList}; estimated limit: ${effectiveMemMb} MiB).`,
            );
          }
        }
      }
      const needsMachineNames =
        p.valid &&
        p.manifest &&
        modeRequirements.devicePolicy !== "none" &&
        (matched.length > 0 ||
          allocs.length > 0 ||
          (p.manifest.resources?.pools?.some((pool) => Boolean(pool.machineId)) ?? false) ||
          Boolean(ids?.length));
      const machineNames = needsMachineNames ? await loadMachineNames() : new Map<S, S>();
      const readiness =
        p.valid && p.manifest
          ? evaluateRuntimeReadiness(p.manifest, matched, machineNames, modeRequirements)
          : undefined;
      for (const issue of readiness?.issues ?? []) {
        if (!warnings.includes(issue)) warnings.push(issue);
      }
      const modelCheck = p.valid ? await buildDryRunModelCheck(p.manifest, warnings) : undefined;
      const poolCheck = p.valid
        ? buildDryRunPoolCheck(
            p.manifest,
            curState,
            matched,
            modeRequirements,
            warnings,
            errors,
            ids,
            machineNames,
          )
        : undefined;
      const gitCheck = await buildDryRunGitCheck(
        effectiveRepoUrl,
        trimOpt(gitCredentialId),
        p.manifest,
        warnings,
        errors,
      );
      const hwPart = hwSummary ? `; ${hwSummary}` : "";
      const boot =
        p.valid && p.manifest
          ? explainTeacherBootstrap(p.manifest, modePlugin)
          : { willBootstrap: false, reasons: [] };
      const bootPart = boot.willBootstrap ? " — Teacher bootstrap from objective" : "";
      const planSummary = `${p.mode} on ${dev}${bootPart} (${matchedMachines.length} machines${hwPart}; limits: ${effectiveMemMb} MiB / ${Math.round(lim.timeoutMs / 1000)}s)`;
      const valid = p.valid && errors.length === 0;
      return {
        valid,
        mode: p.mode,
        matchedMachines,
        planSummary,
        warnings,
        willBootstrap: boot.willBootstrap,
        ...(boot.reasons.length ? { bootstrapReasons: boot.reasons } : {}),
        ...(errors.length > 0 ? { errors } : {}),
        ...(modelCheck ? { modelCheck } : {}),
        ...(gitCheck ? { gitCheck } : {}),
        ...(poolCheck ? { poolCheck } : {}),
        modeRequirements,
        ...(runtimeWarnings.length ? { runtimeWarnings } : {}),
        ...(readiness ? { readiness } : {}),
      };
    },
    "campaigns.inspect_repo": async ({
      repoUrl,
      gitCredentialId,
      ref,
      paths,
      maxFiles,
      maxBytesPerFile,
    }) => {
      const cleanRepoUrl = repoUrl.trim();
      const validated = validateSafeRepoUrl(cleanRepoUrl);
      if (!validated.ok) throw new ThermiteError("VALIDATION_ERROR", validated.error);
      const parsed = validated.parsed;

      const cleanGitCredId = trimOpt(gitCredentialId);
      let resolvedCredId: S | null = null;
      if (parsed.transport === "local") {
        await assertSafeLocalGitPath(cleanRepoUrl, { dataDir: effectiveDataDir });
        check(
          !cleanGitCredId,
          "VALIDATION_ERROR",
          "Git credentials cannot be used with a local repository.",
        );
      } else if (cleanGitCredId) {
        const cred = deps.gitCredentialStore
          ? await deps.gitCredentialStore.getSummary(cleanGitCredId)
          : null;
        if (!cred) {
          const [row] = await q`
            SELECT id FROM thermite_git_credentials WHERE id = ${cleanGitCredId}
          `;
          check(row, "NOT_FOUND", `Git credential "${cleanGitCredId}" not found.`);
        }
        if (deps.gitCredentialStore) {
          const match = await deps.gitCredentialStore.matchSummary(cleanRepoUrl, cleanGitCredId);
          check(!match.error, "VALIDATION_ERROR", match.error ?? "Git credential mismatch.");
          resolvedCredId = match.matched?.id ?? cleanGitCredId;
        } else {
          resolvedCredId = cleanGitCredId;
        }
      } else if (deps.gitCredentialStore) {
        const match = await deps.gitCredentialStore.matchSummary(cleanRepoUrl, null);
        if (match.error) fail("VALIDATION_ERROR", match.error);
        resolvedCredId = match.matched?.id ?? null;
      }

      const regSettings = await loadRegistriesSettings();
      return inspectWorktreeManager.inspectRepositoryTreeAndFiles({
        repoUrl: cleanRepoUrl,
        gitCredentialId: resolvedCredId,
        ref: trimOpt(ref),
        paths,
        maxFiles,
        maxBytesPerFile,
        offlineMode: regSettings.offlineMode,
        allowLoopback: deps.allowLoopbackGit,
        resolveHost: deps.resolveGitHost,
      });
    },
    "campaigns.create": async (
      { name, yaml, repoUrl, gitCredentialId, readableCollectionIds, draftId },
      { nowMs, actor, grant, auth },
    ) => {
      const p = parseCampaignYaml(yaml);
      check(p.valid, "VALIDATION_ERROR", p.errors.join(" "));
      const cleanRepoUrl = trimOpt(repoUrl);
      await assertSafeLocalRepoUrl(cleanRepoUrl);
      await assertSafeLocalRepoUrl(p.manifest?.repo, "repo");
      await assertSafeLocalRepoUrl(p.manifest?.judge?.hidden?.repo?.url, "judge.hidden.repo.url");
      const cleanGitCredId = trimOpt(gitCredentialId);
      if (cleanGitCredId) {
        const cred = deps.gitCredentialStore
          ? await deps.gitCredentialStore.getSummary(cleanGitCredId)
          : null;
        if (!cred) {
          const [row] = await q`
            SELECT id FROM thermite_git_credentials WHERE id = ${cleanGitCredId}
          `;
          check(row, "NOT_FOUND", `Git credential "${cleanGitCredId}" not found.`);
        }
        const targetRepo = cleanRepoUrl ?? trimOpt(p.manifest?.repo);
        if (targetRepo && deps.gitCredentialStore) {
          const matched = await deps.gitCredentialStore.matchSummary(targetRepo, cleanGitCredId);
          check(!matched.error, "VALIDATION_ERROR", matched.error ?? "Git credential mismatch.");
        }
      }
      const dev = p.manifest?.device ?? "cpu";
      assertComputePool(st(), p.mode, dev, p.manifest?.resources, {
        checkHeadroomOnAttached: false,
      });
      const mfReadable = p.manifest?.knowledge?.readableCollections ?? [];
      const verifiedReadable = await verifyReadableCollectionIds(
        [...mfReadable, ...(readableCollectionIds ?? [])],
        grant,
        auth,
      );
      const [campaignId, createdAt] = [rnd("cmp"), iso(nowMs)];
      const cleanDraftId = trimOpt(draftId);
      const ownerPrincipalId = resolveDraftOwnerPrincipalId(auth, actor.principalId);
      const insertAndMark = async (tx: PluginSql) => {
        await tx`INSERT INTO thermite_campaigns (campaign_id,name,mode,yaml,repo_url,git_credential_id,created_at) VALUES (${campaignId},${name},${p.mode},${yaml},${cleanRepoUrl ?? null},${cleanGitCredId ?? null},${createdAt})`;
        if (cleanDraftId) {
          await markCampaignDraftLaunched(tx, {
            ownerPrincipalId,
            draftId: cleanDraftId,
            launchedCampaignId: campaignId,
            nowMs,
          });
        }
      };
      await (q.begin ? q.begin(insertAndMark) : insertAndMark(q));
      const col = await ensureCampaignCollection(campaignId, name);
      for (const targetId of verifiedReadable) {
        if (targetId === col.collectionId) continue;
        await kb.grantCollection(col.collectionId, targetId, actor.principalId);
      }
      return { campaignId, name, mode: p.mode, createdAt, collectionId: col.collectionId };
    },
    "campaigns.drafts_list": async ({ limit, includeLaunched }, { actor, auth }) => {
      const ownerPrincipalId = resolveDraftOwnerPrincipalId(auth, actor.principalId);
      const drafts = await listCampaignDrafts(q, {
        ownerPrincipalId,
        ...(limit !== undefined ? { limit } : {}),
        ...(includeLaunched !== undefined ? { includeLaunched } : {}),
      });
      return { drafts };
    },
    "campaigns.drafts_get": async ({ draftId }, { actor, auth }) => {
      const ownerPrincipalId = resolveDraftOwnerPrincipalId(auth, actor.principalId);
      const draft = await getCampaignDraft(q, { ownerPrincipalId, draftId });
      return { draft };
    },
    "campaigns.drafts_save": async (input, { actor, auth, nowMs }) => {
      const ownerPrincipalId = resolveDraftOwnerPrincipalId(auth, actor.principalId);
      const draft = await saveCampaignDraft(q, { ownerPrincipalId, input, nowMs });
      return { draft };
    },
    "campaigns.drafts_delete": async ({ draftId }, { actor, auth }) => {
      const ownerPrincipalId = resolveDraftOwnerPrincipalId(auth, actor.principalId);
      return deleteCampaignDraft(q, { ownerPrincipalId, draftId });
    },
    "events.list": ({ runId, type, sinceSeq, limit }, { grant, actor, nowMs, auth }) => {
      const hasScope = Boolean(grant.scope?.runIds || grant.scope?.campaignIds);
      if (hasScope) {
        if (!runId) {
          const dec = evaluatePolicy(
            grant,
            {
              capability: "runs:read",
              principalId: actor.principalId,
              ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
            },
            nowMs,
          );
          if (!dec.ok) fail(dec.code, dec.reason);
        } else {
          assertScopedRunAccess(grant, actor, auth.callerKind, runId, nowMs);
        }
      }
      return RD.listEvents(q, {
        runId,
        type,
        sinceSeq: sinceSeq !== undefined ? str(sinceSeq) : undefined,
        limit: limit !== undefined ? str(limit) : undefined,
        allowedRunIds: grant.scope?.runIds,
        allowedCampaignIds: grant.scope?.campaignIds,
        runsById: st().runs,
      });
    },
    "logs.query": async (input, { grant, actor, nowMs, auth, viaWebPairing }) => {
      const scopeCtx = buildTelemetryScope(
        grant,
        nowMs,
        auth.callerKind,
        Boolean(viaWebPairing || auth.viaWebPairing),
      );
      if (!scopeCtx.unrestricted && input.runId) {
        assertScopedRunAccess(grant, actor, auth.callerKind, input.runId, nowMs);
      }
      return telemetry.queryLogs(input, scopeCtx);
    },
    "logs.facets": async (input, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      if (!scopeCtx.unrestricted && input.runId) {
        assertScopedRunAccess(grant, actor, auth.callerKind, input.runId, nowMs);
      }
      return telemetry.queryFacets(input, scopeCtx);
    },
    "logs.context": async (input, { grant, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const res = await telemetry.getLogContext(input, scopeCtx);
      if (res.status === "forbidden") {
        return fail("FORBIDDEN", `Log entry "${input.entryId}" is outside grant scope.`);
      }
      if (res.status === "not_found") {
        if (!scopeCtx.unrestricted) {
          return fail("FORBIDDEN", `Log entry "${input.entryId}" is outside grant scope.`);
        }
        return fail("NOT_FOUND", `Log entry "${input.entryId}" not found.`);
      }
      return res.data;
    },
    "llm_requests.list": async (input, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      if (!scopeCtx.unrestricted && input.runId) {
        assertScopedRunAccess(grant, actor, auth.callerKind, input.runId, nowMs);
      }
      return telemetry.listLlmRequests(input, scopeCtx);
    },
    "llm_requests.get": async ({ requestId }, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const res = await telemetry.getLlmRequest(requestId, scopeCtx);
      if (res.status === "forbidden") {
        return fail("FORBIDDEN", `LLM request "${requestId}" is outside grant scope.`);
      }
      if (res.status === "not_found") {
        if (!scopeCtx.unrestricted) {
          return fail("FORBIDDEN", `LLM request "${requestId}" is outside grant scope.`);
        }
        return fail("NOT_FOUND", `LLM request "${requestId}" not found.`);
      }
      if (!scopeCtx.unrestricted) {
        assertScopedRunAccess(grant, actor, auth.callerKind, res.data.runId, nowMs);
      }
      return res.data;
    },
    "runs.list": async (
      { campaignId: c, status: s, mode, q: qText, archived, limit, includeCost },
      { grant, actor, auth, nowMs },
    ) => {
      const curState = st();
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      if (!scopeCtx.unrestricted && c) {
        assertRequestedScopeAllowed(scopeCtx, { campaignIds: [c] }, curState.runs);
      }
      const matched = filt(
        curState.runs,
        (r) =>
          (!c || r.campaignId === c) &&
          (!s || r.status === s) &&
          (!mode || r.mode === mode) &&
          (archived === undefined || (r.archivedAt !== undefined) === archived) &&
          (scopeCtx.unrestricted ||
            evalRunPolicy(grant, actor, auth.callerKind, "runs:read", r, nowMs).ok),
      );
      if (matched.length === 0) {
        return { runs: [] };
      }
      const matchedRunIds = matched.map((r) => r.runId);
      const matchedCampaignIds = c ? [c] : [...new Set(matched.map((r) => r.campaignId))];
      const [campaigns] = await Promise.all([
        loadCampaignMeta(matchedCampaignIds),
        hydrateRunCreatedAt(matchedRunIds, curState),
      ]);
      const qNorm = qText?.trim().toLowerCase() ?? "";
      const indexed = matched
        .map((r, idx) => ({ r, idx }))
        .filter(({ r }) => {
          if (!qNorm) return true;
          if (r.runId.toLowerCase().includes(qNorm)) return true;
          if (r.campaignId.toLowerCase().includes(qNorm)) return true;
          const name = resolveRunCampaignName(r, campaigns);
          return name ? name.toLowerCase().includes(qNorm) : false;
        });
      const createdMs = (run: M.RunState): number => {
        if (typeof run.createdAt === "number" && Number.isFinite(run.createdAt)) {
          return run.createdAt;
        }
        const raw = runAt.get(run.runId);
        if (!raw) return 0;
        const ts = Date.parse(raw);
        return Number.isFinite(ts) ? ts : 0;
      };
      indexed.sort(
        (a, b) =>
          createdMs(b.r) - createdMs(a.r) || b.idx - a.idx || b.r.runId.localeCompare(a.r.runId),
      );
      const runs = indexed.slice(0, limit ?? 1e9).map((x) => x.r);
      if (runs.length === 0) {
        return { runs: [] };
      }
      const shouldIncludeCost = includeCost !== false;
      const pricingSettings = shouldIncludeCost
        ? await loadPricingSettings()
        : DEFAULT_PRICING_SETTINGS;
      const modelSubCost = pricingSettings.modelSubscriptionCostWithApiPricing;
      const runIds = runs.map((r) => r.runId);
      const researchRunIds = runs.filter((r) => r.mode === "research").map((r) => r.runId);
      const [machineNames, providersById, kbResCounts] = await Promise.all([
        loadMachineNames(),
        loadProvidersById(),
        researchRunIds.length > 0
          ? q<{ run_id: S; cnt: number }>`
              SELECT run_id, COUNT(*)::int AS cnt
              FROM kb_items
              WHERE run_id = ANY(${researchRunIds}::text[])
                AND slot = 'records'
                AND kind = 'source'
              GROUP BY run_id
            `.catch(() => [])
          : Promise.resolve([]),
      ]);
      const effectiveCostByRunId = shouldIncludeCost
        ? await loadEffectiveRunCostByRunId(runIds, modelSubCost, curState, providersById)
        : undefined;
      const kbResearchArchivedCountByRunId = new Map<S, number>(
        kbResCounts.map((row) => [String(row.run_id), Number(row.cnt) || 0]),
      );
      const pluginProg = await Prog.resolvePluginProgressMap(
        runs,
        curState,
        (r) => effManifest(r, campaigns),
        pluginHost,
      );
      const baseCtx = {
        curState,
        campaigns,
        machineNames,
        providersById,
        ...(effectiveCostByRunId ? { effectiveCostByRunId } : {}),
        ...(shouldIncludeCost ? {} : { skipCostRollup: true }),
        modelSubscriptionCostWithApiPricing: modelSubCost,
        pluginProgressResolved: true,
        kbResearchArchivedCountByRunId,
      };
      return {
        runs: runs.map((r) => toRun(r, { ...baseCtx, pluginProgress: pluginProg.get(r.runId) })),
      };
    },
    "runs.get": async ({ runId, view }, { grant, actor, auth, nowMs }) => {
      const curState = st();
      const stateIdx = getControlStateIndex(curState);
      const r = requireScopedRun(curState, runId, grant, actor, auth.callerKind, nowMs);
      const pricingSettings = await loadPricingSettings();
      const modelSubCost = pricingSettings.modelSubscriptionCostWithApiPricing;
      const [campaigns, machineNames, providersById, kbRows] = await Promise.all([
        loadCampaignMeta(r.campaignId),
        loadMachineNames(),
        loadProvidersById(),
        r.mode === "research"
          ? q`SELECT id,kind,ref,title,meta FROM kb_items WHERE run_id=${runId} AND slot='records' AND kind IN ('source','doc') ORDER BY (CASE WHEN kind='doc' THEN 0 ELSE 1 END), id DESC LIMIT 220`
          : Promise.resolve([]),
        hydrateRunCreatedAt([runId], curState),
      ]);
      const effectiveCostByRunId = await loadEffectiveRunCostByRunId(
        [runId],
        modelSubCost,
        curState,
        providersById,
      );
      const activeJobByLane = new Map<S, S>();
      for (const j of stateIdx.jobsByRun.get(runId) ?? EMPTY_JOBS_LIST) {
        if (j.laneId && (j.status === "running" || j.status === "cancelling"))
          activeJobByLane.set(j.laneId, j.jobId);
      }
      const effMf = effManifest(r, campaigns);
      const liveResearchSources =
        r.mode === "research"
          ? (deps.getResearchSources?.(runId, r.judgeEpoch ?? 1) ?? undefined)
          : undefined;
      const detailProg = await Prog.buildRunDetailProgress({
        run: r,
        state: curState,
        manifest: effMf,
        kbRows,
        ...(liveResearchSources ? { liveResearchSources } : {}),
        pluginHost,
      });
      const openWorkerBlockedNeeds = (stateIdx.openNeedsByRun.get(runId) ?? EMPTY_NEEDS_LIST)
        .filter((n) => n.kind === "worker_blocked" && n.advisory !== true)
        .sort((a, b) => a.openedAt - b.openedAt || a.needId.localeCompare(b.needId));
      const runPools = r.config.resources?.pools ?? effMf?.resources?.pools ?? [];
      const judgePool =
        runPools.find((p) => p.role === "judge") ?? runPools.find((p) => p.role === "shared");
      const fallbackJudgeLabel = (() => {
        if (judgePool?.deviceIds?.length) return judgePool.deviceIds.join(",");
        if (judgePool?.machineId)
          return machineNames.get(judgePool.machineId) ?? judgePool.machineId;
        const allocs = M.getMachineAllocations(r.config.resources);
        if (allocs.length === 1 && allocs[0]?.deviceIds?.length) {
          return allocs[0].deviceIds.join(",");
        }
        return undefined;
      })();
      const primaryEnabled = Prog.hasPrimaryMetric(r.mode, effMf);
      const fallbackMetricUnit = primaryEnabled ? inferMetricUnit(effMf?.score?.metric) : undefined;
      const fallbackMetricDirection = primaryEnabled ? effMf?.score?.direction : undefined;
      const lanes = Object.values(r.lanes)
        .filter((l) => M.isConfiguredWorkerLaneId(r, l.laneId))
        .map((l) => {
          const activeJobId = activeJobByLane.get(l.laneId);
          const activeJob = activeJobId ? curState.jobs[activeJobId] : undefined;
          const hasActiveJudgeJob = Boolean(
            activeJob &&
              activeJob.kind !== "worker_preview" &&
              activeJob.executionRole !== "worker_preview",
          );
          const laneBlockedNeeds = openWorkerBlockedNeeds.filter(
            (n) => (n.scope.laneId ?? n.blocker?.laneId) === l.laneId,
          );
          const blockedNeed =
            (l.activeGoalId
              ? laneBlockedNeeds.find(
                  (n) => (n.scope.goalId ?? n.blocker?.goalId) === l.activeGoalId,
                )
              : undefined) ?? laneBlockedNeeds[0];
          const blockedGoalId = blockedNeed
            ? (blockedNeed.scope.goalId ?? blockedNeed.blocker?.goalId)
            : undefined;
          const blockedReason = blockedNeed
            ? blockedNeed.summary.trim() ||
              (blockedNeed.blocker
                ? `Blocked (${blockedNeed.blocker.category}): ${blockedNeed.blocker.evidence}`
                : undefined)
            : undefined;
          const workingPhase = l.workingPhase ?? (blockedNeed ? ("blocked" as const) : undefined);
          const hasLabBench = Boolean(
            workingPhase ||
              l.activeGoalId ||
              l.activeIdeaId ||
              l.lastPreview ||
              l.wipTreeHash ||
              l.wipCommitRef ||
              l.wipTurns !== undefined ||
              l.shelvedCount !== undefined ||
              l.recentShelved?.length ||
              blockedNeed,
          );
          const judgeDeviceLabel =
            l.judgeDeviceLabel ?? (hasLabBench ? fallbackJudgeLabel : undefined);
          const lastPreview = l.lastPreview
            ? (() => {
                const lp = l.lastPreview;
                const matchesWorktree = !l.wipTreeHash || l.wipTreeHash === lp.treeHash;
                const metricUnit = lp.metricUnit ?? fallbackMetricUnit;
                const metricDirection = lp.metricDirection ?? fallbackMetricDirection;
                const judgeLabel = lp.judgeLabel ?? l.judgeDeviceLabel ?? fallbackJudgeLabel;
                const targetGoalForCheck =
                  lp.targetGoalId ??
                  (r.mode === "goal"
                    ? (l.activeGoalId ?? lp.failedGoalIds?.[0] ?? lp.passedGoalIds?.[0])
                    : undefined);
                const targetGoalOk = targetGoalForCheck
                  ? lp.failedGoalIds?.includes(targetGoalForCheck)
                    ? false
                    : lp.passedGoalIds?.includes(targetGoalForCheck)
                      ? true
                      : lp.outcome === "ok"
                  : lp.outcome === "ok";
                const previewAllChecksOk =
                  lp.outcome === "ok" &&
                  lp.buildPassed !== false &&
                  lp.checkPassed !== false &&
                  lp.guardsOk !== false &&
                  (r.mode !== "goal" || targetGoalOk);
                const judgeUntouched =
                  lp.judgeUntouched ??
                  !(
                    hasActiveJudgeJob ||
                    ((workingPhase === "ready" || workingPhase === "awaiting_verdict") &&
                      matchesWorktree &&
                      previewAllChecksOk)
                  );
                return {
                  treeHash: lp.treeHash,
                  commitRef: lp.commitRef,
                  outcome: lp.outcome,
                  matchesWorktree,
                  ...(lp.buildPassed !== undefined ? { buildPassed: lp.buildPassed } : {}),
                  ...(lp.checkPassed !== undefined ? { checkPassed: lp.checkPassed } : {}),
                  ...(lp.passedGoalIds !== undefined
                    ? { passedGoalIds: [...lp.passedGoalIds.slice(0, 64)] }
                    : {}),
                  ...(lp.failedGoalIds !== undefined
                    ? { failedGoalIds: [...lp.failedGoalIds.slice(0, 64)] }
                    : {}),
                  ...(lp.targetGoalId !== undefined ? { targetGoalId: lp.targetGoalId } : {}),
                  ...(lp.targetIdeaId !== undefined ? { targetIdeaId: lp.targetIdeaId } : {}),
                  ...(lp.checksPassed !== undefined
                    ? { checksPassed: Math.max(0, Math.trunc(lp.checksPassed)) }
                    : {}),
                  ...(lp.checksTotal !== undefined
                    ? { checksTotal: Math.max(0, Math.trunc(lp.checksTotal)) }
                    : {}),
                  ...(finNum(lp.primary) !== undefined ? { primary: lp.primary } : {}),
                  ...(finNum(lp.baselinePrimary) !== undefined
                    ? { baselinePrimary: lp.baselinePrimary }
                    : {}),
                  ...(finNum(lp.relativeDeltaPct) !== undefined
                    ? { relativeDeltaPct: lp.relativeDeltaPct }
                    : {}),
                  ...(lp.baselineCaveat !== undefined ? { baselineCaveat: lp.baselineCaveat } : {}),
                  ...(lp.guardsOk !== undefined ? { guardsOk: lp.guardsOk } : {}),
                  ...(metricUnit !== undefined ? { metricUnit } : {}),
                  ...(metricDirection !== undefined ? { metricDirection } : {}),
                  ...(lp.caseName !== undefined ? { caseName: lp.caseName } : {}),
                  ...(lp.machineId !== undefined ? { machineId: lp.machineId } : {}),
                  ...(lp.deviceLabel !== undefined ? { deviceLabel: lp.deviceLabel } : {}),
                  ...(judgeLabel !== undefined ? { judgeLabel } : {}),
                  judgeUntouched,
                  ...(lp.errorHash !== undefined ? { errorHash: lp.errorHash } : {}),
                  ...(lp.error !== undefined ? { error: lp.error } : {}),
                  ...(lp.failedStepId !== undefined ? { failedStepId: lp.failedStepId } : {}),
                  at: Math.max(0, Math.trunc(lp.at)),
                };
              })()
            : undefined;
          const recentShelved = l.recentShelved?.length
            ? l.recentShelved.slice(-M.MAX_LANE_RECENT_SHELVED).map((item) => ({
                seq: Math.max(0, Math.trunc(item.seq)),
                ref: item.ref,
                reason: item.reason,
                ...(finNum(item.primary) !== undefined ? { primary: item.primary } : {}),
                ...(finNum(item.baselinePrimary) !== undefined
                  ? { baselinePrimary: item.baselinePrimary }
                  : {}),
                ...(finNum(item.relativeDeltaPct) !== undefined
                  ? { relativeDeltaPct: item.relativeDeltaPct }
                  : {}),
                ...(item.metricSummary !== undefined ? { metricSummary: item.metricSummary } : {}),
                ...(item.deviceLabel !== undefined ? { deviceLabel: item.deviceLabel } : {}),
                at: Math.max(0, Math.trunc(item.at)),
              }))
            : undefined;
          return {
            laneId: l.laneId,
            status: l.status,
            ...(l.pauseReason !== undefined ? { pauseReason: l.pauseReason } : {}),
            ...(l.sessionGen != null ? { sessionGen: Math.max(0, Math.trunc(l.sessionGen)) } : {}),
            ...(activeJobId ? { activeJobId } : {}),
            ...(workingPhase !== undefined ? { workingPhase } : {}),
            ...(l.activeGoalId !== undefined ? { activeGoalId: l.activeGoalId } : {}),
            ...(l.activeGoalCompeting !== undefined
              ? { activeGoalCompeting: l.activeGoalCompeting }
              : {}),
            ...(l.activeIdeaId !== undefined ? { activeIdeaId: l.activeIdeaId } : {}),
            ...(l.workerDeviceLabel !== undefined
              ? { workerDeviceLabel: l.workerDeviceLabel }
              : {}),
            ...(judgeDeviceLabel !== undefined ? { judgeDeviceLabel } : {}),
            ...(l.wipCommitRef !== undefined ? { wipCommitRef: l.wipCommitRef } : {}),
            ...(l.wipTreeHash !== undefined ? { wipTreeHash: l.wipTreeHash } : {}),
            ...(l.wipSummary !== undefined ? { wipSummary: l.wipSummary } : {}),
            ...(l.wipTurns !== undefined ? { wipTurns: Math.max(0, Math.trunc(l.wipTurns)) } : {}),
            ...(lastPreview !== undefined ? { lastPreview } : {}),
            ...(l.noSubmitTurns !== undefined
              ? { noSubmitTurns: Math.max(0, Math.trunc(l.noSubmitTurns)) }
              : {}),
            ...(l.shelvedCount !== undefined
              ? { shelvedCount: Math.max(0, Math.trunc(l.shelvedCount)) }
              : {}),
            ...(recentShelved !== undefined ? { recentShelved } : {}),
            ...(blockedNeed ? { blockedNeedId: blockedNeed.needId } : {}),
            ...(blockedGoalId !== undefined ? { blockedGoalId } : {}),
            ...(blockedReason !== undefined ? { blockedReason } : {}),
          };
        });
      const directives = RD.listVisibleDirectives(r, nowMs);
      const gs = r.lastGitSync;
      const gitSync = gs
        ? {
            attemptId: gs.attemptId,
            ok: gs.ok,
            ...(gs.ref !== undefined ? { ref: gs.ref } : {}),
            ...(gs.prUrl !== undefined ? { prUrl: gs.prUrl } : {}),
            ...(gs.error !== undefined ? { error: gs.error } : {}),
            syncedAt: Math.max(0, Math.trunc(gs.syncedAt)),
          }
        : undefined;
      const rawActiveRev = deps.getActiveCampaignRevision?.(runId);
      const activeCampaignRevision =
        typeof rawActiveRev === "number" && Number.isInteger(rawActiveRev) && rawActiveRev >= 0
          ? rawActiveRev
          : undefined;
      const teacherIntervalMs = M.resolveBreakerConfig(r.config).teacherIntervalMs;
      const queuedIdeasCount = stateIdx.queuedIdeasCountByRun.get(runId) ?? 0;
      const poolUtilization = buildRunPoolUtilization(r, curState, effMf);
      const gitPreflight = r.gitPreflight
        ? (() => {
            const { warnings: pfWarnings, ...pfRest } = r.gitPreflight;
            return {
              ...pfRest,
              ...(pfWarnings ? { warnings: [...pfWarnings] } : {}),
            };
          })()
        : undefined;
      const isSummaryView = view === "summary";
      const outConfig: Record<S, unknown> = (() => {
        if (!isSummaryView || !r.config.kb?.briefing) return { ...r.config };
        const { briefing: _omitBriefing, ...kbRest } = r.config.kb;
        return { ...r.config, kb: kbRest };
      })();
      const outRuntime = (() => {
        if (!effMf?.runtime) return undefined;
        if (!isSummaryView || effMf.runtime.dockerfileInline === undefined) return effMf.runtime;
        const { dockerfileInline: _omitInline, ...rtRest } = effMf.runtime;
        return rtRest;
      })();
      return {
        ...toRun(r, {
          curState,
          campaigns,
          machineNames,
          providersById,
          effectiveCostByRunId,
          modelSubscriptionCostWithApiPricing: modelSubCost,
          pluginProgress: detailProg.campaignProgress,
          pluginProgressResolved: true,
          detailProgress: detailProg,
          ...(detailProg.research
            ? {
                kbResearchArchivedCountByRunId: new Map([
                  [runId, detailProg.research.evidence.sourcesArchived],
                ]),
              }
            : {}),
        }),
        config: outConfig,
        ...(r.championAttemptId !== undefined ? { championAttemptId: r.championAttemptId } : {}),
        infraCrashStreak: Math.max(0, Math.trunc(r.infraCrashStreak)),
        lanes,
        directives,
        ...(gitSync ? { gitSync } : {}),
        ...detailProg,
        ...(outRuntime ? { runtime: outRuntime } : {}),
        ...(effMf?.extensions ? { extensions: effMf.extensions } : {}),
        modeRequirements: modeReqsFor(r.mode),
        ...(activeCampaignRevision !== undefined ? { activeCampaignRevision } : {}),
        ...(teacherIntervalMs > 0 ? { teacherIntervalMs } : {}),
        ...(r.teacherLastStartedAt !== undefined
          ? { teacherLastStartedAt: r.teacherLastStartedAt }
          : {}),
        ...(r.teacherRun ? { teacherRun: { ...r.teacherRun } } : {}),
        queuedIdeasCount,
        ...(r.gitMode !== undefined ? { gitMode: r.gitMode } : {}),
        ...(gitPreflight ? { gitPreflight } : {}),
        poolUtilization,
        ...(r.researchProgressClock
          ? { researchProgressClock: { ...r.researchProgressClock } }
          : {}),
        ...(r.handoffRef !== undefined ? { handoffRef: r.handoffRef } : {}),
        ...(r.parentRunId !== undefined ? { parentRunId: r.parentRunId } : {}),
        ...(r.workflowGroupId !== undefined ? { workflowGroupId: r.workflowGroupId } : {}),
        ...(r.researchQuestions?.length
          ? { researchQuestions: r.researchQuestions.map((qItem) => ({ ...qItem })) }
          : {}),
        ...(r.consecutiveFailedAttempts !== undefined
          ? { consecutiveFailedAttempts: Math.max(0, Math.trunc(r.consecutiveFailedAttempts)) }
          : {}),
      };
    },
    "runs.start": async (
      {
        campaignId,
        live,
        resources,
        parallelism,
        models,
        configOverrides,
        readableCollectionIds,
        briefingItemIds,
        briefingText,
        ownRunOnly,
        parentRunId,
        parentHandoffRef,
        workflowGroupId,
        requireRemotePush,
        draftId,
      },
      { nowMs, grant, actor, auth },
    ) => {
      const [cmp] =
        await q`SELECT name,mode,yaml,repo_url,git_credential_id FROM thermite_campaigns WHERE campaign_id=${campaignId}`;
      const row = must(cmp, `Campaign "${campaignId}" not found.`);
      const mode = row.mode as M.RunMode;
      const cmpName = str(row.name ?? "");
      const initialYaml = str(row.yaml ?? "");
      const parsed = parseCampaignYaml(initialYaml);
      let initialRaw: Record<S, unknown> = {};
      try {
        initialRaw = parseSimpleYaml(initialYaml);
      } catch {
        initialRaw = {};
      }
      if (Object.hasOwn(initialRaw, "baseRef") || Object.hasOwn(initialRaw, "base_ref")) {
        const rawBaseRef = Object.hasOwn(initialRaw, "baseRef")
          ? initialRaw.baseRef
          : initialRaw.base_ref;
        check(
          typeof rawBaseRef === "string" && isValidGitBaseRef(rawBaseRef),
          "VALIDATION_ERROR",
          `Invalid base_ref ${JSON.stringify(rawBaseRef)}. Use a valid Git branch, tag, or commit SHA.`,
        );
      }
      const ov = configOverrides as Partial<M.RunConfig> | undefined;
      const ovRes = sanitizeResources(ov?.resources);
      const topRes = sanitizeResources(resources);
      const mergedRes =
        ovRes || topRes ? ({ ...ovRes, ...topRes } as M.ResourceAllocation) : undefined;
      const ovPar = sanitizeParallelism(ov?.parallelism);
      const topPar = sanitizeParallelism(parallelism);
      const {
        resources: _dropRes,
        parallelism: _dropPar,
        models: ovModels,
        goalWipRepairLimit: rawOvWip,
        ...ovRestBase
      } = (ov ?? {}) as Partial<M.RunConfig> & { goalWipRepairLimit?: unknown };
      let validatedOvWip: number | undefined;
      if (rawOvWip !== undefined && rawOvWip !== null) {
        check(
          typeof rawOvWip === "number" &&
            Number.isInteger(rawOvWip) &&
            rawOvWip >= 0 &&
            rawOvWip <= 100,
          "VALIDATION_ERROR",
          "goalWipRepairLimit must be an integer between 0 and 100.",
        );
        validatedOvWip = rawOvWip;
      }
      const ovRest: Partial<M.RunConfig> = {
        ...ovRestBase,
        ...(validatedOvWip !== undefined ? { goalWipRepairLimit: validatedOvWip } : {}),
      };
      const mf = parsed.manifest;
      const mergedPar =
        mf?.parallelism || ovPar || topPar
          ? ({
              ...(mf?.parallelism ?? {}),
              ...(ovPar ?? {}),
              ...(topPar ?? {}),
            } as M.RunParallelismConfig)
          : undefined;
      let mergedModels: M.RunModelConfig | undefined =
        mf?.model || mf?.models
          ? M.patchRunModelConfig(mf.model ? { default: mf.model } : undefined, mf.models ?? {})
          : undefined;
      if (ovModels) mergedModels = M.patchRunModelConfig(mergedModels, ovModels);
      if (models) mergedModels = M.patchRunModelConfig(mergedModels, models);
      const ps = await loadProviders();
      if (ps) {
        if (mergedModels)
          mergedModels = validateModelsPatch(mergedModels, ps.byId) as M.RunModelConfig;
        const def = mergedModels?.default;
        const prov = pickProvider(ps.enabled, ps.wsDef, def);
        if (prov) {
          const [modelId, effort] = [
            def?.modelId ?? defaultModelOf(prov),
            def?.effort ?? asEffort(prov.config.defaultEffort),
          ];
          mergedModels = {
            ...(mergedModels ?? {}),
            default: {
              providerId: prov.id,
              providerKind: prov.kind,
              ...(modelId && { modelId }),
              ...(effort && { effort }),
            },
          };
        }
      }
      const hasPatch =
        live !== undefined ||
        Object.keys(ovRest).length > 0 ||
        mergedRes !== undefined ||
        mergedPar !== undefined ||
        mergedModels !== undefined ||
        requireRemotePush !== undefined;
      const patch: Partial<M.RunConfig> | undefined = hasPatch
        ? {
            ...(live !== undefined ? { live } : {}),
            ...ovRest,
            ...(mergedRes ? { resources: mergedRes } : {}),
            ...(mergedPar ? { parallelism: mergedPar } : {}),
            ...(mergedModels ? { models: mergedModels } : {}),
            ...(requireRemotePush !== undefined ? { requireRemotePush } : {}),
          }
        : undefined;
      const baseCfg = parsed.manifest
        ? manifestToRunConfig(parsed.manifest, patch)
        : {
            mode,
            live: live ?? false,
            gitPolicy: { onChampion: "none" as const },
            ...ovRest,
            ...(mergedRes ? { resources: mergedRes } : {}),
            ...(mergedPar ? { parallelism: mergedPar } : {}),
            ...(requireRemotePush !== undefined ? { requireRemotePush } : {}),
          };
      const dev = mf?.device ?? "cpu";
      const curState = st();
      assertComputePool(curState, baseCfg.mode, dev, baseCfg.resources, {
        checkHeadroomOnAttached: true,
      });
      const timingGuard = M.checkHillClimbJudgeTimingGuard({
        mode: baseCfg.mode,
        pools: baseCfg.resources?.pools,
        parallelism: baseCfg.parallelism,
        machines: Object.values(curState.machines),
      });
      check(timingGuard.ok, "VALIDATION_ERROR", timingGuard.errors.join(" "));
      const startWarnings: S[] = [];
      for (const w of M.checkSharedExclusivePoolContentionWarnings({
        mode: baseCfg.mode,
        pools: baseCfg.resources?.pools,
        parallelism: baseCfg.parallelism,
        machines: Object.values(curState.machines),
        devicePool: dev,
      })) {
        if (!startWarnings.includes(w)) startWarnings.push(w);
      }
      const cpuPoolCheck = validateCpuPoolsAcrossTargets({
        curState,
        mode: baseCfg.mode,
        device: dev,
        resources: baseCfg.resources,
      });
      check(cpuPoolCheck.errors.length === 0, "VALIDATION_ERROR", cpuPoolCheck.errors.join(" "));

      const repoUrl =
        (row.repo_url == null ? "" : str(row.repo_url)).trim() || mf?.repo?.trim() || undefined;
      const gitCredId =
        row.git_credential_id == null ? null : (trimOpt(str(row.git_credential_id)) ?? null);
      const effectiveRequireRemotePush =
        requireRemotePush ?? baseCfg.requireRemotePush ?? mf?.requireRemotePush ?? false;
      let gitAuthCtx = null;
      if (repoUrl) {
        await assertSafeLocalRepoUrl(repoUrl);
        const safeUrl = validateSafeRepoUrl(repoUrl);
        check(safeUrl.ok, "VALIDATION_ERROR", safeUrl.ok ? "" : safeUrl.error);
        if (safeUrl.ok && safeUrl.parsed.transport !== "local" && deps.gitCredentialStore) {
          gitAuthCtx = await deps.gitCredentialStore.resolveAuth(repoUrl, gitCredId);
        }
      }
      await assertSafeLocalRepoUrl(mf?.judge?.hidden?.repo?.url, "judge.hidden.repo.url");
      const gitProbe = await (async () => {
        try {
          return await gitPreflightCache.probe(repoUrl ?? null, gitAuthCtx, {
            credentialId: gitCredId,
            requireRemotePush: effectiveRequireRemotePush,
            allowLoopback: deps.allowLoopbackGit,
            resolveHost: deps.resolveGitHost,
            ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
          });
        } catch (err) {
          if (isThermiteError(err)) throw err;
          return fail("VALIDATION_ERROR", err instanceof Error ? err.message : String(err));
        }
      })();
      if (repoUrl && !gitProbe.readable) {
        fail(
          "VALIDATION_ERROR",
          gitProbe.error ??
            gitProbe.detail ??
            `Repository "${repoUrl}" is not readable during preflight.`,
        );
      }
      if (
        effectiveRequireRemotePush &&
        (!gitProbe.pushable || gitProbe.blockedByRequireRemotePush)
      ) {
        fail(
          "VALIDATION_ERROR",
          gitProbe.error ??
            gitProbe.detail ??
            "Remote push is required, but upstream repository rejected push access.",
        );
      }

      const campCol = await ensureCampaignCollection(campaignId, cmpName);
      const mfKb = mf?.knowledge;
      const mfReadable = mfKb?.readableCollections ?? [];
      const verifiedExtraCols = await verifyReadableCollectionIds(
        [...mfReadable, ...(readableCollectionIds ?? [])],
        grant,
        auth,
      );
      const scopeCollections = [...new Set([campCol.collectionId, ...verifiedExtraCols])];
      const effOwnRunOnly = ownRunOnly ?? mfKb?.ownRunOnly ?? false;

      const runId = rnd("run");
      await kb.setRunScope(runId, { ownRunOnly: effOwnRunOnly, collections: scopeCollections });
      const resolvedScope = await kb.resolveReadableCollections({ runId });
      const readableSet = new Set(resolvedScope.collectionIds);

      const briefing: M.RunBriefingEntry[] = [];
      const seenItemIds = new Set<number>();
      for (const itemId of [
        ...new Set([...(mfKb?.briefingItemIds ?? []), ...(briefingItemIds ?? [])]),
      ]) {
        const item = must(
          (await kb.getItem(itemId)) ?? undefined,
          `Briefing KB item "${itemId}" not found.`,
        );
        const itemCol = await kb.getCollection(item.collectionId);
        check(
          itemCol && itemCol.kind !== "private",
          "FORBIDDEN",
          `Briefing KB item "${itemId}" belongs to a private collection and cannot be attached to a run.`,
        );
        check(
          readableSet.has(item.collectionId),
          "FORBIDDEN",
          `Briefing KB item "${itemId}" is outside this run's readable KB collections.`,
        );
        check(
          item.kind !== "transcript",
          "VALIDATION_ERROR",
          `Transcript KB item "${itemId}" cannot be attached as a run briefing.`,
        );
        seenItemIds.add(item.itemId);
        const slicedItem = sliceBriefingContent(item.content, BRIEFING_KB_ITEM_MAX_CHARS, {
          itemId: item.itemId,
          title: item.title,
        });
        if (slicedItem.warning && !startWarnings.includes(slicedItem.warning)) {
          startWarnings.push(slicedItem.warning);
        }
        briefing.push({
          itemId: item.itemId,
          collectionId: item.collectionId,
          title: item.title,
          content: slicedItem.content,
          kind: item.kind,
          version: item.version,
        });
      }
      const trimmedBrief = briefingText?.trim() ?? "";
      for (const entry of mfKb?.briefing ?? []) {
        if (entry.itemId !== undefined && seenItemIds.has(entry.itemId)) continue;
        const c = entry.content.trim();
        if (!c || (trimmedBrief && c === trimmedBrief)) continue;
        const slicedEntry = sliceBriefingContent(c, BRIEFING_INLINE_MAX_CHARS, {
          ...(entry.itemId !== undefined ? { itemId: entry.itemId } : {}),
          title: entry.title,
        });
        if (slicedEntry.warning && !startWarnings.includes(slicedEntry.warning)) {
          startWarnings.push(slicedEntry.warning);
        }
        briefing.push({
          ...(entry.itemId !== undefined ? { itemId: entry.itemId } : {}),
          ...(entry.collectionId !== undefined ? { collectionId: entry.collectionId } : {}),
          title: entry.title,
          content: slicedEntry.content,
          ...(entry.kind !== undefined ? { kind: entry.kind } : { kind: "note" }),
          ...(entry.version !== undefined ? { version: entry.version } : {}),
        });
      }
      if (trimmedBrief) {
        const slicedText = sliceBriefingContent(trimmedBrief, BRIEFING_INLINE_MAX_CHARS, {
          title: "Run briefing",
        });
        if (slicedText.warning && !startWarnings.includes(slicedText.warning)) {
          startWarnings.push(slicedText.warning);
        }
        briefing.push({
          title: "Run briefing",
          content: slicedText.content,
          kind: "note",
        });
      }
      const kbCfg: M.RunKbConfig = {
        collectionId: campCol.collectionId,
        readableCollections: scopeCollections,
        ownRunOnly: effOwnRunOnly,
        ...(briefing.length > 0 ? { briefing } : {}),
      };

      const cfg: M.RunConfig = {
        ...(mergedModels ? { ...baseCfg, models: mergedModels } : baseCfg),
        kb: kbCfg,
      };
      const objective = mf?.objective?.trim() ?? "";
      const needsBootstrap = Boolean(
        mf && needsTeacherBootstrap(mf, pluginHost?.campaigns.get(mode)),
      );
      const initialStatus: "running" | "bootstrapping" = needsBootstrap
        ? "bootstrapping"
        : "running";
      const bootstrap: M.RunBootstrapState | undefined = needsBootstrap
        ? {
            status: "running",
            objective,
            ...(repoUrl ? { repoUrl } : {}),
            stage: "queued",
            attempt: 1,
            startedAt: nowMs,
            updatedAt: nowMs,
          }
        : undefined;

      const rawRepoSlug = sanitizeRepoId(mf?.name || cmpName || campaignId, campaignId);
      let pinnedRepoId = rawRepoSlug;
      if (!repoUrl && rawRepoSlug.startsWith("matmul-cpu")) {
        const exactHead = deps.reposDir ? join(deps.reposDir, `${rawRepoSlug}.git`, "HEAD") : "";
        if (!exactHead || !existsSync(exactHead)) pinnedRepoId = "matmul-cpu";
      }
      const initialYamlSha256 = sha256Hex(initialYaml);
      const initialJudgeDigest = mf
        ? computeJudgeDigest(mf, initialRaw)
        : `sha256:${initialYamlSha256}`;
      const gitMode: M.RunGitMode = gitProbe.resolvedGitMode;
      const gitPreflight: M.GitPreflightResult = {
        readable: gitProbe.readable,
        pushable: gitProbe.pushable,
        resolvedGitMode: gitMode,
        ...(gitProbe.pushCheckMethod ? { pushCheckMethod: gitProbe.pushCheckMethod } : {}),
        clonePath: `/git/runs/${runId}.git`,
        ...(gitProbe.warnings?.length ? { warnings: [...gitProbe.warnings] } : {}),
        ...(gitProbe.detail ? { detail: gitProbe.detail } : {}),
        ...(gitProbe.checkedAt !== undefined ? { checkedAt: gitProbe.checkedAt } : {}),
      };
      const researchQuestions =
        cfg.mode === "research" && mf ? normalizeManifestResearchQuestions(mf) : undefined;
      const cleanParentRunId = trimOpt(parentRunId);
      const cleanParentHandoffRef = trimOpt(parentHandoffRef);
      const cleanWorkflowGroupId = trimOpt(workflowGroupId);

      runAt.set(runId, iso(nowMs));
      await disp({
        type: "run.created",
        runId,
        campaignId,
        mode: cfg.mode,
        config: cfg,
        campaignYaml: initialYaml,
        yamlSha256: initialYamlSha256,
        judgeContractDigest: initialJudgeDigest,
        repoId: pinnedRepoId,
        ...(repoUrl ? { remoteUrl: repoUrl } : {}),
        ...(mf?.device ? { devicePool: mf.device } : {}),
        gitMode,
        gitPreflight,
        ...(cleanParentRunId ? { parentRunId: cleanParentRunId } : {}),
        ...(cleanParentHandoffRef ? { parentHandoffRef: cleanParentHandoffRef } : {}),
        ...(cleanWorkflowGroupId ? { workflowGroupId: cleanWorkflowGroupId } : {}),
        ...(researchQuestions?.length ? { researchQuestions } : {}),
        ...(cfg.mode === "research" && mf?.research?.targetGrade
          ? { researchTargetGrade: mf.research.targetGrade }
          : {}),
        ...(cfg.mode === "research" && mf?.research?.minDurationMs !== undefined
          ? { researchMinDurationMs: mf.research.minDurationMs }
          : {}),
        ...(cfg.mode === "research" && mf?.research?.noProgressCooldownMs !== undefined
          ? { researchNoProgressCooldownMs: mf.research.noProgressCooldownMs }
          : {}),
        actor,
        ...(needsBootstrap ? { initialStatus, bootstrap } : {}),
      });
      const cleanStartDraftId = trimOpt(draftId);
      await markCampaignDraftLaunched(q, {
        ownerPrincipalId: resolveDraftOwnerPrincipalId(auth, actor.principalId),
        ...(cleanStartDraftId ? { draftId: cleanStartDraftId } : {}),
        launchedCampaignId: campaignId,
        launchedRunId: runId,
        nowMs,
      });
      return {
        runId,
        campaignId,
        status: initialStatus,
        ...(startWarnings.length > 0 ? { warnings: startWarnings } : {}),
      };
    },
    "runs.pause": (i, c) => setRun(i.runId, "paused", c.actor, i.reason),
    "runs.resume": (i, c) => setRun(i.runId, "running", c.actor, i.reason),
    "runs.wrap_up": async ({ runId, mode, reason }, { actor, nowMs }) => {
      const run = reqRun(runId);
      check(
        run.mode === "research",
        "CONFLICT",
        "runs.wrap_up is only supported for Research runs.",
      );
      check(
        run.status !== "completed" && run.status !== "closed",
        "CONFLICT",
        `Run "${runId}" is already ${run.status}.`,
      );
      check(
        run.status !== "bootstrapping" && run.status !== "awaiting_confirmation",
        "CONFLICT",
        `Run "${runId}" is ${run.status}; confirm or cancel bootstrap before wrapping up.`,
      );
      const requestedMode: M.ResearchWrapUpMode = mode ?? "drain";
      const prevClock = run.researchProgressClock;
      const alreadyRequested = prevClock?.wrapUpRequestedAt !== undefined;
      const resumedFromPause = run.status === "paused";
      const effectiveMode: M.ResearchWrapUpMode =
        resumedFromPause || requestedMode === "immediate" || prevClock?.wrapUpMode === "immediate"
          ? "immediate"
          : "drain";
      const activeElapsedMs = prevClock ? M.computeActiveResearchElapsedMs(prevClock, nowMs) : 0;
      const shouldEmitWrapUp =
        !alreadyRequested ||
        (effectiveMode === "immediate" && prevClock?.wrapUpMode !== "immediate");
      const cleanNote = trimOpt(reason);
      if (shouldEmitWrapUp) {
        await disp({
          type: "research.wrap_up_requested",
          runId,
          reason: "operator_requested",
          activeElapsedMs,
          mode: effectiveMode,
          ...(cleanNote ? { note: cleanNote } : {}),
          actor,
        });
      }
      if (resumedFromPause) {
        await disp({
          type: "run.status_changed",
          runId,
          status: "running",
          reason: cleanNote ? `operator_wrap_up: ${cleanNote}` : "operator_wrap_up",
          actor,
        });
      }
      const post = st().runs[runId] ?? run;
      const postClock = post.researchProgressClock;
      return {
        runId,
        status: post.status,
        wrapUpRequestedAt: postClock?.wrapUpRequestedAt ?? nowMs,
        wrapUpReason: postClock?.wrapUpReason ?? "operator_requested",
        mode: postClock?.wrapUpMode ?? effectiveMode,
        alreadyRequested,
        resumedFromPause,
      };
    },
    "runs.close": (i, c) => setRun(i.runId, "closed", c.actor, i.reason),
    "runs.archive": (i, c) => setRunArchived(i.runId, true, c.actor),
    "runs.unarchive": (i, c) => setRunArchived(i.runId, false, c.actor),
    "runs.update_config": async ({ runId, patch, applyMode }, { actor }) => {
      const run = reqRun(runId);
      for (const k of Object.keys(patch)) {
        if (k === "mode")
          fail("VALIDATION_ERROR", 'Field "mode" is immutable and cannot be patched.');
        if (SECRET_PATCH_KEYS.has(k))
          fail("VALIDATION_ERROR", `Field "${k}" is not allowed in run config patch.`);
      }
      const nextPatch = { ...patch } as Record<S, unknown>;
      const rawPools = Object.hasOwn(patch, "pools") ? patch.pools : undefined;
      if (Object.hasOwn(nextPatch, "pools")) delete nextPatch.pools;
      let effectiveNextResources: M.ResourceAllocation | undefined = run.config.resources;
      let resolvedDeviceForPatch: S | undefined;
      if (
        (Object.hasOwn(patch, "resources") && patch.resources !== undefined) ||
        rawPools !== undefined
      ) {
        const baseResRaw =
          Object.hasOwn(patch, "resources") && patch.resources !== undefined
            ? patch.resources === null
              ? {}
              : (patch.resources as Record<S, unknown>)
            : { ...(run.config.resources ?? {}) };
        const mergedResInput =
          rawPools === undefined
            ? patch.resources === null
              ? null
              : baseResRaw
            : rawPools === null
              ? (() => {
                  const { pools: _drop, ...rest } = baseResRaw;
                  return Object.keys(rest).length > 0 ? rest : null;
                })()
              : { ...baseResRaw, pools: rawPools };
        const sanitizedRes = sanitizeResources(mergedResInput);
        const curCamp = await resolveRunCampaign(run).catch(() => null);
        const dev = curCamp?.parsed.manifest?.device ?? "cpu";
        resolvedDeviceForPatch = dev;
        assertComputePool(st(), run.mode, dev, sanitizedRes, {
          excludeRunId: runId,
          checkHeadroomOnAttached: true,
        });
        nextPatch.resources = sanitizedRes ?? null;
        effectiveNextResources = sanitizedRes;
      }
      let effectiveNextParallelism: M.RunParallelismConfig | undefined = run.config.parallelism;
      if (Object.hasOwn(patch, "parallelism") && patch.parallelism !== undefined) {
        const sanitizedPar = sanitizeParallelism(patch.parallelism);
        nextPatch.parallelism = sanitizedPar ?? null;
        effectiveNextParallelism = sanitizedPar;
      }
      const configWarnings: S[] = [];
      if (Object.hasOwn(nextPatch, "resources") || Object.hasOwn(nextPatch, "parallelism")) {
        const curStateForPatch = st();
        const timingGuard = M.checkHillClimbJudgeTimingGuard({
          mode: run.mode,
          pools: effectiveNextResources?.pools,
          parallelism: effectiveNextParallelism,
          machines: Object.values(curStateForPatch.machines),
        });
        check(timingGuard.ok, "VALIDATION_ERROR", timingGuard.errors.join(" "));
        const patchDev =
          resolvedDeviceForPatch ??
          (await resolveRunCampaign(run).catch(() => null))?.parsed.manifest?.device ??
          "cpu";
        for (const w of M.checkSharedExclusivePoolContentionWarnings({
          mode: run.mode,
          pools: effectiveNextResources?.pools,
          parallelism: effectiveNextParallelism,
          machines: Object.values(curStateForPatch.machines),
          devicePool: patchDev,
        })) {
          if (!configWarnings.includes(w)) configWarnings.push(w);
        }
        const cpuPoolCheck = validateCpuPoolsAcrossTargets({
          curState: curStateForPatch,
          mode: run.mode,
          device: patchDev,
          resources: effectiveNextResources,
        });
        check(cpuPoolCheck.errors.length === 0, "VALIDATION_ERROR", cpuPoolCheck.errors.join(" "));
      }
      let typedPatch = nextPatch as M.RunConfigPatch;
      if (patch.models && deps.providerStore) {
        const byId = await loadProvidersById();
        typedPatch = {
          ...typedPatch,
          models: validateModelsPatch(patch.models, byId),
        };
      }
      const res = await disp({
        type: "run.config_updated",
        runId,
        patch: typedPatch,
        ...(applyMode !== undefined ? { applyMode } : {}),
        actor,
      });
      deps.onRunConfigUpdated?.(runId, applyMode);
      return {
        runId,
        config: { ...(res.state.runs[runId]?.config ?? {}) },
        ...(configWarnings.length > 0 ? { warnings: configWarnings } : {}),
      };
    },
    "runs.get_campaign": async ({ runId, includeHistory }, { actor, auth, grant, nowMs }) => {
      const curState = st();
      const run = requireScopedRun(curState, runId, grant, actor, auth.callerKind, nowMs);
      const cur = await resolveRunCampaign(run);
      const runAttempts = filt(curState.attempts, (a) => a.runId === runId);
      const currentEpoch = cur.judgeEpoch;
      const hasCurrentEpochAttempts = runAttempts.some(
        (a) =>
          (a.judgeEpoch ?? 1) === currentEpoch || a.verdicts.at(-1)?.judgeEpoch === currentEpoch,
      );
      const requiresJudgeConfirmation =
        hasCurrentEpochAttempts || run.championAttemptId !== undefined;
      const isTerminal = run.status === "completed" || run.status === "closed";
      const isBootstrap = run.status === "bootstrapping" || run.status === "awaiting_confirmation";
      const hasWrite = evalRunPolicy(grant, actor, auth.callerKind, "runs:write", run, nowMs).ok;
      const hasJudge = evalRunPolicy(
        grant,
        actor,
        auth.callerKind,
        "runs:edit_judge",
        run,
        nowMs,
      ).ok;
      const canEditScope = !isTerminal && !isBootstrap && hasWrite;
      const canEditJudge = canEditScope && hasJudge;
      const blockedReason = isTerminal
        ? `Run is ${run.status}; clone as a new run to make changes.`
        : isBootstrap
          ? `Run is ${run.status}; confirm or retry bootstrap first.`
          : !hasWrite
            ? "Grant lacks runs:write permission for this run."
            : undefined;
      const tiers = getCampaignFieldTiers(
        run.mode,
        runAttempts.length,
        pluginHost?.campaigns.get(run.mode),
      );
      const manifestObj: Record<S, unknown> = cur.parsed.manifest
        ? ({ ...cur.parsed.manifest } as Record<S, unknown>)
        : { ...cur.rawObj };
      const eb = run.epochBaseline;
      const epochBaseline = eb
        ? {
            judgeEpoch: eb.judgeEpoch,
            campaignRevision: eb.campaignRevision,
            baseCommitRef: eb.baseCommitRef,
            status: eb.status,
            ...(eb.primary !== undefined ? { primary: eb.primary } : {}),
            ...(eb.noiseFloor !== undefined ? { noiseFloor: eb.noiseFloor } : {}),
            ...(eb.falsePositiveRate !== undefined
              ? { falsePositiveRate: eb.falsePositiveRate }
              : {}),
            ...(eb.judgeDigest !== undefined ? { judgeDigest: eb.judgeDigest } : {}),
            ...(eb.metrics !== undefined ? { metrics: { ...eb.metrics } } : {}),
            ...(eb.stage !== undefined ? { stage: eb.stage } : {}),
            ...(eb.passedGoalIds !== undefined
              ? { passedGoalIds: [...eb.passedGoalIds.slice(0, 64)] }
              : {}),
            ...(eb.detail !== undefined ? { detail: eb.detail } : {}),
            ...(eb.measuredAt !== undefined ? { measuredAt: iso(eb.measuredAt) } : {}),
          }
        : undefined;
      const revisions =
        includeHistory !== false
          ? (run.campaignRevisions ?? []).map((rev) => ({
              revision: rev.revision,
              judgeEpoch: rev.judgeEpoch,
              tier: rev.tier,
              changedFields: [...rev.changedFields],
              ...(rev.reason !== undefined ? { reason: rev.reason } : {}),
              actor: {
                principalId: rev.actor.principalId,
                principalKind: rev.actor.principalKind,
                ...(rev.actor.grantId !== undefined ? { grantId: rev.actor.grantId } : {}),
              },
              at: iso(rev.at),
              yamlSha256: rev.yamlSha256,
            }))
          : undefined;
      return {
        runId,
        campaignId: run.campaignId,
        campaignName: cur.campaignName,
        mode: run.mode,
        status: run.status,
        repoUrl: cur.repoUrl,
        revision: cur.revision,
        judgeEpoch: currentEpoch,
        judgeContractDigest: cur.judgeContractDigest,
        source: cur.source,
        yaml: cur.yaml,
        yamlSha256: cur.yamlSha256,
        manifest: manifestObj,
        mutability: {
          canEdit: canEditScope,
          canEditScope,
          canEditJudge,
          ...(blockedReason !== undefined ? { blockedReason } : {}),
          hasCurrentEpochAttempts,
          requiresJudgeConfirmation,
          runtimeFields: [...tiers.runtimeFields],
          scopeFields: [...tiers.scopeFields],
          judgeFields: [...tiers.judgeFields],
          immutableFields: [...tiers.immutableFields],
        },
        ...(epochBaseline ? { epochBaseline } : {}),
        ...(revisions !== undefined ? { revisions } : {}),
        ...(cur.parsed.manifest?.runtime ? { runtime: cur.parsed.manifest.runtime } : {}),
        ...(run.latestRuntimeImageDigest
          ? { runtimeImageDigest: run.latestRuntimeImageDigest }
          : {}),
        ...(run.runtimePrepare
          ? (() => {
              const { artifacts, ...rest } = run.runtimePrepare;
              return {
                runtimePrepare: {
                  ...rest,
                  ...(artifacts ? { artifacts: artifacts.map((a) => ({ ...a })) } : {}),
                },
              };
            })()
          : {}),
        modeRequirements: modeReqsFor(run.mode),
      };
    },
    "runs.update_campaign": async (
      {
        runId,
        yaml,
        patch,
        expectedRevision,
        applyMode,
        confirmComparabilityBreak,
        calibrateAA,
        resume,
        resolveBlockingNeeds,
        reason,
        dryRun,
      },
      { actor, auth, grant, nowMs },
    ) => {
      const executeUpdate = async () => {
        const curState = st();
        const run = must(curState.runs[runId], `Run "${runId}" not found.`);
        const writeDec = evalRunPolicy(grant, actor, auth.callerKind, "runs:write", run, nowMs);
        if (!writeDec.ok) fail(writeDec.code, writeDec.reason);
        if (run.status === "closed" || run.status === "completed") {
          fail(
            "CONFLICT",
            `Run "${runId}" is ${run.status} and cannot be edited; clone as a new run instead.`,
          );
        }
        if (run.status === "bootstrapping" || run.status === "awaiting_confirmation") {
          fail(
            "CONFLICT",
            `Run "${runId}" is ${run.status}; use runs.confirm_bootstrap or runs.retry_bootstrap instead.`,
          );
        }

        const cur = await resolveRunCampaign(run);
        const prevRev = cur.revision;
        const prevEpoch = cur.judgeEpoch;
        if (expectedRevision !== undefined && expectedRevision !== prevRev) {
          fail(
            "CONFLICT",
            `Revision conflict on run "${runId}": expected revision ${expectedRevision}, current revision is ${prevRev}.`,
          );
        }

        let nextYaml: S;
        let nextManifest: CampaignManifest;
        let nextRaw: Record<S, unknown>;
        const warnings: S[] = [];

        if (yaml !== undefined) {
          check(
            Buffer.byteLength(yaml, "utf8") <= MAX_CAMPAIGN_YAML_BYTES,
            "VALIDATION_ERROR",
            `Campaign YAML exceeds ${MAX_CAMPAIGN_YAML_BYTES} byte limit.`,
          );
          try {
            nextRaw = parseSimpleYaml(yaml);
          } catch (err) {
            return fail("VALIDATION_ERROR", err instanceof Error ? err.message : String(err));
          }
          assertNoSecretsOrUrlCreds(nextRaw);
          const rawEp = nextRaw.editable_paths ?? nextRaw.editablePaths;
          if (Array.isArray(rawEp)) {
            const epChk = validateEditablePaths(rawEp.map((x) => (typeof x === "string" ? x : "")));
            if (!epChk.valid) {
              return fail(
                "VALIDATION_ERROR",
                `Invalid editable_paths entry: ${epChk.invalid.map((x) => JSON.stringify(x)).join(", ")}.`,
              );
            }
          }
          const parsedNext = parseCampaignYaml(yaml, { strict: true });
          if (!parsedNext.valid || !parsedNext.manifest) {
            return fail(
              "VALIDATION_ERROR",
              parsedNext.errors.join("; ") || "Invalid campaign YAML.",
            );
          }
          nextManifest = parsedNext.manifest;
          nextYaml = yaml;
          warnings.push(...parsedNext.warnings);
        } else {
          if (!cur.parsed.valid || !cur.parsed.manifest) {
            return fail(
              "VALIDATION_ERROR",
              'Current campaign YAML is invalid; provide full "yaml" to replace it.',
            );
          }
          assertNoSecretsOrUrlCreds(patch);
          const patchedManifest = applyCampaignManifestPatch(cur.parsed.manifest, patch ?? {});
          const preDiff = classifyCampaignDiff(cur.parsed.manifest, patchedManifest, {
            prevRaw: cur.rawObj,
            modePlugin: pluginHost?.campaigns.get(run.mode),
          });
          const topKeys = [...new Set([...preDiff.changedFields, ...Object.keys(patch ?? {})])];
          nextYaml = patchCampaignYamlTopLevel(cur.yaml, topKeys, patchedManifest);
          check(
            Buffer.byteLength(nextYaml, "utf8") <= MAX_CAMPAIGN_YAML_BYTES,
            "VALIDATION_ERROR",
            `Campaign YAML exceeds ${MAX_CAMPAIGN_YAML_BYTES} byte limit.`,
          );
          nextRaw = parseSimpleYaml(nextYaml);
          const reParsed = parseCampaignYaml(nextYaml, { strict: true });
          if (!reParsed.valid || !reParsed.manifest) {
            return fail(
              "VALIDATION_ERROR",
              reParsed.errors.join("; ") || "Invalid patched campaign YAML.",
            );
          }
          nextManifest = reParsed.manifest;
          warnings.push(...reParsed.warnings);
        }

        const prevManifestBase: CampaignManifest = cur.parsed.manifest ?? {
          name: cur.campaignName,
          mode: run.mode,
          ...(cur.repoUrl ? { repo: cur.repoUrl } : {}),
          device: "cpu",
          editable_paths: ["**"],
          score: {
            metric: "time_s",
            direction: "min",
            scale: "ratio",
            deterministic: false,
            minEffect: 0.03,
          },
          scoreExplicit: false,
          git: { onChampion: "none" },
          live: false,
        };
        const prevForDiff: CampaignManifest = {
          ...prevManifestBase,
          ...(prevManifestBase.repo === undefined && cur.repoUrl ? { repo: cur.repoUrl } : {}),
        };
        const nextForDiff: CampaignManifest = {
          ...nextManifest,
          ...(nextManifest.repo === undefined && prevManifestBase.repo === undefined && cur.repoUrl
            ? { repo: cur.repoUrl }
            : {}),
        };

        if (nextManifest.runtime?.bootstrap === true) {
          return fail(
            "VALIDATION_ERROR",
            "Active run campaign cannot leave runtime.bootstrap: true unresolved.",
          );
        }
        await assertSafeLocalRepoUrl(nextManifest.repo, "repo");
        await assertSafeLocalRepoUrl(
          nextManifest.judge?.hidden?.repo?.url,
          "judge.hidden.repo.url",
        );
        if (nextManifest.runtime !== undefined && !modeReqsFor(run.mode).supportsRuntimeConfig) {
          return fail(
            "VALIDATION_ERROR",
            `Mode "${run.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
          );
        }
        const runAttempts = filt(curState.attempts, (a) => a.runId === runId);
        const hasCurrentEpochAttempts = runAttempts.some(
          (a) => (a.judgeEpoch ?? 1) === prevEpoch || a.verdicts.at(-1)?.judgeEpoch === prevEpoch,
        );
        const hasChampion = run.championAttemptId !== undefined;
        const classification = classifyCampaignDiff(prevForDiff, nextForDiff, {
          attemptsCount: runAttempts.length,
          hasCurrentEpochAttempts,
          hasChampion,
          prevRaw: cur.rawObj,
          nextRaw,
          modePlugin: pluginHost?.campaigns.get(run.mode),
        });

        const immutableList = [...classification.immutableFields];
        if (nextManifest.mode !== run.mode && !immutableList.includes("mode")) {
          immutableList.push("mode");
        }
        if (immutableList.length > 0) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Immutable field(s) cannot be edited in place: ${immutableList.join(", ")}. Clone as a new run instead.`,
            { immutableFields: immutableList },
          );
        }

        const isDryRun = dryRun === true;
        if (classification.tier === "judge") {
          const judgeDec = evalRunPolicy(
            grant,
            actor,
            auth.callerKind,
            "runs:edit_judge",
            run,
            nowMs,
          );
          if (!judgeDec.ok) {
            if (isDryRun) {
              warnings.push(
                'Grant lacks "runs:edit_judge"; committing this Tier 3 edit requires runs:edit_judge.',
              );
            } else {
              fail(judgeDec.code, judgeDec.reason);
            }
          }
          if (!isDryRun && classification.requiresJudgeConfirmation && !confirmComparabilityBreak) {
            fail(
              "CONFLICT",
              "Tier 3 judge/evaluation contract edit breaks comparability with existing attempts. Re-submit with confirmComparabilityBreak: true.",
            );
          }
        }

        const changedSet = new Set(classification.changedFields);
        const changed = classification.changed || (!cur.parsed.valid && cur.yaml !== nextYaml);

        // Domain validations: models, resources/device, git refs, KB collections & briefing items
        let validatedModels: M.RunModelConfig | null | undefined;
        if (changedSet.has("models")) {
          const rawModels =
            nextManifest.models ??
            (nextManifest.model ? { default: nextManifest.model } : undefined);
          if (rawModels) {
            if (deps.providerStore) {
              const byId = await loadProvidersById();
              validatedModels = validateModelsPatch(rawModels, byId) as M.RunModelConfig;
            } else {
              validatedModels = rawModels;
            }
          } else {
            validatedModels = null;
          }
        }

        let sanitizedResources: M.ResourceAllocation | undefined;
        const resourcesChanged = changedSet.has("resources");
        const parallelismChanged = changedSet.has("parallelism");
        const deviceChanged = changedSet.has("device");
        if (resourcesChanged || deviceChanged) {
          sanitizedResources = resourcesChanged
            ? sanitizeResources(nextManifest.resources)
            : run.config.resources;
          assertComputePool(curState, run.mode, nextManifest.device, sanitizedResources, {
            excludeRunId: runId,
            checkHeadroomOnAttached: true,
          });
        }
        if (resourcesChanged || parallelismChanged || deviceChanged) {
          const effRes = resourcesChanged ? sanitizedResources : run.config.resources;
          const effPar = parallelismChanged ? nextManifest.parallelism : run.config.parallelism;
          const timingGuard = M.checkHillClimbJudgeTimingGuard({
            mode: run.mode,
            pools: effRes?.pools,
            parallelism: effPar,
            machines: Object.values(curState.machines),
          });
          if (!timingGuard.ok) {
            if (isDryRun) {
              for (const w of timingGuard.errors) if (!warnings.includes(w)) warnings.push(w);
            } else {
              fail("VALIDATION_ERROR", timingGuard.errors.join(" "));
            }
          }
          for (const w of M.checkSharedExclusivePoolContentionWarnings({
            mode: run.mode,
            pools: effRes?.pools,
            parallelism: effPar,
            machines: Object.values(curState.machines),
            devicePool: nextManifest.device,
          })) {
            if (!warnings.includes(w)) warnings.push(w);
          }
          const cpuPoolCheck = validateCpuPoolsAcrossTargets({
            curState,
            mode: run.mode,
            device: nextManifest.device,
            resources: effRes,
          });
          for (const w of cpuPoolCheck.warnings) if (!warnings.includes(w)) warnings.push(w);
          if (cpuPoolCheck.errors.length > 0) {
            fail("VALIDATION_ERROR", cpuPoolCheck.errors.join(" "));
          }
        }

        if (changedSet.has("git.branch") && nextManifest.git.branch) {
          normalizeBranchRef(nextManifest.git.branch, "branch");
        }
        if (changedSet.has("git.base") && nextManifest.git.base) {
          normalizeBranchRef(nextManifest.git.base, "base");
        }

        const kbChanged =
          changedSet.has("knowledge.readableCollections") ||
          changedSet.has("knowledge.ownRunOnly") ||
          changedSet.has("knowledge.briefing") ||
          changedSet.has("knowledge.briefingItemIds");
        let nextKbScope:
          | {
              collectionId: S;
              collections: S[];
              ownRunOnly: boolean;
              briefing: M.RunBriefingEntry[];
            }
          | undefined;
        if (kbChanged) {
          const campColId =
            run.config.kb?.collectionId ??
            (await ensureCampaignCollection(run.campaignId, cur.campaignName)).collectionId;
          const verifiedReadable = await verifyReadableCollectionIds(
            nextManifest.knowledge?.readableCollections ?? [],
            grant,
            auth,
          );
          const collections = [...new Set([campColId, ...verifiedReadable])];
          const ownRunOnly =
            nextManifest.knowledge?.ownRunOnly ?? run.config.kb?.ownRunOnly ?? false;
          const allowedSet = new Set(collections);
          const briefing: M.RunBriefingEntry[] = [];
          const seenItemIds = new Set<number>();
          for (const itemId of nextManifest.knowledge?.briefingItemIds ?? []) {
            const item = must(
              (await kb.getItem(itemId)) ?? undefined,
              `Briefing KB item "${itemId}" not found.`,
            );
            const itemCol = await kb.getCollection(item.collectionId);
            check(
              itemCol && itemCol.kind !== "private",
              "FORBIDDEN",
              `Briefing KB item "${itemId}" belongs to a private collection and cannot be attached to a run.`,
            );
            check(
              allowedSet.has(item.collectionId),
              "FORBIDDEN",
              `Briefing KB item "${itemId}" is outside this run's readable KB collections.`,
            );
            check(
              item.kind !== "transcript",
              "VALIDATION_ERROR",
              `Transcript KB item "${itemId}" cannot be attached as a run briefing.`,
            );
            seenItemIds.add(item.itemId);
            const slicedItem = sliceBriefingContent(item.content, BRIEFING_KB_ITEM_MAX_CHARS, {
              itemId: item.itemId,
              title: item.title,
            });
            if (slicedItem.warning && !warnings.includes(slicedItem.warning)) {
              warnings.push(slicedItem.warning);
            }
            briefing.push({
              itemId: item.itemId,
              collectionId: item.collectionId,
              title: item.title,
              content: slicedItem.content,
              kind: item.kind,
              version: item.version,
            });
          }
          for (const entry of nextManifest.knowledge?.briefing ?? []) {
            if (entry.itemId !== undefined && seenItemIds.has(entry.itemId)) continue;
            const content = entry.content.trim();
            if (!content) continue;
            const slicedEntry = sliceBriefingContent(content, BRIEFING_INLINE_MAX_CHARS, {
              ...(entry.itemId !== undefined ? { itemId: entry.itemId } : {}),
              title: entry.title,
            });
            if (slicedEntry.warning && !warnings.includes(slicedEntry.warning)) {
              warnings.push(slicedEntry.warning);
            }
            briefing.push({
              ...(entry.itemId !== undefined ? { itemId: entry.itemId } : {}),
              ...(entry.collectionId !== undefined ? { collectionId: entry.collectionId } : {}),
              title: entry.title,
              content: slicedEntry.content,
              ...(entry.kind !== undefined ? { kind: entry.kind } : { kind: "note" }),
              ...(entry.version !== undefined ? { version: entry.version } : {}),
            });
          }
          nextKbScope = { collectionId: campColId, collections, ownRunOnly, briefing };
        }

        const unifiedDiff = buildUnifiedDiff(cur.yaml, nextYaml, "thermite.yaml");
        const nextYamlSha256 = sha256Hex(nextYaml);
        const nextJudgeDigest = computeJudgeDigest(nextManifest, nextRaw);
        const nextRev = changed ? prevRev + 1 : prevRev;
        const nextEpoch = classification.epochBumped ? prevEpoch + 1 : prevEpoch;
        const appliedTier: M.CampaignEditTier =
          changed && classification.tier === "none" ? "scope" : classification.tier;
        const mountDelta = diffRuntimeMounts(
          cur.parsed.manifest?.runtime?.mounts,
          nextManifest.runtime?.mounts,
        );
        const nextMounts = nextManifest.runtime?.mounts ?? [];
        let artifactSyncPreview: RunArtifactSyncPreview[] | undefined;
        let requiredMachineIds: S[] = [];
        if (mountDelta.length > 0 || nextMounts.length > 0) {
          const allMachines = Object.values(curState.machines);
          const onlineMachines = allMachines.filter((m) => m.status === "online");
          const effResources = nextManifest.resources ?? run.config.resources;
          const pinnedIds = new Set(M.getMachineAllocations(effResources).map((a) => a.machineId));
          const matchedMachines = onlineMachines.filter((m) =>
            pinnedIds.size > 0 ? pinnedIds.has(m.machineId) : devMatches(m, nextManifest.device),
          );
          if (nextMounts.length > 0) {
            requiredMachineIds =
              pinnedIds.size > 0 ? [...pinnedIds] : matchedMachines.map((m) => m.machineId);
          }
          if (matchedMachines.length > 0) {
            const machineNames = await loadMachineNames();
            artifactSyncPreview = buildArtifactSyncPreview(
              nextMounts,
              matchedMachines,
              allMachines,
              machineNames,
            );
          }
        }
        const pendingArtifactSync: M.PendingArtifactSyncState | undefined =
          mountDelta.length > 0
            ? {
                judgeEpoch: nextEpoch,
                mountsDigest: sha256Hex(stableJson(nextMounts)),
                delta: [...mountDelta],
                ...(requiredMachineIds.length > 0 ? { requiredMachineIds } : {}),
              }
            : undefined;

        if (isDryRun) {
          return {
            runId,
            dryRun: true,
            changed,
            revision: nextRev,
            previousRevision: prevRev,
            judgeEpoch: nextEpoch,
            previousJudgeEpoch: prevEpoch,
            epochBumped: classification.epochBumped,
            requiresRebaseline: classification.requiresRebaseline,
            appliedTier,
            changedFields: [...classification.changedFields],
            diff: classification.diff.map((d) => ({ ...d })),
            unifiedDiff,
            yaml: nextYaml,
            yamlSha256: nextYamlSha256,
            judgeContractDigest: nextJudgeDigest,
            status: run.status,
            resumed: false,
            resolvedNeedIds: [],
            warnings,
            ...(artifactSyncPreview?.length ? { artifactSyncPreview } : {}),
          };
        }

        if (changed) {
          const configPatch: Record<S, unknown> = {};
          if (changedSet.has("models")) configPatch.models = validatedModels;
          if (resourcesChanged) {
            configPatch.resources = sanitizedResources
              ? {
                  cpuCores: sanitizedResources.cpuCores,
                  memoryMb: sanitizedResources.memoryMb,
                  gpuCount: sanitizedResources.gpuCount,
                  gpuMemoryMb: sanitizedResources.gpuMemoryMb,
                  machineId: sanitizedResources.machineId,
                  machines: sanitizedResources.machines,
                  pools: sanitizedResources.pools,
                }
              : {
                  cpuCores: undefined,
                  memoryMb: undefined,
                  gpuCount: undefined,
                  gpuMemoryMb: undefined,
                  machineId: undefined,
                  machines: undefined,
                  pools: undefined,
                };
          }
          if (parallelismChanged) {
            configPatch.parallelism = nextManifest.parallelism ?? null;
          }
          if (
            changedSet.has("limits.maxTurns") ||
            changedSet.has("limits.maxAttempts") ||
            changedSet.has("limits.maxDurationMs") ||
            changedSet.has("limits.maxSpendUsd") ||
            changedSet.has("limits.maxFailedAttempts")
          ) {
            configPatch.caps = {
              maxTurns: nextManifest.limits?.maxTurns,
              maxAttempts: nextManifest.limits?.maxAttempts,
              maxDurationMs: nextManifest.limits?.maxDurationMs,
              maxSpendUsd: nextManifest.limits?.maxSpendUsd,
              maxFailedAttempts: nextManifest.limits?.maxFailedAttempts,
            };
          }
          if (changedSet.has("limits.timeoutMs")) {
            configPatch.defaultJobTimeoutMs =
              nextManifest.limits?.timeoutMs ?? M.DEFAULT_BREAKER_CONFIG.defaultJobTimeoutMs;
          }
          if (changedSet.has("live")) configPatch.live = nextManifest.live;
          if (
            changedSet.has("git.onChampion") ||
            changedSet.has("git.branch") ||
            changedSet.has("git.base")
          ) {
            configPatch.gitPolicy = {
              onChampion: nextManifest.git.onChampion,
              branch: nextManifest.git.branch,
              base: nextManifest.git.base,
            };
          }
          if (nextKbScope) {
            configPatch.kb = {
              collectionId: nextKbScope.collectionId,
              readableCollections: nextKbScope.collections,
              ownRunOnly: nextKbScope.ownRunOnly,
              briefing: nextKbScope.briefing.length ? nextKbScope.briefing : undefined,
            };
          }

          const latestRevBeforeDisp = st().runs[runId]?.campaignRevision ?? prevRev;
          if (latestRevBeforeDisp !== prevRev) {
            fail(
              "CONFLICT",
              `Revision conflict on run "${runId}": expected revision ${expectedRevision ?? prevRev}, current revision is ${latestRevBeforeDisp}.`,
            );
          }

          const evTier: Exclude<M.CampaignRevisionTier, "initial" | "bootstrap"> =
            appliedTier === "judge" ? "judge" : appliedTier === "runtime" ? "runtime" : "scope";
          if (evTier === "judge" && calibrateAA) {
            deps.onRunCampaignUpdated?.({
              runId,
              tier: evTier,
              applyMode,
              calibrateAA: true,
              epochBumped: classification.epochBumped,
              requiresRebaseline: classification.requiresRebaseline,
              judgeEpoch: nextEpoch,
              ...(pendingArtifactSync ? { artifactSyncRequired: true, pendingArtifactSync } : {}),
            });
          }
          const researchMinDurChanged =
            run.mode === "research" && changedSet.has("research.minDurationMs");
          const researchCooldownChanged =
            run.mode === "research" && changedSet.has("research.noProgressCooldownMs");
          const researchTargetGradeChanged =
            run.mode === "research" && changedSet.has("research.targetGrade");
          const researchQuestionsChanged =
            run.mode === "research" &&
            (changedSet.has("questions") || changedSet.has("research.questions"));
          const nextResearchQuestions = researchQuestionsChanged
            ? normalizeManifestResearchQuestions(nextManifest)
            : undefined;
          await disp({
            type: "run.campaign_updated",
            runId,
            yaml: nextYaml,
            yamlSha256: nextYamlSha256,
            revision: nextRev,
            expectedRevision: prevRev,
            tier: evTier,
            changedFields: [...classification.changedFields],
            judgeEpoch: nextEpoch,
            epochBumped: classification.epochBumped,
            judgeContractDigest: nextJudgeDigest,
            requiresRebaseline: classification.requiresRebaseline,
            ...(evTier === "judge" && calibrateAA ? { calibrateAA: true } : {}),
            ...(pendingArtifactSync ? { pendingArtifactSync } : {}),
            ...(Object.keys(configPatch).length > 0
              ? { configPatch: configPatch as M.RunConfigPatch }
              : {}),
            ...(applyMode !== undefined ? { applyMode } : {}),
            ...(researchMinDurChanged
              ? { researchMinDurationMs: nextManifest.research?.minDurationMs ?? null }
              : {}),
            ...(researchCooldownChanged
              ? {
                  researchNoProgressCooldownMs: nextManifest.research?.noProgressCooldownMs ?? null,
                }
              : {}),
            ...(researchTargetGradeChanged
              ? { researchTargetGrade: nextManifest.research?.targetGrade ?? null }
              : {}),
            ...(nextResearchQuestions !== undefined
              ? { researchQuestions: nextResearchQuestions }
              : {}),
            ...(reason !== undefined ? { reason } : {}),
            actor,
          });
          const committedRev = st().runs[runId]?.campaignRevision ?? 0;
          if (committedRev !== nextRev) {
            fail(
              "CONFLICT",
              `Revision conflict on run "${runId}": expected revision ${prevRev}, current revision is ${committedRev}.`,
            );
          }
          if (nextKbScope) {
            await kb.setRunScope(runId, {
              ownRunOnly: nextKbScope.ownRunOnly,
              collections: nextKbScope.collections,
            });
          }
          if (evTier === "judge") {
            const judgeScope = {
              runId,
              campaignId: run.campaignId,
              revision: nextRev,
              judgeEpoch: nextEpoch,
              changedFields: [...classification.changedFields],
              yamlSha256: nextYamlSha256,
            };
            await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},'runs.update_campaign.judge','runs:edit_judge',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(judgeScope)}::jsonb)`;
          }
          if (!(evTier === "judge" && calibrateAA)) {
            deps.onRunCampaignUpdated?.({
              runId,
              tier: evTier,
              applyMode,
              calibrateAA: false,
              epochBumped: classification.epochBumped,
              requiresRebaseline: classification.requiresRebaseline,
              judgeEpoch: nextEpoch,
              ...(pendingArtifactSync ? { artifactSyncRequired: true, pendingArtifactSync } : {}),
            });
          }
          if (applyMode === "apply_now" && !deps.onRunCampaignUpdated) {
            deps.onRunConfigUpdated?.(runId, applyMode);
          }
        }

        const resolvedNeedIds: S[] = [];
        if (resolveBlockingNeeds) {
          const eligibleNeeds = filt(
            st().needs,
            (n) => n.runId === runId && isEligibleConfigBlockerNeed(n),
          );
          for (const need of eligibleNeeds) {
            const resKind: M.NeedResolution = need.kind === "build_loop" ? "override" : "dismiss";
            await disp({
              type: "need.resolved",
              needId: need.needId,
              runId,
              resolution: resKind,
              note: reason || "Resolved via runs.update_campaign",
              actor,
            });
            resolvedNeedIds.push(need.needId);
          }
        }

        let resumed = false;
        const latestRun = st().runs[runId];
        if (resume && latestRun?.status === "paused") {
          await disp({
            type: "run.status_changed",
            runId,
            status: "running",
            reason: reason || "campaign_updated_resume",
            actor,
          });
          resumed = true;
        }

        const finalStatus = st().runs[runId]?.status ?? run.status;
        return {
          runId,
          dryRun: false,
          changed,
          revision: nextRev,
          previousRevision: prevRev,
          judgeEpoch: nextEpoch,
          previousJudgeEpoch: prevEpoch,
          epochBumped: classification.epochBumped,
          requiresRebaseline: classification.requiresRebaseline,
          appliedTier,
          changedFields: [...classification.changedFields],
          diff: classification.diff.map((d) => ({ ...d })),
          unifiedDiff,
          yaml: nextYaml,
          yamlSha256: nextYamlSha256,
          judgeContractDigest: nextJudgeDigest,
          status: finalStatus,
          resumed,
          resolvedNeedIds,
          warnings,
          ...(artifactSyncPreview?.length ? { artifactSyncPreview } : {}),
        };
      };
      return dryRun === true ? executeUpdate() : withRunCampaignLock(runId, executeUpdate);
    },
    "runs.confirm_bootstrap": async ({ runId, yaml, runtime, patch }, { actor }) => {
      const run = reqRun(runId);
      check(
        run.status === "awaiting_confirmation",
        "CONFLICT",
        `Run "${runId}" is not awaiting bootstrap confirmation.`,
      );
      const baseYaml = (yaml?.trim() ? yaml : run.bootstrap?.proposal?.yaml) ?? "";
      check(
        baseYaml.trim().length > 0,
        "VALIDATION_ERROR",
        "Campaign YAML is required to confirm.",
      );
      const p0 = parseCampaignYaml(baseYaml, { strict: true });
      if (!p0.valid || !p0.manifest) {
        return fail("VALIDATION_ERROR", p0.errors.join(" ") || "Invalid campaign YAML.");
      }
      const runtimeOverride = runtime !== undefined ? runtime : patch?.runtime;
      let finalYaml = baseYaml;
      if (runtimeOverride !== undefined) {
        const modeReqs = modeReqsFor(p0.mode);
        if (runtimeOverride !== null) {
          check(
            modeReqs.supportsRuntimeConfig,
            "VALIDATION_ERROR",
            `Mode "${p0.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
          );
          check(
            runtimeOverride.bootstrap !== true,
            "VALIDATION_ERROR",
            "Confirmed runtime cannot leave bootstrap: true unresolved.",
          );
        }
        const patchedManifest = applyCampaignManifestPatch(p0.manifest, {
          runtime: runtimeOverride,
        });
        finalYaml = patchCampaignYamlTopLevel(baseYaml, ["runtime"], patchedManifest);
      }
      const p = parseCampaignYaml(finalYaml, { strict: true });
      if (!p.valid || !p.manifest) {
        return fail("VALIDATION_ERROR", p.errors.join(" ") || "Invalid campaign YAML.");
      }
      if (p.manifest.runtime?.bootstrap === true) {
        return fail(
          "VALIDATION_ERROR",
          "Confirmed runtime cannot leave bootstrap: true unresolved.",
        );
      }
      if (p.manifest.runtime !== undefined && !modeReqsFor(p.mode).supportsRuntimeConfig) {
        return fail(
          "VALIDATION_ERROR",
          `Mode "${p.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
        );
      }
      if (p.manifest.mode === "hill_climb" && !p.manifest.run?.trim()) {
        return fail(
          "VALIDATION_ERROR",
          'Hill-climb campaign must define "run" before confirming bootstrap.',
        );
      }
      if (p.manifest.mode === "goal" && !p.manifest.goals?.length) {
        return fail("VALIDATION_ERROR", "Confirmed goal campaign must define at least one goal.");
      }
      const confirmedManifest = p.manifest;
      await assertSafeLocalRepoUrl(confirmedManifest.repo, "repo");
      await assertSafeLocalRepoUrl(
        confirmedManifest.judge?.hidden?.repo?.url,
        "judge.hidden.repo.url",
      );
      let nextPatch: M.RunConfigPatch | undefined;
      if (patch) {
        for (const k of Object.keys(patch)) {
          if (SECRET_PATCH_KEYS.has(k))
            fail("VALIDATION_ERROR", `Field "${k}" is not allowed in run config patch.`);
        }
        const { runtime: _dropRt, ...rawPatch } = patch as Record<S, unknown>;
        if (rawPatch.resources !== undefined) {
          rawPatch.resources = sanitizeResources(rawPatch.resources);
        }
        if (Object.keys(rawPatch).length > 0) {
          nextPatch = rawPatch as M.RunConfigPatch;
          if (patch.models && deps.providerStore) {
            const byId = await loadProvidersById();
            nextPatch = {
              ...nextPatch,
              models: validateModelsPatch(patch.models, byId),
            };
          }
        }
      }
      const effectiveRes =
        (nextPatch?.resources as M.ResourceAllocation | undefined) ??
        run.config.resources ??
        confirmedManifest.resources;
      assertComputePool(st(), p.mode, confirmedManifest.device, effectiveRes, {
        excludeRunId: runId,
        checkHeadroomOnAttached: true,
      });
      let confirmedRaw: Record<S, unknown> = {};
      try {
        confirmedRaw = parseSimpleYaml(finalYaml);
      } catch {
        confirmedRaw = {};
      }
      await disp({
        type: "run.bootstrap_confirmed",
        runId,
        yaml: finalYaml,
        yamlSha256: sha256Hex(finalYaml),
        judgeContractDigest: computeJudgeDigest(confirmedManifest, confirmedRaw),
        ...(nextPatch ? { config: nextPatch } : {}),
        actor,
      });
      return { runId, status: "running" as const, yaml: finalYaml };
    },
    "runs.retry_bootstrap": async ({ runId, feedback, models }, { actor }) => {
      const run = reqRun(runId);
      check(
        run.status === "awaiting_confirmation" || run.status === "bootstrapping",
        "CONFLICT",
        `Run "${runId}" is not in bootstrap.`,
      );
      if (models !== undefined) {
        let nextModels = models;
        if (nextModels && deps.providerStore) {
          const byId = await loadProvidersById();
          nextModels = validateModelsPatch(nextModels, byId);
        }
        await disp({
          type: "run.config_updated",
          runId,
          patch: { models: nextModels },
          actor,
        });
      }
      const res = await disp({
        type: "run.bootstrap_retry",
        runId,
        ...(feedback !== undefined ? { feedback } : {}),
        actor,
      });
      const attempt =
        res.state.runs[runId]?.bootstrap?.attempt ?? (run.bootstrap?.attempt ?? 0) + 1;
      return { runId, status: "bootstrapping" as const, attempt };
    },
    "runs.directives_mutate": ({ runId, ...body }, { auth, nowMs }) =>
      RD.mutateRunDirectives({
        record,
        door,
        auth,
        runId,
        body,
        nowMs,
      }),
    "runs.bootstrap_log": async ({ runId }) => {
      const logRes = (await deps.getBootstrapLog?.(runId)) ?? { entries: [] };
      return { runId, entries: [...logRes.entries] };
    },
    "runs.set_frontier": async ({ runId, attemptId, laneId, reason }, { actor }) => {
      const run = reqRun(runId);
      check(
        run.mode === "goal",
        "VALIDATION_ERROR",
        'Action "runs.set_frontier" is only supported for Goal runs.',
      );
      check(
        !M.isTerminalRun(run),
        "CONFLICT",
        `Run "${runId}" is ${run.status} and cannot update its frontier.`,
      );
      if (attemptId !== null) {
        const att = reqAtt(runId, attemptId);
        check(
          att.status !== "invalidated" && att.status !== "aborted",
          "VALIDATION_ERROR",
          `Attempt "${attemptId}" is ${att.status} and cannot be pinned as frontier.`,
        );
        check(
          att.status !== "held",
          "CONFLICT",
          `Attempt "${attemptId}" is held awaiting approval and cannot be pinned as frontier.`,
        );
        const runEpoch = run.judgeEpoch ?? 1;
        const attEpoch = att.verdicts.at(-1)?.judgeEpoch ?? att.judgeEpoch ?? 1;
        check(
          attEpoch === runEpoch,
          "CONFLICT",
          `Attempt "${attemptId}" belongs to Epoch ${attEpoch} (current Epoch is ${runEpoch}).`,
        );
      }
      const res = await disp({
        type: "run.frontier_updated",
        runId,
        attemptId,
        ...(laneId !== undefined ? { laneId } : {}),
        ...(reason !== undefined ? { reason } : {}),
        actor,
      });
      const updated = must(res.state.runs[runId], `Run "${runId}" not found.`);
      const laneState = laneId !== undefined ? updated.lanes[laneId] : undefined;
      const pinnedBaseAttemptId =
        laneId !== undefined
          ? (laneState?.pinnedBaseAttemptId ?? null)
          : (updated.pinnedBaseAttemptId ?? null);
      const frontierAttemptId =
        laneId !== undefined
          ? (laneState?.pinnedBaseAttemptId ?? updated.frontierAttemptId ?? null)
          : (updated.frontierAttemptId ?? null);
      return {
        runId,
        pinnedBaseAttemptId,
        frontierAttemptId,
        frontierGeneration: updated.frontierGeneration ?? 0,
        ...(laneId !== undefined ? { laneId } : {}),
      };
    },
    "runs.trigger_teacher": async ({ runId, topic, laneId }, { nowMs }) => {
      const run = reqRun(runId);
      check(
        run.status === "running",
        "CONFLICT",
        `Run "${runId}" is ${run.status} and cannot trigger Teacher.`,
      );
      check(!run.advisorsPaused, "CONFLICT", `Advisors are paused on run "${runId}".`);
      if (laneId !== undefined) {
        check(
          M.isConfiguredWorkerLaneId(run, laneId),
          "VALIDATION_ERROR",
          `Lane "${laneId}" is not a valid worker lane on run "${runId}".`,
        );
      }
      if (run.teacherRun !== undefined && nowMs < run.teacherRun.leaseUntil) {
        return {
          triggered: false,
          runId,
          reason: "already_running",
          token: run.teacherRun.token,
        };
      }
      const cleanTopic = topic?.trim() || undefined;
      const reason = cleanTopic ? "manual_topic" : "manual";
      const cfg = M.resolveBreakerConfig(run.config);
      const token = `teacher:${runId}:manual:${nowMs.toString(36)}:${randomBytes(3).toString("hex")}`;
      const leaseUntil = nowMs + cfg.teacherLeaseMs;
      const res = await disp({
        type: "teacher.triggered",
        runId,
        token,
        leaseUntil,
        reason,
        ...(laneId !== undefined ? { targetId: laneId } : {}),
        ...(cleanTopic ? { focusTopic: cleanTopic } : {}),
      });
      const updated = res.state.runs[runId];
      if (updated?.teacherRun && updated.teacherRun.token !== token) {
        return {
          triggered: false,
          runId,
          reason: "already_running",
          token: updated.teacherRun.token,
        };
      }
      return {
        triggered: true,
        runId,
        reason,
        token,
      };
    },
    "runs.reset_lane": (inp, ctx) => {
      const { runId, laneId, mode = "fresh_session", note, reason, idempotencyKey } = inp;
      const [{ actor, nowMs }, ik] = [ctx, idempotencyKey?.trim()];
      const [n, rsn] = [note?.trim() || undefined, reason?.trim() || undefined];
      const key = ik ? [actor.principalId, runId, ik].join("\0") : "";
      const fp = key ? [laneId, mode, n ?? "", rsn ?? ""].join("\0") : "";
      const hit = key ? resetIdem.get(key) : undefined;
      if (hit) {
        check(hit.fp === fp, "CONFLICT", "Idempotency key reused with different parameters.");
        return hit.p;
      }
      const req = { runId, laneId, mode, ...(n ? { note: n } : {}) };
      const fbOpts = { runId, mode, actor, reason: rsn };
      const run = deps.onLaneReset
        ? deps.onLaneReset({ ...req, ...(rsn && { reason: rsn }), actor, nowMs })
        : executeLaneResetPlan(record, validateLaneResetRequest(st(), req), fbOpts).then(
            (lanes) => ({ runId, mode, lanes }),
          );
      if (!key) return run;
      if (resetIdem.size >= 256) {
        const oldest = resetIdem.keys().next().value;
        if (oldest !== undefined) resetIdem.delete(oldest);
      }
      const p = run.catch((e) => {
        resetIdem.delete(key);
        throw e;
      });
      resetIdem.set(key, { fp, p });
      return p;
    },
    "ideas.list": ({
      runId,
      status,
      priority,
      producerKind,
      targetGoalId,
      laneId,
      limit,
      order,
    }) => {
      reqRun(runId);
      let items = Object.values(st().ideas).filter((idea) => {
        if (idea.runId !== runId) return false;
        if (status !== undefined && idea.status !== status) return false;
        if (priority !== undefined && idea.priority !== priority) return false;
        if (producerKind !== undefined && idea.provenance.producerKind !== producerKind)
          return false;
        if (laneId !== undefined && idea.laneId !== laneId) return false;
        if (targetGoalId !== undefined) {
          if (idea.payload.mode !== "goal") return false;
          if (!idea.payload.targetGoalIds?.includes(targetGoalId)) return false;
        }
        return true;
      });
      const total = items.length;
      if (order === "newest") {
        items = [...items].sort(
          (a, b) => b.enqueuedAt - a.enqueuedAt || a.ideaId.localeCompare(b.ideaId),
        );
      } else if (order === "oldest") {
        items = [...items].sort(
          (a, b) => a.enqueuedAt - b.enqueuedAt || a.ideaId.localeCompare(b.ideaId),
        );
      } else {
        items = [...items].sort((a, b) => {
          const rankDiff = M.IDEA_PRIORITY_RANK[b.priority] - M.IDEA_PRIORITY_RANK[a.priority];
          if (rankDiff !== 0) return rankDiff;
          const scoreDiff = (b.score ?? -1) - (a.score ?? -1);
          if (scoreDiff !== 0) return scoreDiff;
          const endDiff = b.endorsements - a.endorsements;
          if (endDiff !== 0) return endDiff;
          const timeDiff = a.enqueuedAt - b.enqueuedAt;
          if (timeDiff !== 0) return timeDiff;
          return a.ideaId.localeCompare(b.ideaId);
        });
      }
      const sliced = limit !== undefined ? items.slice(0, limit) : items;
      return { runId, ideas: sliced.map(toIdeaOut), total };
    },
    "ideas.enqueue": async (input, { actor, auth }) => {
      const run = reqRun(input.runId);
      check(
        !M.isTerminalRun(run),
        "CONFLICT",
        `Run "${input.runId}" is ${run.status} and cannot accept new ideas.`,
      );
      let payload: M.IdeaPayload;
      if (input.payload) {
        check(
          input.payload.mode === run.mode,
          "VALIDATION_ERROR",
          `Idea payload mode "${input.payload.mode}" does not match run mode "${run.mode}".`,
        );
        payload = input.payload;
      } else if (run.mode === "goal") {
        payload = {
          mode: "goal",
          ...(input.targetGoalIds?.length ? { targetGoalIds: [...input.targetGoalIds] } : {}),
          ...(input.baseAttemptId !== undefined ? { baseAttemptId: input.baseAttemptId } : {}),
          ...(input.forceBase === true ? { forceBase: true } : {}),
          ...(input.filesHint?.length ? { filesHint: [...input.filesHint] } : {}),
          ...(input.strategyTag !== undefined ? { strategyTag: input.strategyTag } : {}),
        };
      } else if (run.mode === "hill_climb") {
        payload = {
          mode: "hill_climb",
          ...(input.hypothesis !== undefined ? { hypothesis: input.hypothesis } : {}),
          ...(input.expectedDirection !== undefined
            ? { expectedDirection: input.expectedDirection }
            : {}),
          ...(input.baseAttemptId !== undefined ? { baseAttemptId: input.baseAttemptId } : {}),
          ...(input.filesHint?.length ? { filesHint: [...input.filesHint] } : {}),
        };
      } else {
        payload = {
          mode: "research",
          ...(input.questionId !== undefined ? { questionId: input.questionId } : {}),
          ...(input.hypothesisId !== undefined ? { hypothesisId: input.hypothesisId } : {}),
          ...(input.researchPath !== undefined ? { researchPath: input.researchPath } : {}),
          ...(input.seedUrls?.length ? { seedUrls: [...input.seedUrls] } : {}),
          ...(input.stance !== undefined ? { stance: input.stance } : {}),
        };
      }
      const isOwner = isOwnerSessionAuth(auth);
      const requestedKind = input.producerKind;
      const producerKind: M.IdeaProducerKind =
        requestedKind === "thermy"
          ? "thermy"
          : requestedKind === "mcp"
            ? "mcp"
            : isOwner
              ? "owner"
              : "mcp";
      const provenance: M.IdeaProvenance = {
        producerKind,
        producerId: actor.principalId,
        actor,
        ...(input.novel ? { novel: true } : {}),
      };
      const dedupeKey = M.computeIdeaDedupeKey(run.mode, input.title, payload);
      const curIdeas = st().ideas;
      const existingBefore = Object.values(curIdeas).find(
        (cur) =>
          cur.runId === input.runId &&
          cur.dedupeKey === dedupeKey &&
          (cur.status === "queued" || cur.status === "claimed"),
      );
      const requestedIdeaId = input.ideaId?.trim() || undefined;
      if (requestedIdeaId && curIdeas[requestedIdeaId]) {
        const same = curIdeas[requestedIdeaId];
        check(
          same.runId === input.runId,
          "CONFLICT",
          `Idea "${requestedIdeaId}" already exists on another run.`,
        );
        return { idea: toIdeaOut(same), deduplicated: true };
      }
      const res = await disp({
        type: "idea.enqueued",
        runId: input.runId,
        ...(requestedIdeaId ? { ideaId: requestedIdeaId } : {}),
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        priority: input.priority,
        ...(input.score !== undefined ? { score: input.score } : {}),
        ...(input.laneId !== undefined ? { laneId: input.laneId } : {}),
        payload,
        provenance,
        dedupeKey,
      });
      const finalIdea =
        (existingBefore ? res.state.ideas[existingBefore.ideaId] : undefined) ??
        (requestedIdeaId ? res.state.ideas[requestedIdeaId] : undefined) ??
        Object.values(res.state.ideas).find(
          (cur) =>
            cur.runId === input.runId &&
            cur.dedupeKey === dedupeKey &&
            (cur.status === "queued" || cur.status === "claimed"),
        );
      return {
        idea: toIdeaOut(must(finalIdea, "Failed to enqueue idea.")),
        deduplicated: Boolean(existingBefore),
      };
    },
    "ideas.update": async (input) => {
      const run = reqRun(input.runId);
      check(
        !M.isTerminalRun(run),
        "CONFLICT",
        `Run "${input.runId}" is ${run.status} and cannot update ideas.`,
      );
      const prev = must(st().ideas[input.ideaId], `Idea "${input.ideaId}" not found.`);
      check(prev.runId === input.runId, "NOT_FOUND", `Idea "${input.ideaId}" not found.`);
      check(
        prev.status === "queued",
        "CONFLICT",
        `Idea "${input.ideaId}" is "${prev.status}" and can only be updated while queued.`,
      );
      let nextPayload: M.IdeaPayload | undefined;
      if (input.payload) {
        check(
          input.payload.mode === run.mode,
          "VALIDATION_ERROR",
          `Idea payload mode "${input.payload.mode}" does not match run mode "${run.mode}".`,
        );
        nextPayload = input.payload;
      } else if (input.targetGoalIds !== undefined || input.filesHint !== undefined) {
        if (prev.payload.mode === "goal") {
          nextPayload = {
            ...prev.payload,
            ...(input.targetGoalIds !== undefined
              ? { targetGoalIds: [...input.targetGoalIds] }
              : {}),
            ...(input.filesHint !== undefined ? { filesHint: [...input.filesHint] } : {}),
          };
        } else if (prev.payload.mode === "hill_climb" && input.filesHint !== undefined) {
          nextPayload = { ...prev.payload, filesHint: [...input.filesHint] };
        }
      }
      const res = await disp({
        type: "idea.updated",
        runId: input.runId,
        ideaId: input.ideaId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.score !== undefined ? { score: input.score } : {}),
        ...(input.laneId !== undefined ? { laneId: input.laneId } : {}),
        ...(nextPayload !== undefined ? { payload: nextPayload } : {}),
      });
      const updated = must(res.state.ideas[input.ideaId], `Idea "${input.ideaId}" not found.`);
      return { idea: toIdeaOut(updated) };
    },
    "ideas.dismiss": async ({ runId, ideaId, reason, supersededByIdeaId }, { nowMs }) => {
      reqRun(runId);
      const prev = must(st().ideas[ideaId], `Idea "${ideaId}" not found.`);
      check(prev.runId === runId, "NOT_FOUND", `Idea "${ideaId}" not found.`);
      check(
        !M.isTerminalIdeaStatus(prev.status),
        "CONFLICT",
        `Idea "${ideaId}" is already "${prev.status}".`,
      );
      const res = await disp({
        type: "idea.dismissed",
        runId,
        ideaId,
        reason,
        ...(supersededByIdeaId !== undefined ? { supersededByIdeaId } : {}),
      });
      const after: M.IdeaState = res.state.ideas[ideaId] ?? {
        ...prev,
        status: supersededByIdeaId ? "superseded" : "dismissed",
        dismissedReason: reason,
        ...(supersededByIdeaId !== undefined ? { supersededByIdeaId } : {}),
        dismissedAt: nowMs,
        updatedAt: nowMs,
      };
      return { idea: toIdeaOut(after) };
    },
    "attempts.list": async (
      { runId, limit, offset, order, status, epoch, compact },
      { grant, actor, auth, nowMs },
    ) => {
      const curState = st();
      const stateIdx = getControlStateIndex(curState);
      const run = requireScopedRun(curState, runId, grant, actor, auth.callerKind, nowMs);
      let list: readonly M.AttemptState[] = stateIdx.attemptsByRun.get(runId) ?? EMPTY_ATTEMPTS;
      if (status !== undefined) {
        list = list.filter((a) => a.status === status);
      }
      if (epoch !== undefined) {
        list = list.filter((a) => (a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) === epoch);
      }
      const total = list.length;
      const ordered = order === "desc" ? [...list].reverse() : list;
      const start = offset ?? 0;
      const arr = limit !== undefined ? ordered.slice(start, start + limit) : ordered.slice(start);
      const hasMore = start + arr.length < total;
      const isCompact = compact === true;

      const jobsByAtt = new Map<S, M.JobState[]>();
      for (const j of stateIdx.jobsByRun.get(runId) ?? EMPTY_JOBS_LIST) {
        if (!j.attemptId || j.kind === "worker_preview") continue;
        const bucket = jobsByAtt.get(j.attemptId);
        if (bucket) bucket.push(j);
        else jobsByAtt.set(j.attemptId, [j]);
      }

      // Only scan `thermite_events` when legacy pre-timestamp attempts/jobs in this page lack
      // reducer-stamped `submittedAt` or `dispatchedAt`/`finishedAt`.
      let needsLegacyEventScan = false;
      for (const a of arr) {
        if (a.submittedAt === undefined) {
          needsLegacyEventScan = true;
          break;
        }
        const attJobs = jobsByAtt.get(a.attemptId) ?? EMPTY_JOBS_LIST;
        const stepJob = [...attJobs].reverse().find((j) => j.stepResults?.length);
        const latestJob = stepJob ?? attJobs.at(-1);
        const hasStepDurs = Boolean(
          latestJob?.stepResults?.some(
            (sr) =>
              typeof sr.durationMs === "number" &&
              Number.isFinite(sr.durationMs) &&
              sr.durationMs >= 0,
          ),
        );
        if (
          latestJob &&
          !hasStepDurs &&
          (latestJob.dispatchedAt === undefined ||
            (latestJob.status === "finished" && latestJob.finishedAt === undefined))
        ) {
          needsLegacyEventScan = true;
          break;
        }
      }

      const pricingSettings = await loadPricingSettings();
      const modelSubCost = pricingSettings.modelSubscriptionCostWithApiPricing;
      const [campaigns, evRows, providersById] = await Promise.all([
        loadCampaignMeta(run.campaignId),
        needsLegacyEventScan
          ? q`SELECT type, payload->>'attemptId' AS attempt_id, payload->>'jobId' AS job_id, at FROM thermite_events WHERE run_id=${runId} AND type IN ('attempt.submitted','job.dispatched','job.finished')`
          : Promise.resolve<Row[]>([]),
        loadProvidersById(),
      ]);
      const effectiveCostByAtt = await loadEffectiveAttemptCostByRun(
        runId,
        arr.map((a) => a.attemptId),
        modelSubCost,
        curState,
        providersById,
      );
      const createdAtMsByAtt = new Map<S, number>();
      const jobDispatchedAt = new Map<S, number>();
      const jobFinishedAt = new Map<S, number>();
      for (const row of evRows) {
        const typ = str(row.type);
        const at = Number(row.at);
        if (!Number.isFinite(at)) continue;
        if (typ === "attempt.submitted") {
          const aid = row.attempt_id == null ? "" : str(row.attempt_id);
          if (aid && !createdAtMsByAtt.has(aid)) createdAtMsByAtt.set(aid, at);
        } else if (typ === "job.dispatched") {
          const jid = row.job_id == null ? "" : str(row.job_id);
          if (jid && !jobDispatchedAt.has(jid)) jobDispatchedAt.set(jid, at);
        } else if (typ === "job.finished") {
          const jid = row.job_id == null ? "" : str(row.job_id);
          if (jid) jobFinishedAt.set(jid, at);
        }
      }
      const pickStepMetrics = (
        raw: M.MetricSamples | undefined,
      ): JobStepResultOut["metrics"] | undefined => {
        if (!raw) return undefined;
        const extraEntries = Object.entries(raw.extra ?? {})
          .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
          .slice(0, 32);
        const values = raw.values
          ?.filter((v) => typeof v === "number" && Number.isFinite(v))
          .slice(0, 64);
        const primary =
          typeof raw.primary === "number" && Number.isFinite(raw.primary) ? raw.primary : undefined;
        const out = {
          ...(primary !== undefined ? { primary } : {}),
          ...(raw.unit !== undefined ? { unit: raw.unit } : {}),
          ...(values?.length ? { values } : {}),
          ...(extraEntries.length ? { extra: Object.fromEntries(extraEntries) } : {}),
        };
        return Object.keys(out).length ? out : undefined;
      };
      const mapStepResults = (
        raw: readonly M.JobStepResult[] | undefined,
      ): JobStepResultOut[] | undefined => {
        if (!raw?.length) return undefined;
        return raw.slice(0, 64).map((sr) => {
          const metrics = pickStepMetrics(sr.metrics);
          return {
            id: sr.id,
            kind: sr.kind,
            outcome: sr.outcome,
            ...(sr.exitCode !== undefined ? { exitCode: sr.exitCode } : {}),
            ...(typeof sr.durationMs === "number" &&
            Number.isFinite(sr.durationMs) &&
            sr.durationMs >= 0
              ? { durationMs: Math.trunc(sr.durationMs) }
              : {}),
            ...(metrics !== undefined ? { metrics } : {}),
            ...(sr.errorHash !== undefined ? { errorHash: sr.errorHash } : {}),
            ...(sr.error !== undefined ? { error: sr.error } : {}),
            ...(sr.detail !== undefined ? { detail: sr.detail } : {}),
          };
        });
      };
      const frontierIds = new Set<S>();
      if (run.mode === "goal") {
        if (run.frontierAttemptId) frontierIds.add(run.frontierAttemptId);
        if (run.bestFrontierAttemptId) frontierIds.add(run.bestFrontierAttemptId);
        for (const lane of Object.values(run.lanes)) {
          if (lane.frontierAttemptId) frontierIds.add(lane.frontierAttemptId);
        }
      }
      const manifest = effManifest(run, campaigns);
      const primaryEnabled = Prog.hasPrimaryMetric(run.mode, manifest);
      const direction = manifest?.score?.direction;
      return {
        attempts: arr.map((a) => {
          const m = extractAttemptMetrics(a, direction, run.mode);
          const extraMetrics = isCompact ? undefined : Prog.extractAttemptExtraMetrics(a);
          const goalChecks = Prog.extractAttemptGoalChecks(a);
          const submittedMs = a.submittedAt ?? createdAtMsByAtt.get(a.attemptId);
          const createdAt =
            submittedMs !== undefined
              ? iso(submittedMs)
              : a.verdicts[0]?.judgedAt !== undefined
                ? iso(a.verdicts[0].judgedAt)
                : undefined;
          const lastVerdict = a.verdicts.at(-1);
          const attJobs = jobsByAtt.get(a.attemptId) ?? [];
          const stepJob = [...attJobs].reverse().find((j) => j.stepResults?.length);
          const latestJob = stepJob ?? attJobs.at(-1);
          const stepResults = isCompact ? undefined : mapStepResults(latestJob?.stepResults);
          let durationMs: number | undefined;
          const stepDurs = (latestJob?.stepResults ?? [])
            .map((sr) => sr.durationMs)
            .filter((d): d is number => typeof d === "number" && Number.isFinite(d) && d >= 0);
          if (stepDurs.length > 0) {
            durationMs = Math.trunc(stepDurs.reduce((sum, d) => sum + d, 0));
          } else if (latestJob) {
            const jStart = latestJob.dispatchedAt ?? jobDispatchedAt.get(latestJob.jobId);
            const jEnd = latestJob.finishedAt ?? jobFinishedAt.get(latestJob.jobId);
            if (jStart !== undefined && jEnd !== undefined && jEnd >= jStart) {
              durationMs = Math.trunc(jEnd - jStart);
            }
          }
          if (
            durationMs === undefined &&
            submittedMs !== undefined &&
            lastVerdict?.judgedAt !== undefined &&
            lastVerdict.judgedAt >= submittedMs
          ) {
            durationMs = Math.trunc(lastVerdict.judgedAt - submittedMs);
          }
          const frontierStage =
            run.mode === "goal" && a.verdict
              ? M.extractGoalProgressVector(a.verdict, latestJob?.stepResults).stage
              : undefined;
          const attExt = a as M.AttemptState & {
            ideaId?: S;
            targetGoalIds?: readonly S[];
          };
          const effectiveAttemptUsage = applyEffectiveUsageCost(
            a.usage,
            effectiveCostByAtt.get(a.attemptId),
            modelSubCost,
            a.model
              ? {
                  modelId: a.model.modelId,
                  providerId: a.model.providerId,
                }
              : undefined,
            providersById,
          );
          return {
            attemptId: a.attemptId,
            runId: a.runId,
            laneId: a.laneId,
            commitRef: a.commitRef,
            summary: a.summary,
            status: a.status,
            promoted: a.status === "promoted",
            ...(a.parentId !== undefined ? { parentId: a.parentId } : {}),
            ...(a.baseCommitRef !== undefined ? { baseCommitRef: a.baseCommitRef } : {}),
            ...(a.judgePlugin !== undefined ? { judgePlugin: a.judgePlugin } : {}),
            ...(a.verdict?.outcome !== undefined ? { verdictOutcome: a.verdict.outcome } : {}),
            ...(primaryEnabled && m.metricDelta !== undefined
              ? { metricDelta: m.metricDelta }
              : {}),
            ...(m.baselinePrimary !== undefined ? { baselinePrimary: m.baselinePrimary } : {}),
            ...(m.candidatePrimary !== undefined ? { candidatePrimary: m.candidatePrimary } : {}),
            ...(a.verdict?.summary !== undefined ? { verdictSummary: a.verdict.summary } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(a.model !== undefined ? { model: a.model } : {}),
            ...(effectiveAttemptUsage !== undefined ? { usage: effectiveAttemptUsage } : {}),
            campaignRevision: lastVerdict?.campaignRevision ?? a.campaignRevision ?? 0,
            judgeEpoch: lastVerdict?.judgeEpoch ?? a.judgeEpoch ?? 1,
            ...(lastVerdict?.judgeDigest !== undefined
              ? { judgeDigest: lastVerdict.judgeDigest }
              : {}),
            ...(lastVerdict?.runtimeImageDigest !== undefined || a.runtimeImageDigest !== undefined
              ? { runtimeImageDigest: lastVerdict?.runtimeImageDigest ?? a.runtimeImageDigest }
              : {}),
            ...(extraMetrics ? { extraMetrics } : {}),
            ...(goalChecks ? { goalChecks } : {}),
            ...(latestJob?.outcome !== undefined ? { jobOutcome: latestJob.outcome } : {}),
            ...(a.abortedReason !== undefined ? { abortedReason: a.abortedReason } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(stepResults ? { stepResults } : {}),
            ...(latestJob?.error !== undefined ? { jobError: latestJob.error } : {}),
            ...(attExt.ideaId !== undefined ? { ideaId: attExt.ideaId } : {}),
            ...(attExt.targetGoalIds?.length
              ? { targetGoalIds: [...attExt.targetGoalIds.slice(0, 64)] }
              : {}),
            ...(run.mode === "goal" ? { isFrontier: frontierIds.has(a.attemptId) } : {}),
            ...(frontierStage !== undefined ? { frontierStage } : {}),
          };
        }),
        total,
        hasMore,
      };
    },
    "attempts.diff": async ({ runId, attemptId, compareTo }, { grant, actor, auth, nowMs }) => {
      requireScopedRun(st(), runId, grant, actor, auth.callerKind, nowMs);
      const res = await RD.getAttemptDiff({
        sql: q,
        record,
        reposDir: deps.reposDir,
        runId,
        attemptId,
        ...(compareTo !== undefined ? { compareTo } : {}),
      });
      return { ...res, files: [...res.files] };
    },
    "attempts.logs": async (input, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const run = st().runs[input.runId];
      if (!run) {
        if (!scopeCtx.unrestricted) {
          return fail("FORBIDDEN", `Run "${input.runId}" is outside grant scope.`);
        }
        return fail("NOT_FOUND", `Run "${input.runId}" not found.`);
      }
      const dec = evalRunPolicy(grant, actor, auth.callerKind, "runs:read", run, nowMs);
      if (!dec.ok) return fail(dec.code, dec.reason);
      return telemetry.getAttemptLogs(input, scopeCtx);
    },
    "attempts.artifacts": async ({ runId, attemptId }, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const curState = st();
      const run = curState.runs[runId];
      if (!run) {
        if (!scopeCtx.unrestricted) {
          return fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
        }
        return fail("NOT_FOUND", `Run "${runId}" not found.`);
      }
      const dec = evalRunPolicy(grant, actor, auth.callerKind, "runs:read", run, nowMs);
      if (!dec.ok) return fail(dec.code, dec.reason);
      const att = curState.attempts[attemptId];
      if (!att || att.runId !== runId) {
        return fail("NOT_FOUND", `Attempt "${attemptId}" not found in run "${runId}".`);
      }
      if (!deps.attemptArtifacts) return { artifacts: [] };
      const artifacts = await deps.attemptArtifacts.listForAttempt(runId, attemptId);
      return { artifacts: [...artifacts] };
    },
    "attempts.artifact_get": async ({ runId, attemptId, name }, { grant, actor, nowMs, auth }) => {
      const scopeCtx = buildTelemetryScope(grant, nowMs, auth.callerKind);
      const curState = st();
      const run = curState.runs[runId];
      if (!run) {
        if (!scopeCtx.unrestricted) {
          return fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
        }
        return fail("NOT_FOUND", `Run "${runId}" not found.`);
      }
      const dec = evalRunPolicy(grant, actor, auth.callerKind, "runs:read", run, nowMs);
      if (!dec.ok) return fail(dec.code, dec.reason);
      const att = curState.attempts[attemptId];
      if (!att || att.runId !== runId) {
        return fail("NOT_FOUND", `Attempt "${attemptId}" not found in run "${runId}".`);
      }
      if (!deps.attemptArtifacts) {
        return fail("NOT_FOUND", `Artifact "${name}" not found for attempt "${attemptId}".`);
      }
      const rec = await deps.attemptArtifacts.readForAttempt(runId, attemptId, name);
      if (!rec) {
        return fail("NOT_FOUND", `Artifact "${name}" not found for attempt "${attemptId}".`);
      }
      return {
        runId: rec.runId,
        attemptId: rec.attemptId,
        name: rec.name,
        sha256: rec.sha256,
        bytes: rec.bytes,
        mime: rec.mime,
        encoding: "base64" as const,
        contentBase64: rec.data.toString("base64"),
        createdAt: rec.createdAt,
      };
    },
    "attempts.rejudge": async ({ runId, attemptId, reason }, { actor }) => {
      reqAtt(runId, attemptId);
      const ev = { type: "attempt.rejudge_requested" as const, runId, attemptId, reason, actor };
      const ef = (await disp(ev)).effects.find((e) => e.kind === "dispatch_job");
      return { attemptId, runId, jobId: ef ? ef.job.jobId : `queued:${attemptId}` };
    },
    "attempts.invalidate": async ({ runId, attemptId, reason }, { actor }) => {
      reqAtt(runId, attemptId);
      await disp({ type: "attempt.invalidated", runId, attemptId, reason, actor });
      return { attemptId, runId, invalidated: true };
    },
    "promotions.approve": async ({ runId, attemptId }, { actor }) => {
      const run = reqRun(runId);
      const a = reqAtt(runId, attemptId);
      if (M.isTerminalRun(run)) {
        fail(
          "CONFLICT",
          `Run "${runId}" is ${run.status}; attempts cannot be promoted on a terminal run.`,
        );
      }
      if (a.pendingNeedId) {
        const need = st().needs[a.pendingNeedId];
        const kindLabel = need ? need.kind : "hold";
        fail(
          "CONFLICT",
          `Attempt "${attemptId}" is held by open Need "${a.pendingNeedId}" (${kindLabel}). First call needs.resolve({ needId: "${a.pendingNeedId}", runId: "${runId}", resolution: "approve" }) (or resolution: "override") to clear the hold to status "judged", then call promotions.approve({ runId: "${runId}", attemptId: "${attemptId}" }).`,
        );
      }
      if (run.pendingAudits[attemptId]) {
        fail(
          "CONFLICT",
          `Attempt "${attemptId}" is awaiting an in-flight Auditor review; wait for the audit to finish or resolve any resulting audit_hold Need before calling promotions.approve.`,
        );
      }
      const runEpoch = run.judgeEpoch ?? 1;
      const attEpoch = a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1;
      if (
        (a.status === "judged" || a.status === "promoted") &&
        a.verdicts.length > 0 &&
        attEpoch !== runEpoch
      ) {
        fail(
          "CONFLICT",
          `Attempt "${attemptId}" was judged under Epoch ${attEpoch}; rejudge under current Epoch ${runEpoch} (attempts.rejudge) before promoting.`,
        );
      }
      if (run.mode === "goal" && run.championAttemptId !== undefined) {
        fail(
          "CONFLICT",
          `Goal run "${runId}" already has champion attempt "${run.championAttemptId}"; invalidate it before promoting "${attemptId}".`,
        );
      }
      if (a.status === "promoted" && run.championAttemptId === attemptId) {
        fail(
          "CONFLICT",
          `Attempt "${attemptId}" is already the active champion of run "${runId}".`,
        );
      }
      if (a.verdicts.length === 0) {
        fail(
          "CONFLICT",
          `Attempt "${attemptId}" has no Judge verdict yet (status: "${a.status}"); wait for judging to finish before promoting.`,
        );
      }
      const canPromoteStatus =
        a.status === "judged" ||
        (a.status === "promoted" &&
          run.championAttemptId !== attemptId &&
          a.rejudges.some((rj) => rj.judgeEpoch === runEpoch));
      if (!canPromoteStatus) {
        fail(
          "CONFLICT",
          a.status === "promoted"
            ? `Attempt "${attemptId}" is already promoted and has no rejudge verdict under current Epoch ${runEpoch}; run attempts.rejudge first before re-promoting.`
            : `Attempt "${attemptId}" has status "${a.status}" and cannot be promoted (must have status "judged" with no blocking Need or pending audit).`,
        );
      }
      const ev1 = { type: "attempt.promoted" as const, runId, attemptId, commitRef: a.commitRef };
      await disp({ ...ev1, metricDelta: a.metricDelta ?? a.verdict?.metricDelta ?? 0, actor });
      const postState = st();
      const promoted =
        postState.attempts[attemptId]?.status === "promoted" &&
        postState.runs[runId]?.championAttemptId === attemptId;
      check(
        promoted,
        "CONFLICT",
        `Attempt "${attemptId}" could not be promoted (attempt status: "${postState.attempts[attemptId]?.status ?? a.status}", run status: "${postState.runs[runId]?.status ?? run.status}").`,
      );
      return { attemptId, runId, promoted: true as const };
    },
    "needs.list": async (
      { runId: r, needId: rawNeedId, status: s, limit, offset },
      { grant, actor, auth, nowMs },
    ) => {
      const state = st();
      const stateIdx = getControlStateIndex(state);
      if (r) {
        const targetRun = state.runs[r];
        const dec = targetRun
          ? evalRunPolicy(grant, actor, auth.callerKind, "runs:read", targetRun, nowMs)
          : evaluatePolicy(
              grant,
              {
                capability: "runs:read",
                principalId: actor.principalId,
                ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
                runId: r,
              },
              nowMs,
            );
        if (!dec.ok) fail(dec.code, dec.reason);
      }
      const targetNeedId = rawNeedId !== undefined ? normalizeInboxItemRef(rawNeedId) : undefined;
      const candidateNeeds =
        targetNeedId !== undefined
          ? targetNeedId && state.needs[targetNeedId]
            ? [state.needs[targetNeedId]]
            : EMPTY_NEEDS_LIST
          : r
            ? s === "open"
              ? (stateIdx.openNeedsByRun.get(r) ?? EMPTY_NEEDS_LIST)
              : (stateIdx.needsByRun.get(r) ?? EMPTY_NEEDS_LIST)
            : Object.values(state.needs);
      const visibleAll = candidateNeeds.filter((n) => {
        if (r && n.runId !== r) return false;
        if (s && n.status !== s) return false;
        if (!grant.scope?.runIds && !grant.scope?.campaignIds) return true;
        const run = state.runs[n.runId];
        const dec = run
          ? evalRunPolicy(grant, actor, auth.callerKind, "runs:read", run, nowMs)
          : evaluatePolicy(
              grant,
              {
                capability: "runs:read",
                principalId: actor.principalId,
                ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
                runId: n.runId,
              },
              nowMs,
            );
        return dec.ok;
      });
      const start = offset ?? 0;
      const visibleNeeds =
        limit !== undefined ? visibleAll.slice(start, start + limit) : visibleAll.slice(start);
      const manifestByRun = new Map<S, CampaignManifest | undefined>();
      const fallbackCampaignIds = new Set<S>();
      for (const n of visibleNeeds) {
        if (!n.blocker) continue;
        const run = state.runs[n.runId];
        if (run?.mode !== "goal" || manifestByRun.has(run.runId)) continue;
        if (run.campaignYaml !== undefined) {
          manifestByRun.set(run.runId, parseCampaignYamlCached(run.campaignYaml).manifest);
        } else {
          fallbackCampaignIds.add(run.campaignId);
        }
      }
      if (fallbackCampaignIds.size > 0) {
        const campaigns = await loadCampaignMeta([...fallbackCampaignIds]);
        for (const n of visibleNeeds) {
          if (!n.blocker) continue;
          const run = state.runs[n.runId];
          if (run?.mode !== "goal" || manifestByRun.has(run.runId)) continue;
          manifestByRun.set(run.runId, campaigns.get(run.campaignId)?.manifest);
        }
      }
      return {
        needs: visibleNeeds.map((n) => {
          const scopeLaneId = n.scope.laneId ?? n.blocker?.laneId;
          const scopeGoalId = n.scope.goalId ?? n.blocker?.goalId;
          const scopeOut = {
            ...(n.scope.attemptId !== undefined ? { attemptId: n.scope.attemptId } : {}),
            ...(scopeLaneId !== undefined ? { laneId: scopeLaneId } : {}),
            ...(n.scope.hypothesisId !== undefined ? { hypothesisId: n.scope.hypothesisId } : {}),
            ...(n.scope.questionId !== undefined ? { questionId: n.scope.questionId } : {}),
            ...(scopeGoalId !== undefined ? { goalId: scopeGoalId } : {}),
          };
          const hasScope = Object.keys(scopeOut).length > 0;
          const blockerOut = n.blocker
            ? (() => {
                const run = state.runs[n.runId];
                const mf = manifestByRun.get(n.runId);
                let alternateGoalIds: readonly S[] | undefined = n.blocker.alternateGoalIds;
                if (run?.mode === "goal" && mf?.goals?.length) {
                  const metSet = new Set<S>(
                    run.frontierMetMask ?? run.epochBaseline?.passedGoalIds ?? [],
                  );
                  for (const lane of Object.values(run.lanes)) {
                    for (const mid of lane.frontierMetMask ?? []) metSet.add(mid);
                  }
                  const blockedSet = new Set<S>(run.blockedGoalIds ?? []);
                  if (scopeGoalId) blockedSet.add(scopeGoalId);
                  const activeLaneGoals: Record<S, S> = {};
                  for (const lane of Object.values(run.lanes)) {
                    if (lane.activeGoalId) activeLaneGoals[lane.laneId] = lane.activeGoalId;
                  }
                  const sel = selectNextGoalForLane({
                    goals: mf.goals,
                    metGoalIds: [...metSet],
                    laneId: scopeLaneId ?? "",
                    activeLaneGoals,
                    blockedGoalIds: [...blockedSet],
                  });
                  alternateGoalIds =
                    sel && sel.readyGoalIds.length > 0 ? sel.readyGoalIds.slice(0, 64) : undefined;
                }
                const bLaneId = n.blocker.laneId ?? n.scope.laneId;
                const bGoalId = n.blocker.goalId ?? n.scope.goalId;
                return {
                  category: n.blocker.category,
                  ...(bLaneId !== undefined ? { laneId: bLaneId } : {}),
                  ...(bGoalId !== undefined ? { goalId: bGoalId } : {}),
                  ...(n.blocker.deviceLabel !== undefined
                    ? { deviceLabel: n.blocker.deviceLabel }
                    : {}),
                  evidence: n.blocker.evidence,
                  judgeJobsWasted: Math.max(0, Math.trunc(n.blocker.judgeJobsWasted)),
                  ...(alternateGoalIds && alternateGoalIds.length > 0
                    ? { alternateGoalIds: [...alternateGoalIds.slice(0, 64)] }
                    : {}),
                };
              })()
            : undefined;
          return {
            needId: n.needId,
            runId: n.runId,
            kind: n.kind,
            summary: n.summary,
            status: n.status,
            ...(hasScope ? { scope: scopeOut } : {}),
            ...(n.advisory !== undefined ? { advisory: n.advisory } : {}),
            ...(n.questionProposal !== undefined
              ? { questionProposal: { ...n.questionProposal } }
              : {}),
            ...(blockerOut !== undefined ? { blocker: blockerOut } : {}),
          };
        }),
      };
    },
    "needs.resolve": async ({ needId, runId, resolution, note }, { grant, actor, auth, nowMs }) => {
      const state = st();
      const prev = must(state.needs[needId], `Need "${needId}" not found.`);
      if (runId !== undefined && runId !== prev.runId) {
        fail("FORBIDDEN", `Need "${needId}" does not belong to run "${runId}".`);
      }
      const prevRun = state.runs[prev.runId];
      const dec = prevRun
        ? evalRunPolicy(grant, actor, auth.callerKind, "needs:resolve", prevRun, nowMs)
        : evaluatePolicy(
            grant,
            {
              capability: "needs:resolve",
              principalId: actor.principalId,
              ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
              runId: prev.runId,
            },
            nowMs,
          );
      if (!dec.ok) fail(dec.code, dec.reason);
      check(prev.status !== "resolved", "CONFLICT", `Need "${needId}" already resolved.`);
      const isWorkerRedirect = prev.kind === "worker_blocked" && resolution === "override";
      await disp({
        type: "need.resolved",
        needId,
        runId: prev.runId,
        resolution,
        note,
        ...(isWorkerRedirect ? { action: "redirect" as const } : {}),
        actor,
      });
      return { needId, resolution, resolvedAt: iso(nowMs) };
    },
    "machines.list": async ({ status }, { grant, actor, auth, nowMs }) => {
      const allowedMachineIds = resolveAllowedMachineIdsForScope(
        grant,
        actor,
        auth.callerKind,
        nowMs,
      );
      const rows = await q`SELECT * FROM thermite_machines ORDER BY enrolled_at ASC`;
      return {
        machines: rows
          .filter((r) => !allowedMachineIds || allowedMachineIds.has(str(r.machine_id)))
          .map(mapM)
          .filter((m) => !status || m.status === status),
      };
    },
    "machines.local_host_get": async (_i, { grant, actor, nowMs }) => {
      const canManage = evaluatePolicy(
        grant,
        { capability: "compute:manage", principalId: actor.principalId },
        nowMs,
      ).ok;
      const status = await LH.getLocalHostStatus({
        sql: q,
        record,
        machineTransports: deps.machineTransports,
        dataDir: deps.dataDir,
        controlRequestsDir: deps.controlRequestsDir,
        canManage,
      });
      return {
        available: status.available,
        canConfigure: status.canConfigure,
        ...(status.host
          ? {
              host: {
                ...status.host,
                devices: status.host.devices.map(({ capabilities, ...d }) => ({
                  ...d,
                  ...(capabilities ? { capabilities: [...capabilities] } : {}),
                })),
              },
            }
          : {}),
        machine: status.machine
          ? {
              ...status.machine,
              devices: status.machine.devices.map(({ capabilities, ...d }) => ({
                ...d,
                ...(capabilities ? { capabilities: [...capabilities] } : {}),
              })),
            }
          : null,
        allowedDevices: status.allowedDevices ? [...status.allowedDevices] : null,
      };
    },
    "machines.local_host_configure": async (body, { auth }) => {
      const res = await LH.configureLocalHost({
        body,
        auth,
        door,
        sql: q,
        record,
        machineTransports: deps.machineTransports,
        dataDir: deps.dataDir,
        controlRequestsDir: deps.controlRequestsDir,
        now: deps.now ?? Date.now,
      });
      return {
        queued: res.queued,
        requestId: res.requestId,
        devices: res.devices ? [...res.devices] : null,
      };
    },
    "machines.get": async ({ machineId }, { grant, actor, auth, nowMs }) => {
      const allowedMachineIds = resolveAllowedMachineIdsForScope(
        grant,
        actor,
        auth.callerKind,
        nowMs,
      );
      if (allowedMachineIds && !allowedMachineIds.has(machineId)) {
        fail("FORBIDDEN", `Machine "${machineId}" is outside grant scope.`);
      }
      const [r] = await q`SELECT * FROM thermite_machines WHERE machine_id=${machineId}`;
      return mapM(must(r, `Machine "${machineId}" not found.`));
    },
    "machines.token_create": async ({ label, ttlSeconds }, { nowMs, actor }) => {
      const created = await A.createJoinToken(
        q,
        label,
        ttlSeconds ?? 900,
        nowMs,
        actor.principalId,
      );
      const urls = resolveInstallUrls({
        installUrl: deps.installUrl ?? process.env.THERMITE_INSTALL_URL,
        appTarballUrl: deps.appTarballUrl ?? process.env.THERMITE_APP_TARBALL_URL,
      });
      return { ...created, ...urls };
    },
    "machines.enroll": async (i, { nowMs }) => {
      assertNKey(i.publicKey);
      const dup = await q`SELECT machine_id FROM thermite_machines WHERE public_key=${i.publicKey}`;
      check(!dup.length, "CONFLICT", "Runner NKey already enrolled.");
      const machineId = rnd("m");
      await A.consumeJoinToken(q, i.token, machineId, nowMs);
      await q`INSERT INTO thermite_machines (machine_id,name,public_key,status,wall_plugin,wall_version,wall_passed,devices) VALUES (${machineId},${i.name},${i.publicKey},'online',${i.wallPlugin},${i.wallVersion},FALSE,${JSON.stringify(i.devices)}::jsonb)`;
      try {
        await bus?.ensureRunnerConsumer(machineId);
        await syncRunners();
      } catch (err) {
        await q`DELETE FROM thermite_machines WHERE machine_id=${machineId}`.catch(() => {});
        await A.unconsumeJoinToken(q, machineId).catch(() => {});
        throw err;
      }
      const { devices, wallPlugin, wallVersion, wallBoundary, runnerVersion } = i;
      const cleanRunnerVersion = runnerVersion?.trim();
      await disp({
        type: "machine.enrolled",
        machineId,
        devices,
        wallPlugin,
        wallVersion,
        ...(wallBoundary ? { wallBoundary } : {}),
        ...(cleanRunnerVersion ? { runnerVersion: cleanRunnerVersion } : {}),
      });
      const recommendedArtifactPlugins: S[] = [];
      if (pluginHost) {
        for (const manifest of pluginHost.listPlugins()) {
          const ext = manifest.extensions?.["com.usethermite"];
          if (
            ext?.runner &&
            (ext.category === "artifacts" || ext.provides?.includes("artifact_provider"))
          ) {
            recommendedArtifactPlugins.push(manifest.name);
          }
        }
        recommendedArtifactPlugins.sort();
      }
      return {
        machineId,
        natsUrl,
        status: "online",
        ...(deps.wsFallbackUrl ? { wsFallbackUrl: deps.wsFallbackUrl } : {}),
        ...(deps.busCaPem ? { busCaPem: deps.busCaPem } : {}),
        ...(recommendedArtifactPlugins.length ? { recommendedArtifactPlugins } : {}),
      };
    },
    "machines.reverify": async ({ machineId }) => {
      if (deps.onReverifyMachine) return deps.onReverifyMachine(machineId);
      const live = st().machines[machineId];
      let status: S | undefined = live?.status;
      if (!status) {
        const [row] = await q<{ status: S }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        status = str(must(row, `Machine "${machineId}" not found.`).status);
      }
      check(
        status !== "retired",
        "CONFLICT",
        `Machine "${machineId}" is retired and cannot be reverified.`,
      );
      return { queued: true, machineId };
    },
    "machines.prune_runtime_cache": async ({ machineId, maxCacheGb, all, scope }, { nowMs }) => {
      const pruneOpts = {
        ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
        ...(all !== undefined ? { all } : {}),
        ...(scope !== undefined ? { scope } : {}),
      };
      if (deps.onPruneMachineCache) return deps.onPruneMachineCache(machineId, pruneOpts);
      const live = st().machines[machineId];
      let status: S | undefined = live?.status;
      if (!status) {
        const [row] = await q<{ status: S }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        status = str(must(row, `Machine "${machineId}" not found.`).status);
      }
      check(
        status !== "retired" && status !== "offline",
        "CONFLICT",
        `Machine "${machineId}" is ${status} and cannot prune runtime cache.`,
      );
      if (bus) {
        const jobId = `prune_cache:${machineId}:${randomBytes(4).toString("hex")}`;
        const env: Record<S, S> = {
          ...(all ? { THERMITE_PRUNE_ALL: "1" } : {}),
          ...(maxCacheGb !== undefined ? { THERMITE_PRUNE_MAX_CACHE_GB: String(maxCacheGb) } : {}),
          ...(scope !== undefined ? { THERMITE_PRUNE_SCOPE: scope } : {}),
        };
        await bus.dispatchJob(machineId, {
          jobId,
          runId: "system",
          kind: "prune_cache",
          deviceIds: [],
          deadlineAt: nowMs + 60_000,
          ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
          ...(all ? { pruneAll: true } : {}),
          ...(scope !== undefined ? { pruneScope: scope } : {}),
          ...(Object.keys(env).length ? { env } : {}),
        });
        return { queued: true as const, machineId, jobId };
      }
      return { queued: true as const, machineId };
    },
    "machines.set_artifact_storage": async ({ machineId, artifactStorage }, { nowMs }) => {
      const live = st().machines[machineId];
      let status: S | undefined = live?.status;
      if (!status) {
        const [row] = await q<{ status: S }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        status = str(must(row, `Machine "${machineId}" not found.`).status);
      }
      check(
        status !== "retired" && status !== "offline",
        "CONFLICT",
        `Machine "${machineId}" is ${status} and cannot change artifact storage.`,
      );
      check(
        live?.runtimeCapabilities?.artifactStorageLocked !== true,
        "FORBIDDEN",
        `Artifact storage target on machine "${machineId}" is locked by runner policy.`,
      );
      check(
        !live || (live.activeJobs.length === 0 && (live.reportedActiveJobs?.length ?? 0) === 0),
        "CONFLICT",
        `Machine "${machineId}" has active jobs; wait for them to finish before changing artifact storage.`,
      );
      if (deps.onSetMachineArtifactStorage) {
        return deps.onSetMachineArtifactStorage(machineId, artifactStorage);
      }
      const previousStorage = live?.runtimeCapabilities?.artifactStorage;
      if (bus) {
        const jobId = `artifact_op:set_storage_target:${machineId}:${randomBytes(4).toString("hex")}`;
        await bus.dispatchJob(machineId, {
          jobId,
          runId: "system",
          kind: "artifact_op",
          deviceIds: [],
          deadlineAt: nowMs + 30_000,
          artifactOp: {
            providerId: "core",
            op: "set_storage_target",
            params: { artifactStorage },
          },
        });
      }
      if (live) {
        await disp({
          type: "machine.heartbeat",
          machineId,
          devices: live.telemetry,
          activeJobs: [...new Set([...live.activeJobs, ...(live.reportedActiveJobs ?? [])])],
          runtimeCapabilities: {
            ...(live.runtimeCapabilities ?? {}),
            artifactStorage,
          },
          ...(live.artifacts ? { artifacts: live.artifacts } : {}),
        });
      }
      return {
        machineId,
        artifactStorage,
        ...(previousStorage ? { previousStorage } : {}),
        updatedAt: iso(nowMs),
      };
    },
    "machines.set_artifact_plugins": async ({ machineId, artifactPlugins }, { nowMs }) => {
      const nextPlugins = [...new Set(artifactPlugins)];
      const live = st().machines[machineId];
      let status: S | undefined = live?.status;
      if (!status) {
        const [row] = await q<{ status: S }>`
          SELECT status FROM thermite_machines WHERE machine_id = ${machineId}
        `;
        status = str(must(row, `Machine "${machineId}" not found.`).status);
      }
      check(
        status !== "retired" && status !== "offline",
        "CONFLICT",
        `Machine "${machineId}" is ${status} and cannot change artifact plugins.`,
      );
      check(
        live?.runtimeCapabilities?.artifactPluginsLocked !== true,
        "FORBIDDEN",
        `Artifact provider plugins on machine "${machineId}" are locked by runner policy.`,
      );
      check(
        !live || (live.activeJobs.length === 0 && (live.reportedActiveJobs?.length ?? 0) === 0),
        "CONFLICT",
        `Machine "${machineId}" has active jobs; wait for them to finish before changing artifact plugins.`,
      );
      if (deps.onSetMachineArtifactPlugins) {
        return deps.onSetMachineArtifactPlugins(machineId, nextPlugins);
      }
      const previousArtifactPlugins = live?.runtimeCapabilities?.artifactProviders
        ? [...live.runtimeCapabilities.artifactProviders]
        : undefined;
      const availableArtifactProviders = live?.runtimeCapabilities?.availableArtifactProviders
        ? [...live.runtimeCapabilities.availableArtifactProviders]
        : undefined;
      if (bus) {
        const jobId = `artifact_op:set_artifact_plugins:${machineId}:${randomBytes(4).toString("hex")}`;
        await bus.dispatchJob(machineId, {
          jobId,
          runId: "system",
          kind: "artifact_op",
          deviceIds: [],
          deadlineAt: nowMs + 30_000,
          artifactOp: {
            providerId: "core",
            op: "set_artifact_plugins",
            params: { artifactPlugins: nextPlugins },
          },
        });
      }
      if (live) {
        await disp({
          type: "machine.heartbeat",
          machineId,
          devices: live.telemetry,
          activeJobs: [...new Set([...live.activeJobs, ...(live.reportedActiveJobs ?? [])])],
          runtimeCapabilities: {
            ...(live.runtimeCapabilities ?? {}),
            artifactProviders: nextPlugins,
          },
          ...(live.artifacts ? { artifacts: live.artifacts } : {}),
        });
      }
      return {
        machineId,
        artifactPlugins: nextPlugins,
        ...(previousArtifactPlugins !== undefined ? { previousArtifactPlugins } : {}),
        ...(availableArtifactProviders !== undefined ? { availableArtifactProviders } : {}),
        updatedAt: iso(nowMs),
      };
    },
    "machines.drain": (i) => setMach(i.machineId, "draining"),
    "machines.undrain": async ({ machineId }, { nowMs }) => {
      const [row] = await q<{ machine_id: S; status: S }>`
        SELECT machine_id, status FROM thermite_machines WHERE machine_id = ${machineId}
      `;
      const mRow = must(row, `Machine "${machineId}" not found.`);
      const live = st().machines[machineId];
      const curStatus = live?.status ?? (mRow.status as M.MachineStatus);
      check(
        curStatus !== "retired",
        "CONFLICT",
        `Machine "${machineId}" is retired and cannot be undrained.`,
      );
      if (curStatus === "online" || curStatus === "offline") {
        if (mRow.status !== curStatus) {
          await q`UPDATE thermite_machines SET status=${curStatus},updated_at=NOW() WHERE machine_id=${machineId}`;
        }
        return { machineId, status: curStatus };
      }
      const lastSeen = live ? (live.lastHeartbeatAt ?? live.enrolledAt) : nowMs;
      const nextStatus: "online" | "offline" =
        nowMs - lastSeen <= M.DEFAULT_HEARTBEAT_TIMEOUT_MS ? "online" : "offline";
      await disp({ type: "machine.status_changed", machineId, status: nextStatus });
      await q`UPDATE thermite_machines SET status=${nextStatus},updated_at=NOW() WHERE machine_id=${machineId}`;
      return { machineId, status: nextStatus };
    },
    "machines.retire": (i) => setMach(i.machineId, "retired"),
    "machines.delete": async ({ machineId, reason }, { actor, nowMs }) => {
      const [row] = await q<{ machine_id: S; status: S }>`
        SELECT machine_id, status FROM thermite_machines WHERE machine_id = ${machineId}
      `;
      const existing = must(row, `Machine "${machineId}" not found.`);
      const state = st();
      const live = state.machines[machineId];
      const status = live?.status ?? (existing.status as M.MachineStatus);
      check(status === "retired", "CONFLICT", `Retire machine "${machineId}" before deleting it.`);
      const hasTrackedActiveJobs = Object.values(state.jobs).some(
        (j) => j.machineId === machineId && j.status !== "finished",
      );
      check(
        !hasTrackedActiveJobs,
        "CONFLICT",
        `Machine "${machineId}" still has active jobs; wait for them to finish before deleting it.`,
      );
      await disp({
        type: "machine.deleted",
        machineId,
        ...(reason !== undefined ? { reason } : {}),
        actor,
      });
      const deletedRows = await q<{ machine_id: S }>`
        DELETE FROM thermite_machines WHERE machine_id = ${machineId} RETURNING machine_id
      `;
      check(deletedRows.length > 0, "NOT_FOUND", `Machine "${machineId}" not found.`);
      if (deps.machineTransports instanceof Map) {
        (deps.machineTransports as Map<S, S>).delete(machineId);
      }
      return {
        machineId,
        deleted: true as const,
        deletedAt: iso(nowMs),
      };
    },
    "kb.collections_list": async ({ kind, campaignId }, { grant, auth }) => {
      const [cols, scopedReadSet] = await Promise.all([
        kb.listCollections({ kind, campaignId }),
        resolveScopedReadableCollectionsForGrant(grant),
      ]);
      const checks = await Promise.all(
        cols.map((col) => authorizeKbCollection(grant, col, "read", auth, scopedReadSet)),
      );
      const visible = cols.filter((_c, idx) => checks[idx]);
      return { collections: visible.map(toKbCol) };
    },
    "kb.collection_create": async (i, { grant, auth, actor, nowMs }) => {
      const kind = i.kind ?? "shared";
      if (i.autoGrantNewCampaigns === true) {
        check(
          kind === "shared",
          "VALIDATION_ERROR",
          "autoGrantNewCampaigns is only allowed on shared KB collections.",
        );
        check(
          isOwnerSessionAuth(auth),
          "FORBIDDEN",
          "Enabling autoGrantNewCampaigns requires an interactive owner session.",
        );
      }
      if (kind === "private") {
        check(
          isOwnerSessionAuth(auth),
          "FORBIDDEN",
          "Creating private KB collections requires an interactive owner session.",
        );
      }
      const gCols = grant.scope?.collectionIds;
      const effCamps = resolveEffectiveCampaignScope(grant);
      if (gCols !== undefined && effCamps === undefined) {
        fail("FORBIDDEN", "Collection-scoped tokens cannot create new KB collections.");
      }
      if (effCamps !== undefined) {
        check(
          i.campaignId !== undefined && effCamps.includes(i.campaignId),
          "FORBIDDEN",
          "Collection campaign outside grant scope.",
        );
      }
      const created = await kb.createCollection(i);
      if (kind === "private" || i.autoGrantNewCampaigns === true) {
        await writeKbAudit(
          kind === "private" ? "kb.collection_create_private" : "kb.collection_auto_grant",
          "kb:write",
          actor,
          nowMs,
          {
            collectionId: created.collectionId,
            kind: created.kind,
            autoGrantNewCampaigns: created.autoGrantNewCampaigns,
          },
        );
      }
      return toKbCol(created);
    },
    "kb.collection_update": async (
      { collectionId, name, description, autoGrantNewCampaigns },
      { grant, auth, actor, nowMs },
    ) => {
      const col = must(
        (await kb.getCollection(collectionId)) ?? undefined,
        `Collection "${collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "write", auth),
        "FORBIDDEN",
        `Collection "${collectionId}" is outside grant write scope.`,
      );
      if (autoGrantNewCampaigns !== undefined) {
        check(
          col.kind === "shared",
          "VALIDATION_ERROR",
          "autoGrantNewCampaigns is only allowed on shared KB collections.",
        );
        check(
          isOwnerSessionAuth(auth),
          "FORBIDDEN",
          "Changing autoGrantNewCampaigns requires an interactive owner session.",
        );
      }
      const updated = await kb.updateCollection(collectionId, {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(autoGrantNewCampaigns !== undefined ? { autoGrantNewCampaigns } : {}),
      });
      if (autoGrantNewCampaigns !== undefined) {
        await writeKbAudit("kb.collection_auto_grant", "kb:write", actor, nowMs, {
          collectionId,
          previous: col.autoGrantNewCampaigns,
          next: updated.autoGrantNewCampaigns,
        });
      }
      return toKbCol(updated);
    },
    "kb.tree": async ({ collectionId, runId, prefix, depth }, { grant, auth }) => {
      const col = must(
        (await kb.getCollection(collectionId)) ?? undefined,
        `Collection "${collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "read", auth),
        "FORBIDDEN",
        `Collection "${collectionId}" is outside grant readable scope.`,
      );
      if (runId !== undefined && grant.scope?.runIds && !grant.scope.runIds.includes(runId)) {
        fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
      }
      const tree = await kb.listTree({
        collectionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
        ...(depth !== undefined ? { depth } : {}),
        state: st(),
        ...(col.campaignId !== undefined ? { campaignId: col.campaignId } : {}),
      });
      return {
        collectionId: tree.collectionId,
        prefix: tree.prefix,
        entries: tree.entries.map((entry) => ({ ...entry })),
      };
    },
    "kb.search": async (
      {
        query,
        collectionIds,
        campaignId,
        runId,
        collectionKind,
        includeGranted,
        pathPrefix,
        includeAttemptLog,
        include_transcripts,
        limit,
      },
      { grant, auth, nowMs },
    ) => {
      if (runId !== undefined && grant.scope?.runIds && !grant.scope.runIds.includes(runId)) {
        return { hits: [] };
      }
      const [allCols, scopedReadSet] = await Promise.all([
        kb.listCollections(),
        resolveScopedReadableCollectionsForGrant(grant),
      ]);
      const authorizedSet = new Set<S>();
      const campaignByCollectionId = new Map<S, S>();
      const candidateCols: KbCollection[] = [];
      for (const col of allCols) {
        if (col.kind === "campaign" && col.campaignId) {
          campaignByCollectionId.set(col.collectionId, col.campaignId);
        }
        if (collectionKind && col.kind !== collectionKind) continue;
        candidateCols.push(col);
      }
      const authFlags = await Promise.all(
        candidateCols.map((col) => authorizeKbCollection(grant, col, "read", auth, scopedReadSet)),
      );
      for (let i = 0; i < candidateCols.length; i += 1) {
        const col = candidateCols[i];
        if (col && authFlags[i]) authorizedSet.add(col.collectionId);
      }
      let targetCollectionIds: S[];
      let effectiveRunId: S | undefined = runId;
      let ownRunOnly = false;
      if (campaignId !== undefined || runId !== undefined) {
        const resolved = await kb.resolveReadableCollections({
          collectionIds,
          campaignId,
          campaignIds: resolveEffectiveCampaignScope(grant),
          runId,
          includeGranted,
        });
        targetCollectionIds = resolved.collectionIds.filter((cid) => authorizedSet.has(cid));
        effectiveRunId = resolved.runId;
        ownRunOnly = resolved.ownRunOnly;
      } else if (collectionIds !== undefined) {
        const directAuthorized = collectionIds.filter((cid) => authorizedSet.has(cid));
        if (includeGranted && directAuthorized.length > 0) {
          const expanded = await kb.resolveReadableCollections({
            collectionIds: directAuthorized,
            includeGranted: true,
          });
          targetCollectionIds = [
            ...new Set([
              ...directAuthorized,
              ...expanded.collectionIds.filter((cid) => authorizedSet.has(cid)),
            ]),
          ];
        } else {
          targetCollectionIds = [...new Set(directAuthorized)];
        }
      } else {
        targetCollectionIds = [...authorizedSet];
      }
      if (targetCollectionIds.length === 0) return { hits: [] };
      const res = await kb.search({
        query,
        scope: {
          collectionIds: targetCollectionIds,
          ...(effectiveRunId ? { runId: effectiveRunId } : {}),
          ownRunOnly,
          includeTranscripts: include_transcripts,
        },
        ...(collectionKind ? { collectionKind } : {}),
        ...(includeGranted !== undefined ? { includeGranted } : {}),
        ...(pathPrefix !== undefined ? { pathPrefix } : {}),
        ...(includeAttemptLog !== undefined ? { includeAttemptLog } : {}),
        virtualContext: {
          state: st(),
          campaignByCollectionId,
          getAttemptLogSnippet: makeAttemptLogSnippetProvider(grant, nowMs, auth),
        },
        suggest: true,
        limit,
      });
      return {
        hits: res.hits.map((h) => ({
          itemId: str(h.itemId),
          collectionId: h.collectionId,
          title: h.title,
          snippet: h.snippet,
          score: h.score,
          kind: h.kind,
          ...(h.path ? { path: h.path } : {}),
          ...(h.headingPath ? { headingPath: h.headingPath } : {}),
          ...(h.lanes?.length ? { lanes: [...h.lanes] } : {}),
          ...(h.virtual ? { virtual: true } : {}),
          ...(h.collectionKind ? { collectionKind: h.collectionKind } : {}),
          runId: h.runId,
          slot: h.slot,
          outcome: h.outcome,
          authority: h.authority,
        })),
        ...(res.suggestions.length > 0 ? { suggestions: [...res.suggestions] } : {}),
      };
    },
    "kb.item_write": async (
      {
        collectionId,
        title,
        content,
        kind,
        campaignId,
        runId,
        path,
        ref,
        mime,
        expectedVersion,
        tags,
      },
      { actor, grant, auth },
    ) => {
      const col = must(
        (await kb.getCollection(collectionId)) ?? undefined,
        `Collection "${collectionId}" not found.`,
      );
      if (campaignId !== undefined)
        check(
          col.campaignId === campaignId,
          "FORBIDDEN",
          `Collection "${collectionId}" does not belong to campaign "${campaignId}".`,
        );
      check(
        await authorizeKbCollection(grant, col, "write", auth),
        "FORBIDDEN",
        `Collection "${collectionId}" is outside grant write scope.`,
      );
      if (runId !== undefined && grant.scope?.runIds && !grant.scope.runIds.includes(runId)) {
        fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
      }
      const res = await kb.writeItem({
        collectionId,
        title,
        content,
        kind,
        ...(runId !== undefined ? { runId } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(mime !== undefined ? { mime } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        meta: tags?.length ? { tags } : undefined,
        by: actor.principalId,
        syncIndex: true,
      });
      return {
        itemId: str(res.itemId),
        versionId: `kbv_${res.itemId}_${res.version}`,
        collectionId: res.collectionId,
        path: res.path,
        version: res.version,
      };
    },
    "kb.item_get": async (
      { itemId, maxChars, offset, includeVersions },
      { grant, auth, nowMs },
    ) => {
      if (isVirtualAttemptLogId(itemId)) {
        const parsed = parseVirtualAttemptLogId(itemId);
        const run = must(
          parsed ? st().runs[parsed.runId] : undefined,
          `KB item "${itemId}" not found.`,
        );
        if (grant.scope?.runIds && !grant.scope.runIds.includes(run.runId)) {
          fail("FORBIDDEN", `KB item "${itemId}" is outside run scope.`);
        }
        if (grant.scope?.campaignIds && !grant.scope.campaignIds.includes(run.campaignId)) {
          fail("FORBIDDEN", `KB item "${itemId}" is outside campaign scope.`);
        }
        const col =
          (run.config.kb?.collectionId
            ? await kb.getCollection(run.config.kb.collectionId)
            : null) ??
          (await kb.listCollections({ kind: "campaign", campaignId: run.campaignId }))[0] ??
          null;
        if (col) {
          check(
            await authorizeKbCollection(grant, col, "read", auth),
            "FORBIDDEN",
            `KB item "${itemId}" is outside grant readable scope.`,
          );
        } else if (grant.scope?.collectionIds !== undefined) {
          fail("FORBIDDEN", `KB item "${itemId}" is outside grant collection scope.`);
        }
        const vItem = await getVirtualAttemptLogItem({
          state: st(),
          itemIdOrPath: itemId,
          ...(col ? { collectionId: col.collectionId } : {}),
          campaignId: run.campaignId,
          getAttemptLogSnippet: makeAttemptLogSnippetProvider(grant, nowMs, auth),
        });
        const v = must(vItem ?? undefined, `KB item "${itemId}" not found.`);
        const sliced = sliceKbContent(v.content, offset, maxChars);
        return {
          item: {
            itemId: v.itemId,
            collectionId: v.collectionId,
            runId: v.runId,
            slot: v.slot,
            kind: v.kind,
            path: v.path,
            ref: v.path,
            virtual: true,
            version: 1,
            title: v.title,
            content: sliced.content,
            outcome: v.outcome,
            authority: v.authority,
            meta: { ...v.meta },
            updatedAt: v.updatedAt,
          },
          truncated: sliced.truncated,
          totalChars: sliced.totalChars,
          nextOffset: sliced.nextOffset,
        };
      }
      const numId = Number(itemId);
      check(
        Number.isSafeInteger(numId) && numId > 0,
        "VALIDATION_ERROR",
        `Invalid KB itemId "${itemId}".`,
      );
      const item = must((await kb.getItem(numId)) ?? undefined, `KB item "${itemId}" not found.`);
      const col = must(
        (await kb.getCollection(item.collectionId)) ?? undefined,
        `Collection "${item.collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "read", auth),
        "FORBIDDEN",
        `KB item "${itemId}" is outside grant readable scope.`,
      );
      const gRuns = grant.scope?.runIds;
      if (gRuns && item.runId !== null) {
        check(gRuns.includes(item.runId), "FORBIDDEN", `KB item "${itemId}" is outside run scope.`);
      }
      const versions = includeVersions === false ? undefined : await kb.listVersions(numId);
      const sliced = sliceKbContent(item.content, offset, maxChars);
      return {
        item: toKbItemDetail(item, versions, sliced.content),
        truncated: sliced.truncated,
        totalChars: sliced.totalChars,
        nextOffset: sliced.nextOffset,
      };
    },
    "kb.item_update": async (
      { itemId, title, content, path, kind, tags, expectedVersion },
      { actor, grant, auth },
    ) => {
      if (isVirtualAttemptLogId(itemId)) {
        fail("FORBIDDEN", "Virtual attempt-log items are read-only.");
      }
      const numId = Number(itemId);
      check(
        Number.isSafeInteger(numId) && numId > 0,
        "VALIDATION_ERROR",
        `Invalid KB itemId "${itemId}".`,
      );
      const existing = must(
        (await kb.getItem(numId)) ?? undefined,
        `KB item "${itemId}" not found.`,
      );
      const col = must(
        (await kb.getCollection(existing.collectionId)) ?? undefined,
        `Collection "${existing.collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "write", auth),
        "FORBIDDEN",
        `KB item "${itemId}" is outside grant write scope.`,
      );
      if (grant.scope?.runIds && existing.runId !== null) {
        check(
          grant.scope.runIds.includes(existing.runId),
          "FORBIDDEN",
          `KB item "${itemId}" is outside run scope.`,
        );
      }
      const updated = await kb.updateItem(numId, {
        ...(title !== undefined ? { title } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        by: actor.principalId,
        syncIndex: true,
      });
      const versions = await kb.listVersions(numId);
      return { item: toKbItemDetail(updated, versions) };
    },
    "kb.item_delete": async ({ itemId }, { grant, auth }) => {
      if (isVirtualAttemptLogId(itemId)) {
        fail("FORBIDDEN", "Virtual attempt-log items are read-only.");
      }
      const numId = Number(itemId);
      check(
        Number.isSafeInteger(numId) && numId > 0,
        "VALIDATION_ERROR",
        `Invalid KB itemId "${itemId}".`,
      );
      const existing = must(
        (await kb.getItem(numId)) ?? undefined,
        `KB item "${itemId}" not found.`,
      );
      const col = must(
        (await kb.getCollection(existing.collectionId)) ?? undefined,
        `Collection "${existing.collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "write", auth),
        "FORBIDDEN",
        `KB item "${itemId}" is outside grant write scope.`,
      );
      if (grant.scope?.runIds && existing.runId !== null) {
        check(
          grant.scope.runIds.includes(existing.runId),
          "FORBIDDEN",
          `KB item "${itemId}" is outside run scope.`,
        );
      }
      await kb.deleteItem(numId);
      return { itemId: str(numId), collectionId: existing.collectionId, deleted: true as const };
    },
    "kb.item_upload": async (
      { collectionId, filename, mime, contentBase64, path, title, kind, tags, runId },
      { actor, grant, auth },
    ) => {
      const col = must(
        (await kb.getCollection(collectionId)) ?? undefined,
        `Collection "${collectionId}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, col, "write", auth),
        "FORBIDDEN",
        `Collection "${collectionId}" is outside grant write scope.`,
      );
      if (runId !== undefined && grant.scope?.runIds && !grant.scope.runIds.includes(runId)) {
        fail("FORBIDDEN", `Run "${runId}" is outside grant scope.`);
      }
      const res = await kb.uploadBlobItem({
        collectionId,
        filename,
        ...(mime !== undefined ? { mime } : {}),
        contentBase64,
        ...(path !== undefined ? { path } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(runId !== undefined ? { runId } : {}),
        by: actor.principalId,
        syncIndex: true,
      });
      return {
        itemId: str(res.itemId),
        versionId: res.versionId,
        collectionId: res.collectionId,
        path: res.path,
        filename: res.filename,
        mime: res.mime,
        rawSha256: res.rawSha256,
        sizeBytes: res.sizeBytes,
        extractedChars: res.extractedChars,
        ...(res.pages !== undefined ? { pages: res.pages } : {}),
      };
    },
    "kb.grants_list": async ({ granteeCollection, targetCollection }, { grant, auth }) => {
      let grants = await kb.listGrants(granteeCollection);
      if (targetCollection) {
        grants = grants.filter((g) => g.targetCollection === targetCollection);
      }
      const allCols = new Map((await kb.listCollections()).map((c) => [c.collectionId, c]));
      const visible = [];
      for (const g of grants) {
        const grantee = allCols.get(g.granteeCollection);
        const target = allCols.get(g.targetCollection);
        if (!grantee || !target) continue;
        if (grantee.kind === "private" || target.kind === "private") continue;
        if (await authorizeKbCollection(grant, grantee, "read", auth)) {
          visible.push(g);
        }
      }
      return { grants: visible };
    },
    "kb.grant_create": async ({ granteeCollection, targetCollection }, { actor, grant, auth }) => {
      check(
        granteeCollection !== targetCollection,
        "VALIDATION_ERROR",
        "Cannot grant a KB collection to itself.",
      );
      const grantee = must(
        (await kb.getCollection(granteeCollection)) ?? undefined,
        `Collection "${granteeCollection}" not found.`,
      );
      const target = must(
        (await kb.getCollection(targetCollection)) ?? undefined,
        `Collection "${targetCollection}" not found.`,
      );
      check(
        grantee.kind !== "private" && target.kind !== "private",
        "FORBIDDEN",
        "Private KB collections cannot participate in kb_grants.",
      );
      check(
        await authorizeKbCollection(grant, grantee, "write", auth),
        "FORBIDDEN",
        `Collection "${granteeCollection}" is outside grant write scope.`,
      );
      check(
        await authorizeKbCollection(grant, target, "read", auth),
        "FORBIDDEN",
        `Collection "${targetCollection}" is outside grant readable scope.`,
      );
      const created = await kb.grantCollection(
        granteeCollection,
        targetCollection,
        actor.principalId,
      );
      return { grant: created };
    },
    "kb.grant_revoke": async ({ granteeCollection, targetCollection }, { grant, auth }) => {
      const grantee = must(
        (await kb.getCollection(granteeCollection)) ?? undefined,
        `Collection "${granteeCollection}" not found.`,
      );
      check(
        await authorizeKbCollection(grant, grantee, "write", auth),
        "FORBIDDEN",
        `Collection "${granteeCollection}" is outside grant write scope.`,
      );
      const removed = await kb.revokeGrant(granteeCollection, targetCollection);
      check(
        removed,
        "NOT_FOUND",
        `KB grant from "${granteeCollection}" to "${targetCollection}" not found.`,
      );
      return { granteeCollection, targetCollection, revoked: true };
    },
    "settings.get": (i) => getSet(i.section),
    "settings.update": async ({ patch }, { actor, nowMs, viaWebPairing, auth }) => {
      for (const topKey of Object.keys(patch)) {
        if (SECRET_PATCH_KEYS.has(topKey)) {
          fail(
            "VALIDATION_ERROR",
            `Secret key "${topKey}" is not allowed in settings. Use Setup credentials instead.`,
          );
        }
      }
      if (Object.hasOwn(patch, "git")) {
        const rawGit = patch.git;
        check(
          rawGit !== null && typeof rawGit === "object" && !Array.isArray(rawGit),
          "VALIDATION_ERROR",
          'Setting "git" must be an object.',
        );
        assertNoGitSettingsSecrets(rawGit, "git");
      }
      let nextObs: ObservabilitySettings | null = null;
      let obsAuditScope: Record<S, unknown> | null = null;
      let nextPricing: PricingSettings | null = null;
      let pricingAuditScope: Record<S, unknown> | null = null;
      let nextRegistries: SystemRegistriesSettings | null = null;
      let regAuditScope: Record<S, unknown> | null = null;
      let nextApprovals: readonly AgentExtensionApprovalRecord[] | null = null;
      let approvalsAuditScope: Record<S, unknown> | null = null;
      if (Object.hasOwn(patch, AGENT_EXTENSION_APPROVALS_SETTING_KEY)) {
        const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
        if (!isDirectOwnerSessionAuth(auth) || isWebPaired) {
          fail(
            "FORBIDDEN",
            isWebPaired
              ? `Updating ${AGENT_EXTENSION_APPROVALS_SETTING_KEY} is blocked via web pairing.`
              : `Updating ${AGENT_EXTENSION_APPROVALS_SETTING_KEY} requires a direct interactive owner session.`,
          );
        }
        const rawApprovals = patch[AGENT_EXTENSION_APPROVALS_SETTING_KEY];
        if (rawApprovals !== undefined) {
          check(
            Array.isArray(rawApprovals),
            "VALIDATION_ERROR",
            `Setting "${AGENT_EXTENSION_APPROVALS_SETTING_KEY}" must be an array of approval records.`,
          );
          const nowIso = iso(nowMs);
          const stamped = (rawApprovals as readonly unknown[]).map((entry) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
            return {
              ...(entry as Record<S, unknown>),
              approvedBy: auth.principalId,
              approvedAt: nowIso,
            };
          });
          const parsedApprovals = AgentExtensionApprovalsListSchema.safeParse(stamped);
          if (!parsedApprovals.success) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              `Invalid ${AGENT_EXTENSION_APPROVALS_SETTING_KEY} settings patch.`,
              { issues: parsedApprovals.error.issues },
            );
          }
          const deduped = new Map<S, AgentExtensionApprovalRecord>();
          for (const rec of parsedApprovals.data) {
            const key = `${rec.pluginName}\0${rec.entryId}\0${rec.transport}\0${rec.targetHash}`;
            deduped.set(key, rec);
          }
          nextApprovals = [...deduped.values()];
          approvalsAuditScope = {
            section: AGENT_EXTENSION_APPROVALS_SETTING_KEY,
            count: nextApprovals.length,
            entries: nextApprovals.map((e) => ({
              pluginName: e.pluginName,
              entryId: e.entryId,
              transport: e.transport,
              targetHash: e.targetHash,
            })),
          };
        }
      }
      if (Object.hasOwn(patch, "observability") && patch.observability !== undefined) {
        const obsParsed = ObservabilitySettingsPatchSchema.safeParse(patch.observability);
        if (!obsParsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid observability settings patch.", {
            issues: obsParsed.error.issues,
          });
        }
        const [existingRow] = await q<{ value: unknown }>`
          SELECT value FROM thermite_settings WHERE section = 'observability'
        `;
        const current = resolveObservabilitySettings(
          existingRow ? jp<unknown>(existingRow.value) : getObsSettings(),
        );
        const obsPatch = obsParsed.data;
        const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
        if (isWebPaired) {
          if (
            obsPatch.logRetentionDays !== undefined &&
            obsPatch.logRetentionDays < current.logRetentionDays
          ) {
            fail(
              "FORBIDDEN",
              "Reducing observability.logRetentionDays is blocked via web pairing.",
            );
          }
          if (
            obsPatch.maxJobLogBytes !== undefined &&
            obsPatch.maxJobLogBytes < current.maxJobLogBytes
          ) {
            fail("FORBIDDEN", "Reducing observability.maxJobLogBytes is blocked via web pairing.");
          }
          if (
            obsPatch.maxTotalLogBytes !== undefined &&
            obsPatch.maxTotalLogBytes < current.maxTotalLogBytes
          ) {
            fail(
              "FORBIDDEN",
              "Reducing observability.maxTotalLogBytes is blocked via web pairing.",
            );
          }
          if (
            obsPatch.maxTotalLlmBytes !== undefined &&
            obsPatch.maxTotalLlmBytes < current.maxTotalLlmBytes
          ) {
            fail(
              "FORBIDDEN",
              "Reducing observability.maxTotalLlmBytes is blocked via web pairing.",
            );
          }
          if (obsPatch.captureLlmPayloads === "full") {
            fail(
              "FORBIDDEN",
              'Escalating observability.captureLlmPayloads to "full" is blocked via web pairing.',
            );
          }
        }
        nextObs = resolveObservabilitySettings({ ...current, ...obsPatch });
        obsAuditScope = {
          section: "observability",
          changedFields: Object.keys(obsPatch),
          previous: current,
          next: nextObs,
        };
      }
      if (Object.hasOwn(patch, PRICING_SETTING_KEY) && patch[PRICING_SETTING_KEY] !== undefined) {
        const pricingParsed = PricingSettingsPatchSchema.safeParse(patch[PRICING_SETTING_KEY]);
        if (!pricingParsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid pricing settings patch.", {
            issues: pricingParsed.error.issues,
          });
        }
        const currentPricing = await loadPricingSettings();
        nextPricing = resolvePricingSettings({ ...currentPricing, ...pricingParsed.data });
        pricingAuditScope = {
          section: PRICING_SETTING_KEY,
          changedFields: Object.keys(pricingParsed.data),
          previous: currentPricing,
          next: nextPricing,
        };
      }
      if (Object.hasOwn(patch, "registries") && patch.registries !== undefined) {
        const regParsed = SystemRegistriesSettingsPatchSchema.safeParse(patch.registries);
        if (!regParsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid system registries settings patch.", {
            issues: regParsed.error.issues,
          });
        }
        const regPatch = regParsed.data;
        const currentRegistries = await loadRegistriesSettings();
        const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
        const ownerSession = isOwnerSessionAuth(auth);
        for (const key of SYSTEM_REGISTRY_KEYS) {
          const patchedUrl = regPatch[key]?.url;
          if (patchedUrl === undefined) continue;
          const isCustomOverride =
            patchedUrl !== DEFAULT_SYSTEM_REGISTRIES[key] &&
            patchedUrl !== currentRegistries[key].url;
          if (isCustomOverride) {
            if (isWebPaired) {
              fail(
                "FORBIDDEN",
                `Overriding registries.${key}.url with a custom URL is blocked via web pairing.`,
              );
            }
            if (!ownerSession) {
              fail(
                "FORBIDDEN",
                `Overriding registries.${key}.url with a custom URL requires an interactive owner session.`,
              );
            }
          }
          check(
            isAllowedRegistrySettingUrl(patchedUrl),
            "VALIDATION_ERROR",
            `Invalid registry URL for "${key}". Registry URLs must be safe public HTTPS URLs without embedded credentials.`,
          );
        }
        nextRegistries = mergeSystemRegistriesSettings(currentRegistries, regPatch);
        for (const key of SYSTEM_REGISTRY_KEYS) {
          if (
            nextRegistries[key].url !== DEFAULT_SYSTEM_REGISTRIES[key] &&
            nextRegistries[key].url !== currentRegistries[key].url
          ) {
            check(
              isAllowedRegistrySettingUrl(nextRegistries[key].url),
              "VALIDATION_ERROR",
              `Invalid registry URL for "${key}".`,
            );
          }
        }
        regAuditScope = {
          section: "registries",
          changedFields: Object.keys(regPatch),
          previous: currentRegistries,
          next: nextRegistries,
        };
      }
      let nextTheme: Record<S, unknown> | null = null;
      if (Object.hasOwn(patch, "theme")) {
        const rawTheme = patch.theme;
        check(
          rawTheme !== null && typeof rawTheme === "object" && !Array.isArray(rawTheme),
          "VALIDATION_ERROR",
          'Setting "theme" must be an object.',
        );
        const themeObj = rawTheme as Record<S, unknown>;
        if (Object.hasOwn(themeObj, "plugin") && themeObj.plugin !== undefined) {
          const plug = themeObj.plugin;
          if (plug !== null) {
            check(
              typeof plug === "string" && PLUGIN_SLUG_STRICT_RE.test(plug),
              "VALIDATION_ERROR",
              'Setting "theme.plugin" must be null or an enabled theme plugin slug.',
            );
            const slug = plug as S;
            const cssEntry = getLoadedPluginCssEntry(pluginHost, slug);
            check(
              cssEntry,
              "VALIDATION_ERROR",
              `Theme plugin "${slug}" is not enabled or does not provide a theme stylesheet.`,
            );
            const [row] = await q<{ enabled: boolean }>`
              SELECT enabled FROM thermite_plugins WHERE name = ${slug}
            `;
            if (row && !row.enabled) {
              fail("VALIDATION_ERROR", `Theme plugin "${slug}" is disabled.`);
            }
          }
        }
        if (Object.hasOwn(themeObj, "surface") && themeObj.surface !== undefined) {
          const surface = themeObj.surface;
          check(
            surface === "cozy" || surface === "glass" || surface === "crisp",
            "VALIDATION_ERROR",
            'Setting "theme.surface" must be one of "cozy", "glass", or "crisp".',
          );
        }
        let normalizedAvatar: Record<S, S> | null | undefined;
        if (Object.hasOwn(themeObj, "avatar") && themeObj.avatar !== undefined) {
          const rawAvatar = themeObj.avatar;
          if (rawAvatar === null) {
            normalizedAvatar = null;
          } else {
            check(
              typeof rawAvatar === "object" && !Array.isArray(rawAvatar),
              "VALIDATION_ERROR",
              'Setting "theme.avatar" must be null or an object.',
            );
            const avatarObj = rawAvatar as Record<S, unknown>;
            const allowedAvatarKeys = new Set<S>([
              "shape",
              "color",
              "mood",
              "head",
              "face",
              "outfit",
              "tint",
            ]);
            const tokenRe = /^[a-z][a-z0-9_-]{0,31}$/;
            const cleanAvatar: Record<S, S> = {};
            for (const [ak, av] of Object.entries(avatarObj)) {
              check(
                allowedAvatarKeys.has(ak),
                "VALIDATION_ERROR",
                `Unknown "theme.avatar" field "${ak}".`,
              );
              if (av === undefined) continue;
              check(
                typeof av === "string" && tokenRe.test(av),
                "VALIDATION_ERROR",
                `Setting "theme.avatar.${ak}" must be a lowercase identifier token (1-32 chars).`,
              );
              cleanAvatar[ak] = av as S;
            }
            normalizedAvatar = cleanAvatar;
          }
        }
        const [existingThemeRow] = await q<{ value: unknown }>`
          SELECT value FROM thermite_settings WHERE section = 'theme'
        `;
        const prevThemeRaw = existingThemeRow ? jp<unknown>(existingThemeRow.value) : null;
        const prevTheme =
          prevThemeRaw && typeof prevThemeRaw === "object" && !Array.isArray(prevThemeRaw)
            ? (prevThemeRaw as Record<S, unknown>)
            : {};
        const mergedTheme: Record<S, unknown> = { ...prevTheme };
        for (const [tk, tv] of Object.entries(themeObj)) {
          if (tv === undefined) continue;
          if (tk === "avatar") {
            if (normalizedAvatar === null) {
              delete mergedTheme.avatar;
            } else if (normalizedAvatar !== undefined) {
              mergedTheme.avatar = normalizedAvatar;
            }
          } else {
            mergedTheme[tk] = tv;
          }
        }
        nextTheme = mergedTheme;
      }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        const valueToStore =
          k === "observability" && nextObs
            ? nextObs
            : k === PRICING_SETTING_KEY && nextPricing
              ? nextPricing
              : k === "registries" && nextRegistries
                ? nextRegistries
                : k === AGENT_EXTENSION_APPROVALS_SETTING_KEY && nextApprovals !== null
                  ? nextApprovals
                  : k === "theme" && nextTheme !== null
                    ? nextTheme
                    : v;
        await q`INSERT INTO thermite_settings (section,value,updated_at) VALUES (${k},${JSON.stringify(valueToStore)}::jsonb,NOW()) ON CONFLICT (section) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`;
      }
      if (nextObs) {
        localObsSettings = nextObs;
        deps.onObservabilitySettingsUpdated?.(nextObs);
        if (obsAuditScope) {
          await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},'settings.observability_update','settings:write',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(obsAuditScope)}::jsonb)`;
        }
      }
      if (nextPricing) {
        localPricingSettings = nextPricing;
        invalidateRunCostCache(q);
        deps.onPricingSettingsUpdated?.(nextPricing);
        if (pricingAuditScope) {
          await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},'settings.pricing_updated','settings:write',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(pricingAuditScope)}::jsonb)`;
        }
      }
      if (nextRegistries && regAuditScope) {
        registryClient.clearCache();
        await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},'settings.registries_updated','settings:write',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(regAuditScope)}::jsonb)`;
      }
      if (nextApprovals !== null && approvalsAuditScope) {
        await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(nowMs)},'agent_extension_approvals.updated','settings:write',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(approvalsAuditScope)}::jsonb)`;
      }
      if (nextTheme !== null) {
        invalidateActiveThemeCache(q);
      }
      return getSet();
    },
    "providers.list": async () => {
      const ps = await loadProviders();
      if (!ps) return { providers: [] };
      const providers = await Promise.all(
        ps.list.map(async (p) =>
          toProviderSummary(p, ps.defId, authCoord ? await authCoord.summarizeAuth(p) : undefined),
        ),
      );
      return { providers };
    },
    "providers.catalog": () => {
      const hfSignInReady = Boolean(process.env.THERMITE_HF_OAUTH_CLIENT_ID?.trim());
      const providers = loadProviderCatalog().map((entry) => {
        if (entry.id !== "huggingface" || hfSignInReady) return entry;
        const { signIn: _omit, ...rest } = entry;
        return rest;
      });
      return { providers };
    },
    "providers.models": async ({ providerId, refresh }) => {
      const store = must(deps.providerStore, `Provider "${providerId}" not found.`);
      const prov = must(
        (await store.getProvider(providerId)) ?? undefined,
        `Provider "${providerId}" not found.`,
      );
      const res = await modelCache.getModels(prov, (id) => store.resolveCredentials(id), {
        ...(refresh !== undefined && { refresh }),
        ...(deps.resolveProviderHost && { resolveHost: deps.resolveProviderHost }),
        ...(authCoord ? { authCoordinator: authCoord } : {}),
      });
      const latestProv = (await store.getProvider(providerId)) ?? prov;
      const authSummary = authCoord ? await authCoord.summarizeAuth(latestProv) : undefined;
      return {
        providerId: res.providerId,
        models: res.models.map((m) => {
          const efforts = m.supportedEfforts
            ?.map(asEffort)
            .filter((e): e is M.ReasoningEffort => e !== undefined);
          const cw = posInt(m.contextWindow);
          return {
            id: m.id,
            ...(m.name && { name: m.name }),
            ...(cw !== undefined && { contextWindow: cw }),
            ...(m.supportsReasoning !== undefined && { supportsReasoning: m.supportsReasoning }),
            ...(efforts?.length ? { supportedEfforts: efforts } : {}),
          };
        }),
        source: res.source,
        ...(res.cachedAt && { cachedAt: res.cachedAt }),
        ...(res.stale !== undefined && { stale: res.stale }),
        ...(res.warning && { warning: res.warning }),
        ...(authSummary ? { authStatus: authSummary.authStatus } : {}),
      };
    },
    "providers.update": async ({ providerId, setAsWorkspaceDefault, ...rest }) => {
      const store = must(deps.providerStore, `Provider "${providerId}" not found.`);
      if (setAsWorkspaceDefault === true && rest.enabled === false)
        fail("VALIDATION_ERROR", `Provider "${providerId}" is disabled and cannot be default.`);
      const patch = Object.fromEntries(
        Object.entries(rest).filter(([, v]) => v !== undefined),
      ) as UpdateProviderConfigInput;
      const updated = await store.updateProviderConfig(providerId, patch);
      if (setAsWorkspaceDefault === true) await store.setWorkspaceDefaultProviderId(providerId);
      else if (
        (setAsWorkspaceDefault === false || !updated.enabled) &&
        (await store.getWorkspaceDefaultProviderId()) === providerId
      )
        await store.setWorkspaceDefaultProviderId(null);
      modelCache.invalidate(providerId);
      invalidateRunCostCache(q);
      const ps = await loadProviders();
      const authSummary = authCoord ? await authCoord.summarizeAuth(updated) : undefined;
      return { provider: toProviderSummary(updated, ps?.defId ?? null, authSummary) };
    },
    "tokens.list": async (i) => ({ grants: (await A.listGrants(q, i.includeRevoked)).map(toG) }),
    "tokens.create": async (i, { actor }) => {
      const { grant, token } = await A.createGrantToken(q, i, actor.principalId);
      return { grant: toG(grant), token };
    },
    "tokens.revoke": (i) => A.revokeGrant(q, i.grantId),
    "plugins.list": async ({ refresh }, { nowMs }) => {
      return collectPluginListState(Boolean(refresh), nowMs);
    },
    "plugins.install": async (
      { source, ref, gitCredentialId, settings },
      { actor, nowMs, viaWebPairing, auth },
    ) => {
      const trimmedSource = source.trim();
      const trimmedRef = ref?.trim() || undefined;
      const trimmedCredId = gitCredentialId?.trim() || undefined;

      if (isRemoteGitUrl(trimmedSource)) {
        const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
        if (isWebPaired) {
          fail("FORBIDDEN", "Installing plugins from Git URLs is blocked via web pairing.");
        }
        if (!isOwnerSessionAuth(auth)) {
          fail(
            "FORBIDDEN",
            "Installing plugins from Git URLs requires an interactive owner session.",
          );
        }
        const dataDir = deps.dataDir;
        if (!dataDir) {
          return fail("CONFLICT", "Writable plugin overlay directory is unavailable on Control.");
        }
        const outcome = await installPluginFromGit({
          source: trimmedSource,
          ...(trimmedRef ? { ref: trimmedRef } : {}),
          ...(trimmedCredId ? { gitCredentialId: trimmedCredId } : {}),
          dataDir,
          pluginsDir: resolvedPluginsDir,
          bundledSlugs: bundledPluginSlugs,
          controlVersion,
          rawSettings: settings ?? {},
          sql: q,
          secrets: getPluginSecrets(),
          pluginHost,
          pluginMutex,
          gitCredentialStore: deps.gitCredentialStore,
          allowLoopback: deps.allowLoopbackGit,
          resolveHost: deps.resolveGitHost,
        });
        const gitManifest = pluginHost?.getPlugin(outcome.manifest.name) ?? outcome.manifest;
        const { publicSettings: gitPersistedSettings } = pluginHost
          ? partitionPluginSecretSettings(gitManifest, settings)
          : await sealAndStripPluginSecretSettings({
              manifest: gitManifest,
              settings,
              secrets: getPluginSecrets(),
            });
        await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${outcome.manifest.name},${outcome.manifest.version},${outcome.manifest.description},${trimmedSource},${JSON.stringify(gitPersistedSettings)}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
        if (outcome.restartRecommended) {
          restartRecommendedPlugins.add(outcome.manifest.name);
        } else {
          restartRecommendedPlugins.delete(outcome.manifest.name);
        }
        const auditScope = {
          pluginName: outcome.manifest.name,
          version: outcome.manifest.version,
          source: trimmedSource,
          ...(trimmedRef ? { ref: trimmedRef } : {}),
          ...(trimmedCredId ? { gitCredentialId: trimmedCredId } : {}),
          commitSha: outcome.commitSha,
          reloadedLive: outcome.reloadedLive,
          restartRecommended: outcome.restartRecommended,
        };
        await q`
          INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope)
          VALUES (${iso(nowMs)},'plugin.installed','plugins:manage',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(auditScope)}::jsonb)
        `;
        return {
          name: outcome.manifest.name,
          version: outcome.manifest.version,
          installed: true,
          commitSha: outcome.commitSha,
          reloadedLive: outcome.reloadedLive,
          restartRecommended: outcome.restartRecommended,
          ...(outcome.note ? { note: outcome.note } : {}),
        };
      }

      if (trimmedRef || trimmedCredId) {
        fail(
          "VALIDATION_ERROR",
          "ref and gitCredentialId are only supported when installing a plugin from a Git URL.",
        );
      }

      const lockSlug =
        (trimmedSource.startsWith("bundled:")
          ? trimmedSource.slice(8).trim()
          : derivePluginSlugFromSource(trimmedSource)) ?? trimmedSource;
      const findCommercialPlaceholder = async (
        slug: S,
      ): Promise<PluginRegistryEntryV1 | undefined> => {
        const regSettings = await loadRegistriesSettings();
        const [fetched, bundledReg] = await Promise.all([
          registryClient.getPlugins({ settings: regSettings }).catch(() => null),
          registryClient.getBundledPlugins?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        const entry =
          fetched?.data?.plugins.find((p) => p.name === slug) ??
          bundledReg?.plugins.find((p) => p.name === slug);
        if (
          entry &&
          (entry.tier === "pro" || entry.tier === "enterprise") &&
          entry.installable === false
        ) {
          return entry;
        }
        return undefined;
      };
      const failIfCommercialPlaceholder = async (slug: S): Promise<void> => {
        const commercial = await findCommercialPlaceholder(slug);
        if (!commercial) return;
        const tierLabel = commercial.tier === "enterprise" ? "Enterprise" : "Pro";
        fail(
          "FORBIDDEN",
          `Plugin "${commercial.name}" is a Thermite ${tierLabel} plugin and is not available for direct install in Thermite OSS.`,
        );
      };
      const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
      const assertNotWebPairingForSecrets = (manifest: PluginManifest | null | undefined) => {
        if (!isWebPaired || !settings || Object.keys(settings).length === 0) return;
        if (getManifestSecretSettingKeys(manifest).size > 0) {
          fail(
            "FORBIDDEN",
            "Mutating settings on secret-bearing plugins is blocked via web pairing.",
          );
        }
      };
      return pluginMutex.withLock(lockSlug, async () => {
        if (deps.onPluginInstall) {
          if (isWebPaired && settings) {
            const preManifest =
              pluginHost?.getPlugin(lockSlug) ??
              bundledManifestsByName.get(lockSlug) ??
              (
                await resolveEffectivePluginDir(lockSlug, {
                  pluginsDir: resolvedPluginsDir,
                  dataDir: deps.dataDir,
                  bundledSlugs: bundledPluginSlugs,
                })
              )?.manifest;
            assertNotWebPairingForSecrets(preManifest);
          }
          const loaded = await deps.onPluginInstall({ source, settings });
          if (!loaded) {
            await failIfCommercialPlaceholder(lockSlug);
            return fail(
              "VALIDATION_ERROR",
              `Unknown or missing plugin source "${source}". Use a bundled plugin slug or a Git URL (https://... or git@host:org/repo.git).`,
            );
          }
          let persistedSettings: Readonly<Record<S, unknown>>;
          if (loaded.persistedSettings !== undefined) {
            persistedSettings = loaded.persistedSettings;
          } else {
            const manifest =
              pluginHost?.getPlugin(loaded.name) ??
              bundledManifestsByName.get(loaded.name) ??
              (
                await resolveEffectivePluginDir(loaded.name, {
                  pluginsDir: resolvedPluginsDir,
                  dataDir: deps.dataDir,
                  bundledSlugs: bundledPluginSlugs,
                })
              )?.manifest;
            persistedSettings = manifest
              ? (
                  await sealAndStripPluginSecretSettings({
                    manifest,
                    settings,
                    secrets: getPluginSecrets(),
                  })
                ).publicSettings
              : (settings ?? {});
          }
          await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${loaded.name},${loaded.version},${loaded.description},${source},${JSON.stringify(persistedSettings)}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
          return { name: loaded.name, version: loaded.version, installed: true };
        }
        if (deps.pluginsDir || deps.dataDir) {
          const slug = derivePluginSlugFromSource(source);
          const effective = slug
            ? await resolveEffectivePluginDir(slug, {
                pluginsDir: deps.pluginsDir,
                dataDir: deps.dataDir,
                bundledSlugs: bundledPluginSlugs,
              })
            : null;
          if (!effective) {
            await failIfCommercialPlaceholder(lockSlug);
            return fail(
              "VALIDATION_ERROR",
              `Unknown or missing plugin source "${source}". Use a bundled plugin slug or a Git URL (https://... or git@host:org/repo.git).`,
            );
          }
          const { manifest } = effective;
          assertNotWebPairingForSecrets(manifest);
          const { publicSettings } = await sealAndStripPluginSecretSettings({
            manifest,
            settings,
            secrets: getPluginSecrets(),
          });
          await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${manifest.name},${manifest.version},${manifest.description},${source},${JSON.stringify(publicSettings)}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
          return { name: manifest.name, version: manifest.version, installed: true };
        }
        await failIfCommercialPlaceholder(lockSlug);
        const tail = source.split("/").pop() ?? "";
        const name = tail.replace(/[^a-z0-9-]/gi, "-").toLowerCase() || rnd("plg");
        const fallbackManifest = bundledManifestsByName.get(name);
        assertNotWebPairingForSecrets(fallbackManifest);
        const fallbackSettings = fallbackManifest
          ? (
              await sealAndStripPluginSecretSettings({
                manifest: fallbackManifest,
                settings,
                secrets: getPluginSecrets(),
              })
            ).publicSettings
          : (settings ?? {});
        await q`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled) VALUES (${name},'1.0.0','',${source},${JSON.stringify(fallbackSettings)}::jsonb,TRUE) ON CONFLICT (name) DO UPDATE SET source=EXCLUDED.source,settings=EXCLUDED.settings,enabled=TRUE`;
        return { name, version: "1.0.0", installed: true };
      });
    },
    "plugins.set_enabled": async ({ name, enabled }) => {
      if (!enabled && corePluginSlugs.has(name)) {
        fail("FORBIDDEN", `Core plugin "${name}" is required by Thermite and cannot be disabled.`);
      }
      return pluginMutex.withLock(name, async () => {
        const [row] = await q`SELECT name FROM thermite_plugins WHERE name=${name}`;
        check(row, "NOT_FOUND", `Plugin "${name}" not found.`);
        if (enabled) {
          if (deps.onPluginSetEnabled) {
            await deps.onPluginSetEnabled(name, true);
          }
          await q`UPDATE thermite_plugins SET enabled=TRUE WHERE name=${name}`;
          invalidateActiveThemeCache(q);
          return { name, enabled: true };
        }
        await q`UPDATE thermite_plugins SET enabled=FALSE WHERE name=${name}`;
        if (deps.onPluginSetEnabled) {
          await deps.onPluginSetEnabled(name, false);
        } else if (pluginHost?.getPlugin(name)) {
          await pluginHost.unload(name);
        }
        await resetActiveThemeIfMatches(name);
        invalidateActiveThemeCache(q);
        return { name, enabled: false };
      });
    },
    "plugins.update": async (
      { name, version: requestedVersion, source: requestedSource },
      { actor, nowMs, viaWebPairing, auth },
    ) => {
      const isWebPaired = Boolean(viaWebPairing || auth.viaWebPairing);
      if (isWebPaired) {
        fail("FORBIDDEN", "Plugin updates are blocked via web pairing.");
      }
      if (!isOwnerSessionAuth(auth)) {
        fail("FORBIDDEN", "Plugin updates require an interactive owner session.");
      }
      check(PLUGIN_SLUG_STRICT_RE.test(name), "VALIDATION_ERROR", `Invalid plugin slug "${name}".`);
      if (isBundledPluginSlug(name, bundledPluginSlugs) || corePluginSlugs.has(name)) {
        fail(
          "CONFLICT",
          `Bundled or core plugin "${name}" updates with Thermite Control and cannot be updated independently.`,
        );
      }

      return pluginMutex.withLock(name, async () => {
        const [rawRow] = await q<{
          name: S;
          version: S;
          description: S;
          source: S;
          settings: unknown;
          enabled: boolean;
        }>`SELECT name,version,description,source,settings,enabled FROM thermite_plugins WHERE name=${name}`;
        const row = must(rawRow, `Plugin "${name}" is not installed.`);

        const previousVersion = str(row.version);
        const wasEnabled = Boolean(row.enabled);
        const rawSettings =
          typeof row.settings === "string"
            ? (JSON.parse(row.settings) as Record<S, unknown>)
            : row.settings && typeof row.settings === "object" && !Array.isArray(row.settings)
              ? (row.settings as Record<S, unknown>)
              : {};

        const regSettings = await loadRegistriesSettings();
        const remoteAllowed = isSystemRegistryActive(regSettings, "plugins");
        const mode = requestedSource ?? "auto";
        const offlineMsg = regSettings.offlineMode
          ? "Remote plugin updates are unavailable in offline mode."
          : "Remote plugin updates are disabled in system registries settings.";

        if (mode === "remote" && !remoteAllowed) {
          fail("CONFLICT", offlineMsg);
        }

        const effective = await resolveEffectivePluginDir(name, {
          pluginsDir: resolvedPluginsDir,
          dataDir: deps.dataDir,
          bundledSlugs: bundledPluginSlugs,
        });

        const finishUpdate = async (
          updateSource: PluginUpdateSource,
          outcome: Awaited<ReturnType<typeof applyLocalPluginUpdate>>,
        ) => {
          const updateManifest = pluginHost?.getPlugin(outcome.manifest.name) ?? outcome.manifest;
          const { publicSettings, hadSecretKeys } =
            wasEnabled && pluginHost
              ? partitionPluginSecretSettings(updateManifest, rawSettings)
              : await sealAndStripPluginSecretSettings({
                  manifest: updateManifest,
                  settings: rawSettings,
                  secrets: getPluginSecrets(),
                });
          if (hadSecretKeys) {
            await q`
              UPDATE thermite_plugins
              SET version=${outcome.manifest.version}, description=${outcome.manifest.description}, settings=${JSON.stringify(publicSettings)}::jsonb
              WHERE name=${name}
            `;
          } else {
            await q`
              UPDATE thermite_plugins
              SET version=${outcome.manifest.version}, description=${outcome.manifest.description}
              WHERE name=${name}
            `;
          }
          if (outcome.restartRecommended) {
            restartRecommendedPlugins.add(name);
          }
          const auditScope = {
            pluginName: name,
            previousVersion,
            version: outcome.manifest.version,
            source: updateSource,
            enabled: wasEnabled,
            reloadedLive: outcome.reloadedLive,
            restartRecommended: outcome.restartRecommended,
            ...(outcome.sha256 ? { sha256: outcome.sha256 } : {}),
          };
          await q`
            INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope)
            VALUES (${iso(nowMs)},'plugin.updated','plugins:manage',${actor.principalId},${actor.principalKind},${actor.grantId ?? null},TRUE,${JSON.stringify(auditScope)}::jsonb)
          `;
          const uiEntry = wasEnabled ? pluginUiEntryOf(name, outcome.manifest.version) : undefined;
          const cssEntry = wasEnabled
            ? (outcome.cssEntry ?? getLoadedPluginCssEntry(pluginHost, name))
            : undefined;
          return {
            name,
            previousVersion,
            version: outcome.manifest.version,
            updated: true,
            source: updateSource,
            reloadedLive: outcome.reloadedLive,
            restartRecommended: outcome.restartRecommended,
            ...(outcome.note ? { note: outcome.note } : {}),
            ...(uiEntry ? { uiEntry } : {}),
            ...(cssEntry ? { cssEntry } : {}),
            ...(outcome.sha256 ? { sha256: outcome.sha256 } : {}),
          };
        };

        const runLocalUpgrade = async (
          targetEffective: NonNullable<typeof effective>,
          chosenSource: "bundled" | "local",
        ) => {
          if (requestedVersion && targetEffective.manifest.version !== requestedVersion) {
            fail(
              "NOT_FOUND",
              `Local plugin "${name}" version "${requestedVersion}" not found (found "${targetEffective.manifest.version}").`,
            );
          }
          const cmp = compareSemver(targetEffective.manifest.version, previousVersion);
          if (cmp === 0) {
            return {
              name,
              previousVersion,
              version: previousVersion,
              updated: false,
              source: "none" as const,
              reloadedLive: false,
              restartRecommended: restartRecommendedPlugins.has(name),
              note: "Plugin is already up to date.",
            };
          }
          if (cmp < 0) {
            fail(
              "CONFLICT",
              `Refusing to downgrade plugin "${name}" from ${previousVersion} to ${targetEffective.manifest.version}.`,
            );
          }
          const outcome = await applyLocalPluginUpdate({
            slug: name,
            effective: targetEffective,
            prevEffective: effective,
            controlVersion,
            wasEnabled,
            rawSettings,
            sql: q,
            secrets: getPluginSecrets(),
            pluginHost,
          });
          return finishUpdate(chosenSource, outcome);
        };

        if (mode === "bundled") {
          if (!resolvedPluginsDir) {
            return fail("NOT_FOUND", `Bundled plugins directory is unavailable for "${name}".`);
          }
          const bundledManifest = await readLocalPluginManifest(resolvedPluginsDir, name).catch(
            () => null,
          );
          if (!bundledManifest) {
            return fail("NOT_FOUND", `Bundled plugin "${name}" not found on disk.`);
          }
          return runLocalUpgrade(
            {
              slug: name,
              source: "bundled",
              pluginsRoot: resolvedPluginsDir,
              pluginDir: join(resolvedPluginsDir, name),
              manifest: bundledManifest,
              bundledDir: join(resolvedPluginsDir, name),
              bundledManifest,
            },
            "bundled",
          );
        }

        if (mode === "local") {
          if (!effective) {
            return fail("NOT_FOUND", `Local plugin "${name}" not found on disk.`);
          }
          return runLocalUpgrade(effective, effective.source === "overlay" ? "local" : "bundled");
        }

        if (!remoteAllowed) {
          // Offline / plugins feed disabled: 0 outbound fetches; allow local disk upgrade if newer,
          // otherwise reject remote update with 409 CONFLICT.
          if (
            effective &&
            isVersionNewer(effective.manifest.version, previousVersion) &&
            (!requestedVersion || effective.manifest.version === requestedVersion)
          ) {
            return runLocalUpgrade(effective, effective.source === "overlay" ? "local" : "bundled");
          }
          fail("CONFLICT", offlineMsg);
        }

        let fetched = await registryClient.getPlugins({
          settings: regSettings,
          forceRefresh: false,
        });
        if (
          requestedVersion &&
          fetched.cached &&
          fetched.data?.plugins.find((p) => p.name === name)?.version !== requestedVersion
        ) {
          fetched = await registryClient.getPlugins({
            settings: regSettings,
            forceRefresh: true,
          });
        }
        const regEntry = fetched.data?.plugins.find((p) => p.name === name);
        if (regEntry?.bundled === true) {
          fail(
            "CONFLICT",
            `Bundled or core plugin "${name}" updates with Thermite Control and cannot be updated independently.`,
          );
        }

        const remoteAvailable =
          fetched.source === "remote" && Boolean(regEntry?.tarballUrl && regEntry?.sha256);
        const localNewer =
          mode === "auto" &&
          effective !== null &&
          isVersionNewer(effective.manifest.version, previousVersion) &&
          (!requestedVersion || effective.manifest.version === requestedVersion);
        if (
          localNewer &&
          effective &&
          (!remoteAvailable ||
            !regEntry ||
            compareSemver(effective.manifest.version, regEntry.version) >= 0)
        ) {
          return runLocalUpgrade(effective, effective.source === "overlay" ? "local" : "bundled");
        }

        if (fetched.source !== "remote") {
          return fail(
            "SERVICE_UNAVAILABLE",
            fetched.error ?? "Could not reach remote plugins registry.",
          );
        }
        if (!regEntry) {
          return fail("NOT_FOUND", `Plugin "${name}" was not found in the remote registry.`);
        }
        if (requestedVersion && regEntry.version !== requestedVersion) {
          return fail(
            "NOT_FOUND",
            `Plugin "${name}" version "${requestedVersion}" not found in remote registry (latest is "${regEntry.version}").`,
          );
        }
        const cmp = compareSemver(regEntry.version, previousVersion);
        if (cmp === 0) {
          return {
            name,
            previousVersion,
            version: previousVersion,
            updated: false,
            source: "none" as const,
            reloadedLive: false,
            restartRecommended: restartRecommendedPlugins.has(name),
            note: "Plugin is already up to date.",
          };
        }
        if (cmp < 0) {
          return fail(
            "CONFLICT",
            `Refusing to downgrade plugin "${name}" from ${previousVersion} to ${regEntry.version}.`,
          );
        }
        if (!isMinThermiteCompatible(regEntry.minThermite, controlVersion)) {
          return fail(
            "VALIDATION_ERROR",
            `Plugin "${name}" ${regEntry.version} requires Thermite >= ${regEntry.minThermite} (Control is ${controlVersion}).`,
          );
        }
        const { tarballUrl, sha256: expectedSha256 } = regEntry;
        if (!tarballUrl || !expectedSha256) {
          return fail(
            "VALIDATION_ERROR",
            `Registry entry for "${name}" ${regEntry.version} is missing required tarballUrl or sha256.`,
          );
        }
        const dataDir = deps.dataDir?.trim();
        if (!dataDir) {
          return fail("CONFLICT", "Writable dataDir is required to stage remote plugin updates.");
        }

        const outcome = await applyRemotePluginUpdate({
          slug: name,
          expectedVersion: regEntry.version,
          tarballUrl,
          expectedSha256,
          dataDir,
          pluginsDir: resolvedPluginsDir,
          bundledSlugs: bundledPluginSlugs,
          controlVersion,
          wasEnabled,
          rawSettings,
          sql: q,
          secrets: getPluginSecrets(),
          pluginHost,
          fetch: deps.registryFetch,
          resolveHost: deps.resolveRegistryHost,
          allowLoopback: deps.allowLoopbackRegistryForTests === true,
        });
        return finishUpdate("remote", outcome);
      });
    },
    "plugins.uninstall": async ({ pluginName }) => {
      if (corePluginSlugs.has(pluginName)) {
        fail(
          "FORBIDDEN",
          `Core plugin "${pluginName}" is required by Thermite and cannot be uninstalled.`,
        );
      }
      return pluginMutex.withLock(pluginName, async () => {
        const [row] = await q`SELECT name FROM thermite_plugins WHERE name=${pluginName}`;
        check(row, "NOT_FOUND", `Plugin "${pluginName}" not found.`);
        if (deps.onPluginUninstall) {
          await deps.onPluginUninstall(pluginName);
        } else {
          if (pluginHost?.getPlugin(pluginName)) {
            await pluginHost.unload(pluginName);
          }
          await removePluginOverlay(deps.dataDir, pluginName);
        }
        restartRecommendedPlugins.delete(pluginName);
        await q`DELETE FROM thermite_plugins WHERE name=${pluginName}`;
        await q`DELETE FROM thermite_secrets WHERE scope=${`plugin:${pluginName}`}`;
        await resetActiveThemeIfMatches(pluginName);
        return { name: pluginName, uninstalled: true };
      });
    },
    "terminal.input": async ({ runId, laneId, data }, { actor, nowMs }) => {
      const run = reqRun(runId);
      check(
        run.status !== "completed" && run.status !== "closed",
        "CONFLICT",
        `Run "${runId}" is ${run.status} and cannot receive steering input.`,
      );
      const cleanLane = trimOpt(laneId);
      const laneSet = new Set<S>(Object.keys(run.lanes));
      if (modeReqsFor(run.mode).devicePolicy === "none") {
        laneSet.add(run.mode);
      } else {
        const allocCount = run.config.resources?.machines?.length ?? 0;
        const count = Math.max(1, allocCount);
        for (let i = 1; i <= count; i += 1) laneSet.add(`lane-${i}`);
      }
      const delivery = deps.onTerminalInput
        ? (
            await deps.onTerminalInput({
              runId,
              ...(cleanLane !== undefined ? { laneId: cleanLane } : {}),
              data,
              actor: actor.principalId,
              runStatus: run.status,
              knownLaneIds: [...laneSet],
              nowMs,
            })
          ).delivery
        : ("queued" as const);
      const m = {
        ...(cleanLane !== undefined ? { laneId: cleanLane } : {}),
        data,
        actor: actor.principalId,
        delivery,
      };
      await bus?.publishLive(runLiveSubject(runId, "terminal"), m);
      return { runId, accepted: true as const, delivery };
    },
    "samples.matmul_cpu": () => ({ name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML }),
    "templates.list": async ({ category, mode, q: searchQuery, refresh }) => {
      const regSettings = await loadRegistriesSettings();
      const isOffline = !isSystemRegistryActive(regSettings, "templates");
      const fetched = await registryClient.getTemplates({
        settings: regSettings,
        forceRefresh: Boolean(refresh),
      });
      const rawEntries = (fetched.data?.templates ?? []).filter((entry) =>
        TEMPLATE_ID_RE.test(entry.id),
      );
      const summaries: TemplateSummary[] = await Promise.all(
        rawEntries.map(async (entry) => {
          const device = await registryClient.resolveTemplateDevice(entry);
          return {
            id: entry.id,
            name: entry.name,
            mode: entry.mode,
            categories: [...entry.categories],
            tags: [...entry.tags],
            summary: entry.summary,
            yamlUrl: entry.yamlUrl,
            sha256: entry.sha256,
            ...(device ? { device } : {}),
          };
        }),
      );
      const categories = [...new Set(summaries.flatMap((t) => t.categories))].sort((a, b) =>
        a.localeCompare(b),
      );
      const catFilter = category?.trim().toLowerCase();
      const tokens = (searchQuery?.trim().toLowerCase() ?? "").split(/\s+/).filter(Boolean);
      const filtered = summaries.filter((t) => {
        if (catFilter && catFilter !== "all") {
          if (!t.categories.some((c) => c.toLowerCase() === catFilter)) return false;
        }
        if (mode && t.mode !== mode) return false;
        if (tokens.length > 0) {
          const hay = [t.id, t.name, t.summary, t.mode, t.device ?? "", ...t.categories, ...t.tags]
            .join(" ")
            .toLowerCase();
          if (!tokens.every((tok) => hay.includes(tok))) return false;
        }
        return true;
      });
      const source: TemplateSource = isOffline
        ? "bundled"
        : fetched.source === "remote"
          ? fetched.cached && !fetched.revalidated
            ? "cache"
            : "remote"
          : "bundled";
      const stale = !isOffline && fetched.source !== "remote";
      const warning = stale
        ? (fetched.error ?? "Could not reach remote templates registry; using bundled templates.")
        : undefined;
      const cachedAt =
        !isOffline && fetched.source === "remote" && fetched.fetchedAtMs !== undefined
          ? iso(fetched.fetchedAtMs)
          : undefined;
      return {
        templates: filtered,
        categories,
        source,
        offlineMode: isOffline,
        ...(stale ? { stale: true } : {}),
        ...(cachedAt ? { cachedAt } : {}),
        ...(warning ? { warning } : {}),
      };
    },
    "templates.get": async ({ templateId, refresh }) => {
      check(
        TEMPLATE_ID_RE.test(templateId),
        "VALIDATION_ERROR",
        `Invalid template id "${templateId}".`,
      );
      const regSettings = await loadRegistriesSettings();
      const isOffline = !isSystemRegistryActive(regSettings, "templates");
      const fetched = await registryClient.getTemplates({
        settings: regSettings,
        forceRefresh: Boolean(refresh),
      });
      const entry = must(
        (fetched.data?.templates ?? []).find(
          (t) => TEMPLATE_ID_RE.test(t.id) && t.id === templateId,
        ),
        `Template "${templateId}" not found.`,
      );
      const yamlRes = await registryClient.getTemplateYaml(entry, {
        registrySource: fetched.source,
        settings: regSettings,
        forceRefresh: Boolean(refresh),
      });
      const device =
        extractTemplateDeviceFromYaml(yamlRes.yaml, entry.mode) ??
        (await registryClient.resolveTemplateDevice(entry));
      const indexStale = !isOffline && fetched.source !== "remote";
      const stale = indexStale || yamlRes.stale === true;
      const warning =
        yamlRes.warning ??
        (indexStale
          ? (fetched.error ?? "Could not reach remote templates registry; using bundled templates.")
          : undefined);
      const source: TemplateSource = isOffline ? "bundled" : yamlRes.source;
      const cachedAtMs = yamlRes.fetchedAtMs ?? fetched.fetchedAtMs;
      const cachedAt =
        !isOffline && source !== "bundled" && cachedAtMs !== undefined
          ? iso(cachedAtMs)
          : undefined;
      return {
        id: entry.id,
        name: entry.name,
        mode: entry.mode,
        categories: [...entry.categories],
        tags: [...entry.tags],
        summary: entry.summary,
        yamlUrl: entry.yamlUrl,
        sha256: yamlRes.sha256,
        ...(device ? { device } : {}),
        yaml: yamlRes.yaml,
        source,
        offlineMode: isOffline,
        ...(stale ? { stale: true } : {}),
        ...(cachedAt ? { cachedAt } : {}),
        ...(warning ? { warning } : {}),
      };
    },
    "system.updates": async ({ refresh }, { nowMs }) => {
      const regSettings = await loadRegistriesSettings();
      const offlineMode = regSettings.offlineMode;
      const updatesActive = isSystemRegistryActive(regSettings, "updates");

      let controlRegistrySource: RegistrySource = "offline";
      let updatesStale = false;
      let updatesWarning: S | undefined;
      let updatesCheckedAtMs: number | undefined;
      let releasesData: ReleasesRegistryV1 | null = null;

      const fetchedUpdates = await registryClient.getUpdates({
        settings: regSettings,
        forceRefresh: Boolean(refresh),
      });
      if (updatesActive) {
        updatesCheckedAtMs = fetchedUpdates.fetchedAtMs;
        if (fetchedUpdates.source === "remote") {
          controlRegistrySource =
            fetchedUpdates.cached && !fetchedUpdates.revalidated ? "cache" : "remote";
          releasesData = fetchedUpdates.data;
        } else {
          controlRegistrySource = "bundled";
          releasesData = fetchedUpdates.data;
          updatesStale = true;
          updatesWarning = fetchedUpdates.error ?? "Could not reach remote releases registry.";
        }
      } else {
        // Offline or updates feed disabled: zero outbound fetches, but still read bundled
        // `releases.json` so air-gapped Control resolves `minRunnerVersion` locally.
        releasesData = fetchedUpdates.data;
      }

      const resolvedControl = resolveLatestControlVersion(
        controlVersion,
        updatesActive ? releasesData : null,
      );
      const currentReleaseEntry =
        releasesData?.releases.find((r) => r.version === controlVersion) ?? null;
      const runnerMinVersion = currentReleaseEntry?.minRunnerVersion;
      const displayMinRunnerVersion = resolvedControl.updateAvailable
        ? (resolvedControl.release?.minRunnerVersion ?? runnerMinVersion)
        : runnerMinVersion;

      const control = {
        current: resolvedControl.current,
        latest: resolvedControl.latest,
        updateAvailable: resolvedControl.updateAvailable,
        channel: resolvedControl.channel,
        registrySource: controlRegistrySource,
        ...(resolvedControl.release?.publishedAt
          ? { publishedAt: resolvedControl.release.publishedAt }
          : {}),
        ...(resolvedControl.release?.notesUrl
          ? { notesUrl: resolvedControl.release.notesUrl }
          : {}),
        ...(displayMinRunnerVersion ? { minRunnerVersion: displayMinRunnerVersion } : {}),
        upgradeCommand:
          resolvedControl.updateAvailable && resolvedControl.release?.tag
            ? `thermite update ${resolvedControl.release.tag}`
            : "thermite update",
        dockerUpgradeCommand: resolvedControl.release?.image
          ? `docker pull ${resolvedControl.release.image} && docker compose up -d`
          : "docker compose pull && docker compose up -d",
      };

      const machineRows = await q<{ machine_id: S; name: S; status: S }>`
        SELECT machine_id, name, status FROM thermite_machines WHERE status <> 'retired' ORDER BY enrolled_at ASC
      `;
      const runners: Array<{
        machineId: S;
        name: S;
        runnerVersion: S | null;
        status: ReturnType<typeof classifyRunnerVersion>;
        machineStatus: M.MachineStatus;
      }> = [];
      for (const r of machineRows) {
        const machineId = str(r.machine_id);
        const live = st().machines[machineId];
        const machineStatus = live?.status ?? (r.status as M.MachineStatus);
        if (machineStatus === "retired") continue;
        const runnerVersion = live?.runnerVersion ?? null;
        const status = classifyRunnerVersion(runnerVersion, controlVersion, runnerMinVersion);
        runners.push({
          machineId,
          name: str(r.name),
          runnerVersion,
          status,
          machineStatus,
        });
      }

      const plugState = await collectPluginListState(Boolean(refresh), nowMs, regSettings);
      const pluginsMap: Record<S, SystemPluginUpdateEntry> = {};
      for (const p of plugState.plugins) {
        pluginsMap[p.name] = {
          name: p.name,
          version: p.version,
          ...(p.bundledVersion !== undefined ? { bundledVersion: p.bundledVersion } : {}),
          ...(p.overlayVersion !== undefined ? { overlayVersion: p.overlayVersion } : {}),
          ...(p.latestVersion !== undefined ? { latestVersion: p.latestVersion } : {}),
          updateAvailable: Boolean(p.updateAvailable),
          ...(p.updateSource !== undefined ? { updateSource: p.updateSource } : {}),
          ...(p.updateSummary !== undefined ? { updateSummary: p.updateSummary } : {}),
          ...(p.changelogUrl !== undefined ? { changelogUrl: p.changelogUrl } : {}),
          ...(p.registrySource !== undefined ? { registrySource: p.registrySource } : {}),
          ...(p.minThermite !== undefined ? { minThermite: p.minThermite } : {}),
          ...(p.compatible !== undefined ? { compatible: p.compatible } : {}),
          ...(p.core !== undefined ? { core: p.core } : {}),
          ...(p.bundled !== undefined ? { bundled: p.bundled } : {}),
          ...(p.restartRecommended !== undefined
            ? { restartRecommended: p.restartRecommended }
            : {}),
        };
      }

      const stale = updatesStale || Boolean(plugState.stale);
      const warnings = [updatesWarning, plugState.warning].filter((w): w is S => Boolean(w));
      const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
      const checkedAt = iso(updatesCheckedAtMs ?? nowMs);

      const installUrls = resolveInstallUrls({
        installUrl: deps.installUrl ?? process.env.THERMITE_INSTALL_URL,
        appTarballUrl: deps.appTarballUrl ?? process.env.THERMITE_APP_TARBALL_URL,
      });
      const tarEnv = installUrls.appTarballUrl
        ? `THERMITE_APP_TARBALL_URL=${installUrls.appTarballUrl} `
        : "";
      const targetRunnerTag = controlVersion.startsWith("v")
        ? controlVersion
        : `v${controlVersion}`;

      return {
        offlineMode,
        control,
        runners,
        plugins: pluginsMap,
        upgradeCommand: `curl -fsSL ${installUrls.joinScriptUrl} | ${tarEnv}sh -s -- --upgrade --version ${targetRunnerTag}`,
        controlUpgradeCommand: "thermite update",
        offlineUpgradeHint:
          "Set THERMITE_SOURCE_DIR=/path/to/thermite and re-run join.sh --upgrade for air-gapped runner upgrades.",
        checkedAt,
        ...(stale ? { stale: true } : {}),
        ...(warning ? { warning } : {}),
      };
    },
    "explorer.views_list": async (input, { grant, nowMs, auth, viaWebPairing }) => {
      const scopeCtx = buildTelemetryScope(
        grant,
        nowMs,
        auth.callerKind,
        Boolean(viaWebPairing || auth.viaWebPairing),
      );
      const views = await listExplorerViews(q, input, scopeCtx, st().runs);
      return { views };
    },
    "explorer.views_save": async (input, { grant, actor, nowMs, auth, viaWebPairing }) => {
      const scopeCtx = buildTelemetryScope(
        grant,
        nowMs,
        auth.callerKind,
        Boolean(viaWebPairing || auth.viaWebPairing),
      );
      const view = await saveExplorerView(q, input, actor.principalId, scopeCtx, st().runs);
      return { view };
    },
    "explorer.views_delete": async ({ viewId }, { grant, nowMs, auth, viaWebPairing }) => {
      const scopeCtx = buildTelemetryScope(
        grant,
        nowMs,
        auth.callerKind,
        Boolean(viaWebPairing || auth.viaWebPairing),
      );
      return deleteExplorerView(q, viewId, scopeCtx, st().runs);
    },
    "analytics.query": async (input, { grant, nowMs, auth, viaWebPairing }) => {
      const scopeCtx = buildTelemetryScope(
        grant,
        nowMs,
        auth.callerKind,
        Boolean(viaWebPairing || auth.viaWebPairing),
      );
      const pricingSettings = await loadPricingSettings();
      return runAnalyticsQuery(q, input, scopeCtx, {
        nowMs,
        modelSubscriptionCostWithApiPricing: pricingSettings.modelSubscriptionCostWithApiPricing,
      });
    },
  };
  door = createDoorExecutor({
    handlers,
    installedPluginPrefixes: deps.installedPluginPrefixes,
    onAudit: async (e) => {
      if (e.scope) {
        await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,scope) VALUES (${iso(e.at)},${e.action},${e.capability},${e.principalId},${e.principalKind},${e.grantId},TRUE,${JSON.stringify(e.scope)}::jsonb)`;
      } else {
        await q`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok) VALUES (${iso(e.at)},${e.action},${e.capability},${e.principalId},${e.principalKind},${e.grantId},TRUE)`;
      }
    },
  });
  return door;
}
