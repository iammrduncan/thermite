import { z } from "zod";
import {
  toGpuMilliShare,
  validateGpuMilliShare,
  WHOLE_GPU_MILLI_SHARE,
} from "../machine/resources.ts";
import {
  type CampaignExtensionOverride,
  CampaignExtensionOverrideSchema,
  type CampaignExtensions,
  type CampaignExtensionsPatch,
  CampaignExtensionsPatchSchema,
  CampaignExtensionsSchema,
} from "../plugin/agent-extensions.ts";
import {
  CAMPAIGN_MODE_RE,
  PLUGIN_NAME_RE,
  SEMVER_RE,
  type ThemeMeta,
  ThemeMetaSchema,
} from "../plugin/manifest.ts";
import type { CoreCapability } from "../policy/index.ts";
import { ProviderAuthStatusSchema } from "../providers/auth-status.ts";
import {
  type ControlUpdateChannel,
  ControlUpdateChannelSchema,
  type PluginTier,
  PluginTierSchema,
  RegistryEntrySettingPatchSchema,
  RegistryEntrySettingSchema,
  type RunnerVersionStatus,
  RunnerVersionStatusSchema,
  SHA256_HEX_RE,
  SystemRegistriesSettingsPatchSchema,
  SystemRegistriesSettingsSchema,
  TEMPLATE_ID_RE,
} from "../registries.ts";
import {
  AnalyticsQueryInputSchema,
  AnalyticsQueryOutputSchema,
  EXPLORER_VIEW_ID_RE,
  ExplorerViewQuerySpecSchema,
  ExplorerViewSaveInputSchema,
  ExplorerViewSchema,
  FacetBucketSchema,
  HistogramBucketSchema,
  LlmPayloadCaptureModeSchema,
  LlmRequestSummarySchema,
  LogEntrySchema,
  LogLevelSchema,
  LogSortSchema,
  LogSourceSchema,
  LogStreamSchema,
  LogsFilterBase,
  ObservabilitySettingsPatchSchema,
  ObservabilitySettingsSchema,
  QuerySpecSchema,
} from "../telemetry/index.ts";
import { isValidAttemptArtifactName } from "./artifacts.ts";
import { type ActionDef, type ActionScope, defineAction, type HttpMethod } from "./types.ts";

export type {
  CampaignExtensionOverride,
  CampaignExtensions,
  CampaignExtensionsPatch,
  ControlUpdateChannel,
  PluginTier,
  RunnerVersionStatus,
  ThemeMeta,
};
export {
  AnalyticsQueryInputSchema,
  AnalyticsQueryOutputSchema,
  CampaignExtensionOverrideSchema,
  CampaignExtensionsPatchSchema,
  CampaignExtensionsSchema,
  ControlUpdateChannelSchema,
  ExplorerViewQuerySpecSchema,
  ExplorerViewSaveInputSchema,
  ExplorerViewSchema,
  FacetBucketSchema,
  HistogramBucketSchema,
  LlmPayloadCaptureModeSchema,
  LlmRequestSummarySchema,
  LogEntrySchema,
  LogLevelSchema,
  LogSortSchema,
  LogSourceSchema,
  LogStreamSchema,
  LogsFilterBase,
  ObservabilitySettingsPatchSchema,
  ObservabilitySettingsSchema,
  QuerySpecSchema,
  RegistryEntrySettingPatchSchema,
  RegistryEntrySettingSchema,
  RunnerVersionStatusSchema,
  SystemRegistriesSettingsPatchSchema,
  SystemRegistriesSettingsSchema,
};

const s = z.string();
const id = s.min(1);
const opt = s.optional();
const b = z.boolean();
const ob = b.optional();
const ss = z.array(s);
const oss = ss.optional();
const rec = z.record(s, z.unknown());
const uInt = z.number().int().nonnegative().optional();
const lim = z.number().int().min(1).max(200).optional();
const kbLim = z.number().int().min(1).max(100).default(10);
const ttl = z.number().int().min(60).max(86400).optional();
const o = z.object;
const lit = z.literal;
const e = z.enum;
const arr = z.array;
const Mode = e(["hill_climb", "goal", "research"]);
const RunSt = e([
  "bootstrapping",
  "awaiting_confirmation",
  "running",
  "paused",
  "completed",
  "closed",
]);
const MachSt = e(["online", "draining", "offline", "retired"]);
const Res = e(["approve", "decline", "override", "resume", "dismiss"]);
const Prin = e(["owner_session", "delegated_agent", "operator_token", "ci_token"]);
const Prof = e(["viewer", "operator", "autonomous_delegate", "owner"]);
const KbKind = e(["campaign", "shared", "private"]);
const NeedSt = e(["open", "resolved"]);
const ItemKindBase = e([
  "note",
  "lesson",
  "plan",
  "finding",
  "decision",
  "experiment",
  "attempt",
  "verdict",
  "doc",
  "source",
  "transcript",
]);
const ItemKind = ItemKindBase.default("note");
const aBase = { attemptId: s, runId: s };
const wall = { wallPlugin: id, wallVersion: id };
const pNum = z.number().positive().optional();
const pInt = z.number().int().positive().optional();
const utf8 = new TextEncoder();
const isMid = (v: string) =>
  utf8.encode(v).length <= 1024 && [...v].every((c) => c.charCodeAt(0) >= 32 && c !== "\x7f");
const mIdStr = s.trim().min(1).max(1024).refine(isMid, "Invalid modelId");
const pIdStr = s.trim().min(1).max(128);
const rolesOf = <V extends z.ZodType>(v: V) =>
  o({ worker: v, advisor: v, research: v, judge: v }).strict();
export const ReasoningEffortSchema = e(["default", "off", "low", "medium", "high", "xhigh", "max"]);
export const ModelRoleSchema = e(["worker", "advisor", "research", "judge"]);
export const ModelApplyModeSchema = e(["next_attempt", "apply_now"]);
const [efO, pO, mO] = [ReasoningEffortSchema.optional(), pIdStr.optional(), mIdStr.optional()];
const efN = ReasoningEffortSchema.nullable().optional();
const [pN, mN] = [pIdStr.nullable().optional(), mIdStr.nullable().optional()];
const tempO = z.number().min(0).max(2).optional();
const topPO = z.number().gt(0).lte(1).optional();
const tempN = z.number().min(0).max(2).nullable().optional();
const topPN = z.number().gt(0).lte(1).nullable().optional();
const msS = o({
  providerId: pO,
  providerKind: pO,
  modelId: mO,
  effort: efO,
  temperature: tempO,
  topP: topPO,
}).strict();
const msP = o({
  providerId: pN,
  providerKind: pN,
  modelId: mN,
  effort: efN,
  temperature: tempN,
  topP: topPN,
}).strict();
export const [ModelSpecSchema, ModelSpecPatchSchema] = [msS, msP];
const [mOpt, mPOpt] = [msS.optional(), msP.nullable().optional()];
const [rS, rP] = [rolesOf(mOpt).optional(), rolesOf(mPOpt).nullable().optional()];
const [lS, lP] = [z.record(id, msS).optional(), z.record(id, msP.nullable()).nullable().optional()];
export const AdvisorModelsConfigSchema = o({
  teachers: arr(msS).max(5).readonly().optional(),
  combiner: mOpt,
  combinerEnabled: ob,
  auditor: mOpt,
  reviewer: mOpt,
}).strict();
export const AdvisorModelsConfigPatchSchema = o({
  teachers: arr(msS).max(5).readonly().nullable().optional(),
  combiner: mPOpt,
  combinerEnabled: b.nullable().optional(),
  auditor: mPOpt,
  reviewer: mPOpt,
}).strict();
export const RunModelConfigSchema = o({
  default: mOpt,
  fallback: mOpt,
  roles: rS,
  lanes: lS,
  advisors: AdvisorModelsConfigSchema.optional(),
}).strict();
export const RunModelConfigPatchSchema = o({
  default: mPOpt,
  fallback: mPOpt,
  roles: rP,
  lanes: lP,
  advisors: AdvisorModelsConfigPatchSchema.nullable().optional(),
}).strict();
const pvMeta = { providerId: opt, providerKind: opt, providerName: opt };
const attProv = o({ ...pvMeta, modelId: id, effort: opt, harness: opt });
export const AttemptModelProvenanceSchema = attProv;
const nnInt = z.number().int().nonnegative();
export const UsageTotalsSchema = o({
  inputTokens: nnInt,
  outputTokens: nnInt,
  cacheReadTokens: nnInt,
  cacheWriteTokens: nnInt,
  reasoningTokens: nnInt.optional(),
  costUsd: z.number().nonnegative().nullable(),
  calls: nnInt,
});
export const ModelCatalogSourceSchema = e(["live", "cache", "stale", "stale_cache", "static"]);
const pv1 = { id: s, kind: s, name: s, authKind: s, apiShape: s, baseUrl: s.nullable() };
const pv2 = { enabled: b, hasSecret: b, isDefault: b, defaultModel: opt, defaultEffort: efO };
const pv3 = {
  modelIds: oss,
  contextWindow: pInt,
  temperature: tempO,
  topP: topPO,
  authStatus: ProviderAuthStatusSchema.optional(),
  tokenExpiresAt: opt,
  canRefresh: ob,
  authError: opt,
  authCheckedAt: opt,
  createdAt: s,
  updatedAt: s,
};
export const ProviderSummarySchema = o({ ...pv1, ...pv2, ...pv3 });
const pm1 = { id: s, name: opt, contextWindow: pInt, supportsToolUse: ob, supportsVision: ob };
const pm2 = { supportsReasoning: ob, supportedEfforts: arr(ReasoningEffortSchema).optional() };
export const ProviderModelOptionSchema = o({ ...pm1, ...pm2 });
const mc1 = { ok: b, source: e(["yaml", "workspace_default", "none"]), ...pvMeta };
const ModelCheck = o({ ...mc1, modelId: opt, effort: efO, summary: s });
export const GitCredentialKindSchema = e(["https_pat", "ssh_key"]);
export const RunGitModeSchema = e(["remote_push", "internal_mirror", "internal_managed"]);
export const GitPushCheckMethodSchema = e([
  "https_receive_pack",
  "ssh_receive_pack",
  "local_fs",
  "none",
]);
export const GitPreflightResultSchema = o({
  readable: b,
  pushable: b,
  resolvedGitMode: RunGitModeSchema,
  pushCheckMethod: GitPushCheckMethodSchema.optional(),
  clonePath: opt,
  warnings: oss,
  detail: opt,
  checkedAt: uInt,
});
export const GitCheckSchema = o({
  ok: b,
  repoUrl: opt,
  scheme: e(["https", "ssh", "local"]).optional(),
  readable: ob,
  pushable: ob,
  resolvedGitMode: RunGitModeSchema.optional(),
  pushCheckMethod: GitPushCheckMethodSchema.optional(),
  clonePath: opt,
  matchedCredential: o({
    id: s,
    name: s,
    kind: GitCredentialKindSchema,
    host: s,
    pathPrefix: s.nullable().optional(),
  }).optional(),
  summary: s,
  warnings: oss,
});
export const GpuIsolationModeSchema = e(["exclusive", "mig", "mps_soft", "unisolated_time_slice"]);
export const FractionalCapabilitiesSchema = o({
  supported: b,
  modes: arr(GpuIsolationModeSchema).max(8).readonly(),
  minMilliShare: z.number().int().min(100).max(WHOLE_GPU_MILLI_SHARE).optional(),
  migInstance: ob,
  parentDeviceId: opt,
  mpsPipeDir: opt,
  notice: opt,
});
export const PoolIsolationPreferenceSchema = e(["auto", "exclusive", "mig", "mps", "time_slice"]);
export const ResourcePoolRoleSchema = z.union([
  e(["judge", "worker", "shared"]),
  o({ laneId: id }).strict(),
]);
export const DeviceFractionSpecSchema = o({
  deviceId: id,
  gpuShare: z.number().positive().max(1).optional(),
  gpuMilliShare: z.number().int().min(100).max(WHOLE_GPU_MILLI_SHARE).optional(),
  gpuMemoryMb: pInt,
  isolationPreference: PoolIsolationPreferenceSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.gpuShare !== undefined) {
    const check = validateGpuMilliShare(toGpuMilliShare(v.gpuShare));
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["gpuShare"],
        message: check.error ?? "Invalid gpuShare",
      });
    }
  }
  if (v.gpuMilliShare !== undefined) {
    const check = validateGpuMilliShare(v.gpuMilliShare);
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["gpuMilliShare"],
        message: check.error ?? "Invalid gpuMilliShare",
      });
    }
  }
});
export const ResourcePoolEntrySchema = o({
  poolId: id,
  role: ResourcePoolRoleSchema,
  machineId: opt,
  cpuCores: z.number().positive().max(1024).optional(),
  memoryMb: pInt,
  diskMb: pInt,
  gpuShare: z.number().nonnegative().max(64).optional(),
  gpuMemoryMb: pInt,
  deviceIds: arr(id).max(64).readonly().optional(),
  devices: arr(DeviceFractionSpecSchema).max(64).readonly().optional(),
  attachedDevices: arr(id).max(64).readonly().optional(),
  isolationPreference: PoolIsolationPreferenceSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.gpuShare !== undefined && v.gpuShare > 0) {
    const milli = toGpuMilliShare(v.gpuShare);
    if (!Number.isInteger(milli) || milli < 100) {
      ctx.addIssue({
        code: "custom",
        path: ["gpuShare"],
        message: "Pool gpuShare must be 0 or >= 0.1 (100 milli-share).",
      });
    }
  }
});
export const ExperimentDemandSchema = o({
  cpuCores: z.number().positive().max(1024).optional(),
  memoryMb: pInt,
  diskMb: pInt,
  gpuShare: z.number().nonnegative().max(64).optional(),
  gpuMemoryMb: pInt,
  attachedDevices: arr(id).max(64).readonly().optional(),
  exclusiveDevice: ob,
}).superRefine((v, ctx) => {
  if (v.gpuShare !== undefined) {
    const check = validateGpuMilliShare(toGpuMilliShare(v.gpuShare), { allowZero: true });
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["gpuShare"],
        message: check.error ?? "Invalid experimentDemand.gpuShare",
      });
    }
  }
});
export const LaneSubmitPolicySchema = e(["await_verdict", "async_continue"]);
export const SubmissionGateModeSchema = e(["verified_preview", "explicit_only"]);
export const RunParallelismConfigSchema = o({
  workerLanes: z.number().int().min(1).max(64).optional(),
  judgeConcurrency: z.number().int().min(1).max(32).optional(),
  experimentDemand: ExperimentDemandSchema.optional(),
  workerDemand: ExperimentDemandSchema.optional(),
  judgeDemand: ExperimentDemandSchema.optional(),
  laneSubmitPolicy: LaneSubmitPolicySchema.optional(),
  allowSharedJudgeTiming: ob,
  submissionGate: SubmissionGateModeSchema.optional(),
  workerMaxRegressionPct: z.number().min(0).max(1).optional(),
  workerProbe: ob,
});
export const ResourceLeaseSchema = o({
  gpuMilliShare: nnInt,
  cpuCores: z.number().positive().max(1024).optional(),
  memoryMb: pInt,
  diskMb: pInt,
  poolId: opt,
  deviceIds: arr(id).max(64).readonly().optional(),
  isolationMode: GpuIsolationModeSchema.optional(),
  exclusive: ob,
});
export const AnswerGradeSchema = e(["unanswered", "minimal", "solid", "thorough", "verified"]);
export const ResearchQuestionKindSchema = e(["question", "hypothesis", "claim"]);
export const ResearchQuestionSpecSchema = o({
  id,
  text: id,
  kind: ResearchQuestionKindSchema.optional(),
  targetGrade: AnswerGradeSchema.optional(),
  grade: AnswerGradeSchema.optional(),
  proposedBy: opt,
});
export const ResearchProgressClockSchema = o({
  activeElapsedMs: nnInt,
  lastResumedAt: uInt,
  lastProgressAt: nnInt,
  minDurationMs: uInt,
  noProgressCooldownMs: uInt,
  wrapUpRequestedAt: uInt,
});
export const ResearchOutputKindSchema = e(["paper", "report", "brief", "notes"]);
export const ResearchConfigSchema = o({
  minDurationMs: uInt,
  noProgressCooldownMs: uInt,
  targetGrade: AnswerGradeSchema.optional(),
  allowAgentProposedQuestions: ob,
  outputKind: ResearchOutputKindSchema.optional(),
  questions: arr(z.union([id, ResearchQuestionSpecSchema]))
    .max(64)
    .optional(),
}).strict();
export const PoolCheckEntrySchema = o({
  poolId: s,
  role: s,
  machineId: opt,
  effectiveSlots: nnInt,
  uncappedSlots: nnInt,
  cappedByRunnerLimit: ob,
  bottleneck: opt,
  errors: oss,
  warnings: oss,
});
export const PoolCheckSchema = o({
  ok: b,
  totalWorkerSlots: uInt,
  totalJudgeSlots: uInt,
  pools: arr(PoolCheckEntrySchema).optional(),
  timingGuardOk: ob,
  errors: oss,
  warnings: oss,
});
export const PoolUtilizationEntrySchema = o({
  poolId: s,
  role: s,
  machineId: opt,
  effectiveSlots: nnInt,
  activeJobs: nnInt,
  allocatedMilliShare: uInt,
  isolationMode: GpuIsolationModeSchema.optional(),
});
export const PoolUtilizationSchema = o({
  workerLanes: uInt,
  activeWorkerLanes: uInt,
  judgeConcurrency: uInt,
  workerSlotsTotal: uInt,
  workerSlotsUsed: uInt,
  judgeSlotsTotal: uInt,
  judgeSlotsUsed: uInt,
  pools: arr(PoolUtilizationEntrySchema).optional(),
});
const MachineResAlloc = o({
  machineId: id,
  cpuCores: z.number().positive().max(1024).optional(),
  memoryMb: pInt,
  gpuCount: z.number().int().nonnegative().max(64).optional(),
  gpuMemoryMb: pInt,
  deviceIds: arr(id).max(64).readonly().optional(),
});
const ResAlloc = o({
  cpuCores: z.number().positive().max(1024).optional(),
  memoryMb: pInt,
  gpuCount: z.number().int().nonnegative().max(64).optional(),
  gpuMemoryMb: pInt,
  machineId: opt,
  machines: arr(MachineResAlloc)
    .min(1)
    .max(64)
    .refine(
      (ms) => new Set(ms.map((m) => m.machineId)).size === ms.length,
      "Duplicate machineId in resources.machines",
    )
    .readonly()
    .optional(),
  pools: arr(ResourcePoolEntrySchema)
    .min(1)
    .max(64)
    .refine(
      (ps) => new Set(ps.map((p) => p.poolId)).size === ps.length,
      "Duplicate poolId in resources.pools",
    )
    .readonly()
    .optional(),
});
export const ResourceAllocationSchema = ResAlloc;
const MetricDir = e(["min", "max"]);
const GuardOpS = e(["<", "<=", ">", ">=", "=="]);
const MetricSpecS = o({
  metric: id,
  direction: MetricDir.optional(),
  unit: opt,
  label: opt,
});
const GuardMetricS = o({
  metric: id,
  op: GuardOpS,
  value: z.number().finite(),
  label: opt,
});
export const DEFAULT_RUNTIME_TMPFS_MB = 512;
export const DEFAULT_RUNTIME_TMPFS_EXEC = false;
export const DEFAULT_RUNTIME_MAX_PROCS = 1024;
export const DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS = 600_000;
export const MAX_DOCKERFILE_INLINE_BYTES = 16_384;
export const MAX_RUNTIME_GUIDANCE_CHARS = 2_000;
export const RUNTIME_MOUNT_PREFIXES = ["/artifacts/", "/data/", "/models/"] as const;
export const SAFE_VOLUME_NAME_RE = /^thermite-art-[a-z0-9._-]{1,96}$/;
export const ARTIFACT_PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
export const ARTIFACT_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
export const OCI_IMAGE_REF_RE =
  /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?:[0-9]{1,5}\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_.-]+)?(?:@sha256:[a-f0-9]{64})?$/;
export const RUNTIME_ARTIFACT_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
export const RUNTIME_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const RUNTIME_BUILD_ARG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const RUNTIME_SECRET_KEY_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL|AUTH_KEY|^AWS_)/i;
const BLOCKED_RUNTIME_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "PERL5OPT",
  "RUBYOPT",
  "BASH_ENV",
  "ENV",
]);
const SAFE_THERMITE_DF_RE = /^(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9._-]+)?$/i;
const DOCKERFILE_FROM_RE = /^\s*FROM\s+\S+/im;

const hasCtrl = (v: string) => [...v].some((c) => c.charCodeAt(0) < 32 || c === "\x7f");
export const isSecretRuntimeKey = (k: string): boolean => RUNTIME_SECRET_KEY_RE.test(k);
export const isBlockedRuntimeEnvKey = (k: string): boolean =>
  BLOCKED_RUNTIME_ENV_KEYS.has(k) || k.startsWith("DYLD_");
export const isValidOciImageRef = (v: string): boolean =>
  v.length > 0 &&
  v.length <= 256 &&
  OCI_IMAGE_REF_RE.test(v) &&
  !v.includes("..") &&
  !v.includes("//");
const SAFE_MOUNT_PREFIX_RE = /^\/[a-z][a-z0-9._-]{0,63}\/$/;
export const isValidSafeVolumeName = (v: string): boolean => SAFE_VOLUME_NAME_RE.test(v);
export const isValidRuntimeArtifactName = (v: string): boolean =>
  RUNTIME_ARTIFACT_NAME_RE.test(v) &&
  !v.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
export function isValidRuntimeMountTarget(v: string, extraPrefixes?: readonly string[]): boolean {
  if (!v || v.length > 256 || v.includes("\\") || hasCtrl(v) || /\s/.test(v)) return false;
  const prefixes: string[] = [...RUNTIME_MOUNT_PREFIXES];
  if (extraPrefixes) {
    for (const ep of extraPrefixes) {
      if (SAFE_MOUNT_PREFIX_RE.test(ep) && !prefixes.includes(ep)) prefixes.push(ep);
    }
  }
  const pfx = prefixes.find((p) => v.startsWith(p));
  if (!pfx) return false;
  const tail = v.slice(pfx.length);
  if (!tail) return false;
  return !tail.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}
export function isValidRuntimeDockerfilePath(v: string): boolean {
  if (!v || v.length > 256 || v.startsWith("/") || v.startsWith("-") || v.includes("\\"))
    return false;
  if (hasCtrl(v) || v === ".") return false;
  const segs = v.split("/");
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i] ?? "";
    const low = seg.toLowerCase();
    if (!seg || seg === "." || seg === ".." || low === ".git") return false;
    if (low === ".thermite") {
      if (i !== 0 || segs.length !== 2 || !SAFE_THERMITE_DF_RE.test(segs[1] ?? "")) return false;
    }
  }
  return true;
}
export function isValidRuntimeContextPath(v: string): boolean {
  if (v === ".") return true;
  if (!v || v.length > 256 || v.startsWith("/") || v.startsWith("-") || v.includes("\\"))
    return false;
  if (hasCtrl(v)) return false;
  return !v.split("/").some((seg) => {
    const low = seg.toLowerCase();
    return !seg || seg === "." || seg === ".." || low === ".git" || low === ".thermite";
  });
}

const rtImageS = s.max(256).refine(isValidOciImageRef, "Invalid OCI image reference.");
const rtDfS = s
  .max(256)
  .refine(isValidRuntimeDockerfilePath, "Invalid repo-relative runtime.dockerfile path.");
const rtCtxS = s
  .max(256)
  .refine(isValidRuntimeContextPath, "Invalid repo-relative runtime.context path.");
const rtDfInlineS = s
  .refine((v) => v.trim().length > 0, "runtime.dockerfile_inline cannot be empty.")
  .refine(
    (v) => utf8.encode(v).length <= MAX_DOCKERFILE_INLINE_BYTES,
    `runtime.dockerfile_inline exceeds ${MAX_DOCKERFILE_INLINE_BYTES} UTF-8 bytes.`,
  )
  .refine(
    (v) => DOCKERFILE_FROM_RE.test(v),
    "runtime.dockerfile_inline must contain at least one FROM instruction.",
  );
const rtEnvKeyS = s
  .regex(RUNTIME_ENV_KEY_RE, "Env var name must be uppercase ASCII identifier.")
  .refine((k) => !isBlockedRuntimeEnvKey(k), "Blocked loader/runtime injection env var.")
  .refine((k) => !isSecretRuntimeKey(k), "Secret-shaped env var names are forbidden in runtime.");
const rtBuildArgsS = z.record(s, s.max(256)).superRefine((m, ctx) => {
  const entries = Object.entries(m);
  if (entries.length > 32) {
    ctx.addIssue({ code: "custom", message: "At most 32 runtime.build_args entries." });
    return;
  }
  for (const [k, v] of entries) {
    if (!RUNTIME_BUILD_ARG_KEY_RE.test(k)) {
      ctx.addIssue({ code: "custom", path: [k], message: `Invalid build arg name "${k}".` });
    } else if (isSecretRuntimeKey(k)) {
      ctx.addIssue({
        code: "custom",
        path: [k],
        message: `Secret-shaped build arg "${k}" is forbidden.`,
      });
    }
    if (hasCtrl(v)) {
      ctx.addIssue({
        code: "custom",
        path: [k],
        message: `Control characters are forbidden in build arg "${k}".`,
      });
    }
  }
});
const rtEnvS = z.record(s, s.max(1024)).superRefine((m, ctx) => {
  const entries = Object.entries(m);
  if (entries.length > 32) {
    ctx.addIssue({ code: "custom", message: "At most 32 runtime.env entries." });
    return;
  }
  for (const [k, v] of entries) {
    if (!RUNTIME_ENV_KEY_RE.test(k)) {
      ctx.addIssue({ code: "custom", path: [k], message: `Invalid runtime.env key "${k}".` });
    } else if (isBlockedRuntimeEnvKey(k)) {
      ctx.addIssue({
        code: "custom",
        path: [k],
        message: `Loader/runtime injection key "${k}" is forbidden in runtime.env.`,
      });
    } else if (isSecretRuntimeKey(k)) {
      ctx.addIssue({
        code: "custom",
        path: [k],
        message: `Secret-shaped key "${k}" is forbidden in runtime.env.`,
      });
    }
    if (v.includes("\0")) {
      ctx.addIssue({
        code: "custom",
        path: [k],
        message: `NUL byte is forbidden in runtime.env["${k}"].`,
      });
    }
  }
});
const rtMountFilePatternS = s
  .trim()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      !hasCtrl(v) && !v.startsWith("/") && !v.includes("\\") && !/(?:^|\/)\.\.(?:\/|$)/.test(v),
    "Invalid runtime mount file pattern.",
  );
export const CampaignRuntimeMountSchema = o({
  artifact: s.refine(isValidRuntimeArtifactName, "Invalid logical runtime artifact name."),
  target: s.refine(
    (v) => isValidRuntimeMountTarget(v),
    "Mount target must stay under /artifacts/, /data/, or /models/ without traversal.",
  ),
  env: rtEnvKeyS.optional(),
  optional: ob,
  provider: s.regex(ARTIFACT_PROVIDER_ID_RE, "Invalid artifact provider id.").optional(),
  source: s
    .trim()
    .min(1)
    .max(1024)
    .refine((v) => !hasCtrl(v), "Control characters are forbidden in runtime mount source.")
    .optional(),
  revision: s
    .trim()
    .min(1)
    .max(256)
    .refine(
      (v) => !hasCtrl(v) && !/\s/.test(v),
      "Whitespace and control characters are forbidden in runtime mount revision.",
    )
    .optional(),
  files: arr(rtMountFilePatternS).max(64).optional(),
  digest: s.regex(ARTIFACT_DIGEST_RE, 'Mount digest must be "sha256:<64-hex>".').optional(),
}).strict();
const rtMountsS = arr(CampaignRuntimeMountSchema)
  .max(16)
  .superRefine((ms, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < ms.length; i += 1) {
      const tgt = ms[i]?.target ?? "";
      if (seen.has(tgt)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "target"],
          message: `Duplicate runtime mount target "${tgt}".`,
        });
      }
      seen.add(tgt);
    }
  });
const rtTmpfsMbS = z.number().int().min(64).max(16_384);
const rtMaxProcsS = z.number().int().min(64).max(8_192);
const rtPrepToS = z.number().int().min(10_000).max(3_600_000);
const rtHostAllowS = arr(rtEnvKeyS).max(16);
const rtGuidanceS = s.max(MAX_RUNTIME_GUIDANCE_CHARS);

const BLOCKED_CACHE_MOUNT_ROOTS = new Set([
  "workspace",
  "judge-hidden",
  "etc",
  "proc",
  "sys",
  "dev",
  "run",
  "var/run",
  "bin",
  "sbin",
  "usr",
  "lib",
  "lib64",
]);

export function isValidBuildCacheMountPath(v: string): boolean {
  if (!v || v.length > 256 || !v.startsWith("/") || v.includes("\\") || v.includes(":")) {
    return false;
  }
  if (hasCtrl(v) || /\s/.test(v) || v.includes("//")) return false;
  const trimmed = v.replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return false;
  const segs = trimmed.slice(1).split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) return false;
  const first = (segs[0] ?? "").toLowerCase();
  const firstTwo = segs.length >= 2 ? `${first}/${(segs[1] ?? "").toLowerCase()}` : first;
  return !BLOCKED_CACHE_MOUNT_ROOTS.has(first) && !BLOCKED_CACHE_MOUNT_ROOTS.has(firstTwo);
}

const BLOCKED_HIDDEN_MOUNT_ROOTS = new Set([
  "workspace",
  "etc",
  "proc",
  "sys",
  "dev",
  "run",
  "bin",
  "sbin",
  "usr",
  "lib",
  "lib64",
]);

export function isValidHiddenMountAt(v: string): boolean {
  if (!v || v.length > 256 || !v.startsWith("/") || v.includes("\\") || v.includes(":")) {
    return false;
  }
  if (hasCtrl(v) || /\s/.test(v) || v.includes("//")) return false;
  const trimmed = v.replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return false;
  const segs = trimmed.slice(1).split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) return false;
  const first = (segs[0] ?? "").toLowerCase();
  return !BLOCKED_HIDDEN_MOUNT_ROOTS.has(first);
}

export const CampaignBuildCacheSchema = o({
  enabled: ob,
  paths: arr(
    s.refine(
      isValidBuildCacheMountPath,
      "Build cache path must be an absolute path outside /workspace, /judge-hidden, and system directories.",
    ),
  )
    .max(16)
    .optional(),
  env: rtEnvS.optional(),
  maxGb: z.number().positive().max(1024).optional(),
}).strict();

export const CampaignBuildCacheInputSchema = o({
  enabled: ob,
  paths: arr(
    s.refine(
      isValidBuildCacheMountPath,
      "Build cache path must be an absolute path outside /workspace, /judge-hidden, and system directories.",
    ),
  )
    .max(16)
    .optional(),
  env: rtEnvS.optional(),
  maxGb: z.number().positive().max(1024).optional(),
  max_gb: z.number().positive().max(1024).optional(),
})
  .strict()
  .superRefine((v, ctx) => {
    if (v.maxGb !== undefined && v.max_gb !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["max_gb"],
        message: 'Provide either "maxGb" or "max_gb", not both.',
      });
    }
  });

export const JudgeHiddenRepoSchema = o({
  url: id.max(2048),
  ref: opt,
  credentialId: opt,
  mountAt: s
    .trim()
    .min(1)
    .max(256)
    .refine(
      isValidHiddenMountAt,
      "judge.hidden.repo.mountAt must be an absolute path outside /workspace and system directories.",
    )
    .optional(),
}).strict();

export const JudgeHiddenSchema = o({
  repo: JudgeHiddenRepoSchema.optional(),
  mounts: rtMountsS.optional(),
  hiddenFeedback: e(["binary", "category"]).optional(),
}).strict();

export const JudgeSystem1Schema = o({
  mode: e(["prejudge", "replace"]),
  target: e(["reviewer", "auditor", "both"]),
  judgeId: opt,
  passThreshold: z.number().min(0).max(1).optional(),
  failThreshold: z.number().min(0).max(1).optional(),
})
  .strict()
  .superRefine((v, ctx) => {
    if (
      v.passThreshold !== undefined &&
      v.failThreshold !== undefined &&
      v.failThreshold > v.passThreshold
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["failThreshold"],
        message: "judge.system1.failThreshold cannot exceed passThreshold.",
      });
    }
  });

export const JudgeConfigSchema = o({
  hidden: JudgeHiddenSchema.optional(),
  system1: JudgeSystem1Schema.optional(),
}).strict();

type RuntimeLike = Readonly<{
  image?: string;
  dockerfile?: string;
  dockerfileInline?: string;
  dockerfile_inline?: string;
  context?: string;
  buildArgs?: Readonly<Record<string, string>>;
  build_args?: Readonly<Record<string, string>>;
  bootstrap?: boolean;
  guidance?: string;
  tmpfsMb?: number;
  tmpfs_mb?: number;
  tmpfsExec?: boolean;
  tmpfs_exec?: boolean;
  maxProcs?: number;
  max_procs?: number;
  prepareTimeoutMs?: number;
  prepare_timeout_ms?: number;
  hostEnvAllowlist?: readonly string[];
  host_env_allowlist?: readonly string[];
  buildCache?: unknown;
  build_cache?: unknown;
}>;

function refineRuntimeSpec(v: RuntimeLike, ctx: z.RefinementCtx) {
  const pairs: readonly (readonly [keyof RuntimeLike, keyof RuntimeLike])[] = [
    ["dockerfileInline", "dockerfile_inline"],
    ["buildArgs", "build_args"],
    ["tmpfsMb", "tmpfs_mb"],
    ["tmpfsExec", "tmpfs_exec"],
    ["maxProcs", "max_procs"],
    ["prepareTimeoutMs", "prepare_timeout_ms"],
    ["hostEnvAllowlist", "host_env_allowlist"],
    ["buildCache", "build_cache"],
  ];
  for (const [camel, snake] of pairs) {
    if (v[camel] !== undefined && v[snake] !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [String(snake)],
        message: `Provide either "${String(camel)}" or "${String(snake)}", not both.`,
      });
    }
  }
  const dfInline = v.dockerfileInline ?? v.dockerfile_inline;
  const sources = [v.image, v.dockerfile, dfInline].filter((x) => x !== undefined);
  if (sources.length > 1) {
    ctx.addIssue({
      code: "custom",
      message:
        "runtime.image, runtime.dockerfile, and runtime.dockerfile_inline are mutually exclusive.",
    });
  }
  if (v.guidance !== undefined && v.guidance.trim().length > 0 && v.bootstrap !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["guidance"],
      message: "runtime.guidance requires runtime.bootstrap: true.",
    });
  }
  if (v.context !== undefined && !v.dockerfile && !dfInline) {
    ctx.addIssue({
      code: "custom",
      path: ["context"],
      message:
        "runtime.context is only allowed when runtime.dockerfile or runtime.dockerfile_inline is set.",
    });
  }
}

export const CampaignRuntimeSchema = o({
  image: rtImageS.optional(),
  dockerfile: rtDfS.optional(),
  dockerfileInline: rtDfInlineS.optional(),
  context: rtCtxS.optional(),
  buildArgs: rtBuildArgsS.optional(),
  bootstrap: ob,
  guidance: rtGuidanceS.optional(),
  tmpfsMb: rtTmpfsMbS.default(DEFAULT_RUNTIME_TMPFS_MB),
  tmpfsExec: b.default(DEFAULT_RUNTIME_TMPFS_EXEC),
  maxProcs: rtMaxProcsS.default(DEFAULT_RUNTIME_MAX_PROCS),
  prepareTimeoutMs: rtPrepToS.default(DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS),
  mounts: rtMountsS.optional(),
  env: rtEnvS.optional(),
  hostEnvAllowlist: rtHostAllowS.optional(),
  buildCache: CampaignBuildCacheSchema.optional(),
})
  .strict()
  .superRefine(refineRuntimeSpec);

export const CampaignRuntimeInputSchema = o({
  image: rtImageS.optional(),
  dockerfile: rtDfS.optional(),
  dockerfileInline: rtDfInlineS.optional(),
  dockerfile_inline: rtDfInlineS.optional(),
  context: rtCtxS.optional(),
  buildArgs: rtBuildArgsS.optional(),
  build_args: rtBuildArgsS.optional(),
  bootstrap: ob,
  guidance: rtGuidanceS.optional(),
  tmpfsMb: rtTmpfsMbS.optional(),
  tmpfs_mb: rtTmpfsMbS.optional(),
  tmpfsExec: ob,
  tmpfs_exec: ob,
  maxProcs: rtMaxProcsS.optional(),
  max_procs: rtMaxProcsS.optional(),
  prepareTimeoutMs: rtPrepToS.optional(),
  prepare_timeout_ms: rtPrepToS.optional(),
  mounts: rtMountsS.optional(),
  env: rtEnvS.optional(),
  hostEnvAllowlist: rtHostAllowS.optional(),
  host_env_allowlist: rtHostAllowS.optional(),
  buildCache: CampaignBuildCacheInputSchema.optional(),
  build_cache: CampaignBuildCacheInputSchema.optional(),
})
  .strict()
  .superRefine(refineRuntimeSpec);

export type CampaignRuntimeInput = z.input<typeof CampaignRuntimeInputSchema>;

const RUNTIME_ALIAS_MAP: readonly (readonly [string, string])[] = [
  ["dockerfileInline", "dockerfile_inline"],
  ["buildArgs", "build_args"],
  ["tmpfsMb", "tmpfs_mb"],
  ["tmpfsExec", "tmpfs_exec"],
  ["maxProcs", "max_procs"],
  ["prepareTimeoutMs", "prepare_timeout_ms"],
  ["hostEnvAllowlist", "host_env_allowlist"],
  ["buildCache", "build_cache"],
];

export function normalizeCampaignRuntime(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const [camel, snake] of RUNTIME_ALIAS_MAP) {
    if (out[camel] === undefined && out[snake] !== undefined) out[camel] = out[snake];
    delete out[snake];
  }
  if (out.buildCache && typeof out.buildCache === "object" && !Array.isArray(out.buildCache)) {
    const bc: Record<string, unknown> = { ...(out.buildCache as Record<string, unknown>) };
    if (bc.maxGb === undefined && bc.max_gb !== undefined) bc.maxGb = bc.max_gb;
    delete bc.max_gb;
    out.buildCache = bc;
  }
  return out;
}

export const ModeRuntimePolicySchema = e(["none", "optional", "required"]);
export const ModeRuntimeRequirementsSchema = o({
  devicePolicy: ModeRuntimePolicySchema,
  wallPolicy: ModeRuntimePolicySchema,
  supportsRuntimeConfig: b,
  supportsBootstrapRuntime: ob,
  description: opt,
});
export const MachineDeviceProbeSchema = o({
  ok: b,
  devicePluginId: s,
  probes: z.record(s, s),
  detail: opt,
});
export const RuntimeImagePolicyModeSchema = e(["any", "allowlist"]);
export const ArtifactStorageTargetSchema = e(["container_volume", "runner_host"]);
export const MachineArtifactSourceSchema = e(["static", "local", "cached"]);
export const RuntimeCachePruneScopeSchema = e(["images", "artifacts", "build_cache", "all"]);
export const MachineRuntimeCapabilitiesSchema = o({
  containerEngine: e(["podman", "docker", "none"]).optional(),
  cdiReady: ob,
  allowDockerfileBuild: ob,
  imagePolicyMode: RuntimeImagePolicyModeSchema.optional(),
  requireDigestPin: ob,
  cacheUsedBytes: uInt,
  cacheLimitBytes: uInt,
  defaultImage: opt,
  artifactStorage: ArtifactStorageTargetSchema.optional(),
  artifactStorageLocked: ob,
  artifactCacheUsedBytes: uInt,
  artifactCacheLimitBytes: uInt,
  artifactProviders: oss,
  ctrlLane: ob,
  notebooksSupported: ob,
  allowNotebookEgress: ob,
});
export const MachineArtifactInfoSchema = o({
  name: s,
  kind: e(["file", "dir", "volume"]),
  sizeBytes: uInt,
  available: b,
  provider: opt,
  source: MachineArtifactSourceSchema.optional(),
  revision: opt,
  digest: opt,
  format: opt,
  storageTarget: ArtifactStorageTargetSchema.optional(),
  storage: ArtifactStorageTargetSchema.optional(),
  managed: ob,
  hasPickleWeights: ob,
  activeRuns: uInt,
  verifiedAt: opt,
  tags: oss,
  lastUsedAt: uInt,
});
export const RuntimePrepareStatusSchema = e(["preparing", "ready", "failed"]);
export const RuntimePrepareStageSchema = e([
  "prepare_artifacts",
  "prepare_image",
  "allocate_device",
  "verify_wall",
  "ready",
]);
export const RuntimePrepareArtifactStageSchema = e([
  "pending",
  "downloading",
  "verifying",
  "cached",
  "failed",
]);
export const RuntimePrepareArtifactProgressSchema = o({
  artifact: s,
  provider: opt,
  stage: RuntimePrepareArtifactStageSchema,
  bytesDone: uInt,
  bytesTotal: uInt,
  rateBps: z.number().nonnegative().optional(),
  digest: opt,
  detail: opt,
});
export const RunStartupStageSchema = e([
  "queued",
  "waiting_machine",
  "mirroring_repo",
  "preparing_runtime",
  "running_baseline",
  "ready",
]);
export const RunStartupStateSchema = o({
  stage: RunStartupStageSchema,
  epoch: z.number().int().positive(),
  detail: opt,
  startedAt: nnInt,
  updatedAt: nnInt,
});
export const RunRuntimePrepareStateSchema = o({
  status: RuntimePrepareStatusSchema,
  stage: RuntimePrepareStageSchema.optional(),
  machineId: opt,
  image: opt,
  imageDigest: opt,
  cacheHit: ob,
  detail: opt,
  artifacts: arr(RuntimePrepareArtifactProgressSchema).optional(),
  storageTarget: ArtifactStorageTargetSchema.optional(),
  judgeEpoch: pInt,
  startedAt: nnInt,
  updatedAt: nnInt,
});
export const RunArtifactSyncPreviewSchema = o({
  machineId: s,
  machineName: opt,
  storageTarget: ArtifactStorageTargetSchema.optional(),
  cachedCount: nnInt,
  downloadCount: nnInt,
  downloadBytes: uInt,
  missingArtifacts: ss,
  fetchableArtifacts: oss,
});
export type RunArtifactSyncPreview = z.output<typeof RunArtifactSyncPreviewSchema>;
export const RuntimeReadinessMachineSchema = o({
  machineId: s,
  name: opt,
  ready: b,
  deviceReady: b,
  artifactsReady: b,
  missingArtifacts: oss,
  fetchableArtifacts: oss,
  cachedArtifacts: oss,
  estimatedDownloadBytes: uInt,
  storageTarget: ArtifactStorageTargetSchema.optional(),
  issues: oss,
});
export const RuntimeReadinessSummarySchema = o({
  ready: b,
  requiredArtifacts: oss,
  machines: arr(RuntimeReadinessMachineSchema).optional(),
  issues: oss,
});

export const GoalKindSchema = e(["deterministic", "llm", "hybrid"]);
const BootstrapGoalSpecS = o({
  id,
  run: id,
  metric: opt,
  op: GuardOpS.optional(),
  value: z.number().finite().optional(),
  review: ob,
  watchPaths: arr(id).max(64).readonly().optional(),
  dependsOn: arr(id).max(64).readonly().optional(),
  kind: GoalKindSchema.optional(),
  rubric: s.max(8_000).optional(),
  judgeId: opt,
  hidden: ob,
  timeoutMs: pInt,
  continueOnFail: ob,
}).superRefine((g, ctx) => {
  const count = [g.metric !== undefined, g.op !== undefined, g.value !== undefined].filter(
    Boolean,
  ).length;
  if (count !== 0 && count !== 3) {
    ctx.addIssue({
      code: "custom",
      path: ["metric"],
      message: 'Goal threshold requires all three of "metric", "op", and "value", or none.',
    });
  }
});
export const CAMPAIGN_HANDOFF_V1_PATH = "handoff/campaign-output.v1.json" as const;
export const CampaignHandoffV1Schema = o({
  schemaVersion: lit("thermite.handoff.v1"),
  sourceRunId: id,
  campaignId: opt,
  mode: Mode,
  completedAt: uInt,
  completionReason: opt,
  gitRepoUrl: opt,
  gitCommitRef: opt,
  kbCollectionId: opt,
  summary: opt,
  proposedGoals: arr(BootstrapGoalSpecS).max(64).readonly().optional(),
  verifiedRuntime: CampaignRuntimeSchema.optional(),
  proposedOptimizations: arr(id).max(64).readonly().optional(),
  championAttemptId: opt,
  championMetric: z.number().finite().optional(),
  pctDelta: z.number().finite().optional(),
  informationalMetrics: z.record(s, z.number().finite()).optional(),
}).strict();
export function parseCampaignHandoffV1(raw: unknown) {
  return CampaignHandoffV1Schema.parse(raw);
}
const BootstrapStatusS = e(["running", "proposed", "confirmed", "failed"]);
const BootstrapProposalS = o({
  yaml: s,
  summary: s,
  rationale: opt,
  inspectedFiles: arr(s).readonly().optional(),
  build: opt,
  run: opt,
  check: opt,
  metric: opt,
  direction: MetricDir.optional(),
  goals: arr(BootstrapGoalSpecS).readonly().optional(),
  secondaryMetrics: arr(MetricSpecS).readonly().optional(),
  tertiaryMetrics: arr(MetricSpecS).readonly().optional(),
  guards: arr(GuardMetricS).readonly().optional(),
  editablePaths: arr(s).readonly().optional(),
  device: opt,
  runtime: CampaignRuntimeSchema.optional(),
});
const RunBootstrapStateS = o({
  status: BootstrapStatusS,
  objective: opt,
  repoUrl: opt,
  stage: opt,
  attempt: z.number().int().positive(),
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  proposal: BootstrapProposalS.optional(),
  error: opt,
  feedback: opt,
  model: AttemptModelProvenanceSchema.optional(),
});
const fin = z.number().finite().optional();
const RunModeOut = s.regex(CAMPAIGN_MODE_RE);
const capRec = <V extends z.ZodType>(val: V, max: number, label: string) =>
  z.record(s, val).refine((m) => Object.keys(m).length <= max, `At most ${max} ${label}`);
const gShared = {
  command: s,
  metric: opt,
  op: GuardOpS.optional(),
  target: fin,
  actual: fin,
  detail: opt,
};
export const GoalFrontierStageSchema = e([
  "build_fail",
  "build_ok_check_fail",
  "check_ok_partial_goals",
  "all_det_pass",
  "pass",
]);
export const GoalFrontierSummarySchema = o({
  frontierAttemptId: opt,
  frontierStage: GoalFrontierStageSchema.optional(),
  frontierMetMask: arr(s).max(64).optional(),
  frontierGeneration: uInt,
  wipHeadAttemptId: opt,
  wipStreak: uInt,
  wipLimit: uInt,
  noProgressStreak: uInt,
  bestFrontierAttemptId: opt,
  pinnedBaseAttemptId: opt,
  epochBaseCommitRef: opt,
});
export const JobOutcomeSchema = e(["ok", "invalid", "crash_infra", "timeout", "cancelled"]);
export const JobStepKindSchema = e(["build", "check", "goal"]);
export const JobStepOutcomeSchema = e([
  "ok",
  "invalid",
  "crash_infra",
  "timeout",
  "cancelled",
  "skipped",
]);
export const JobStepResultSchema = o({
  id: s,
  kind: JobStepKindSchema,
  outcome: JobStepOutcomeSchema,
  exitCode: z.number().int().nullable().optional(),
  durationMs: uInt,
  metrics: o({
    primary: fin,
    unit: opt,
    values: arr(z.number().finite()).max(64).optional(),
    extra: capRec(z.number().finite(), 32, "step extra metrics").optional(),
  }).optional(),
  errorHash: opt,
  error: opt,
  detail: opt,
});
export const GoalSummarySchema = o({
  met: nnInt,
  total: nnInt,
  failing: nnInt,
  measuring: nnInt,
  reviewPending: ob,
});
export const GoalProgressStatusSchema = e([
  "met",
  "failing",
  "measuring",
  "building",
  "checking",
  "blocked_by_build",
  "skipped",
  "carried_forward",
  "pending_validation",
  "unmeasured",
]);
const gRev = {
  reviewRequired: ob,
  reviewStatus: e(["passed", "failed", "pending", "skipped"]).optional(),
  lastAttemptId: opt,
};
export const GoalProgressSchema = o({
  id: s,
  status: GoalProgressStatusSchema,
  kind: GoalKindSchema.optional(),
  hidden: ob,
  ...gShared,
  ...gRev,
  dependsOn: arr(s).max(64).readonly().optional(),
  activeLaneId: opt,
  waitingOnGoalIds: arr(s).max(64).readonly().optional(),
  blockedByNeedId: opt,
});
export const GoalCheckSummarySchema = o({
  goalId: s,
  passed: b,
  notTargeted: ob,
  carriedForward: ob,
  ...gShared,
});
const rh1 = { hypothesisId: s, status: e(["active", "stalled", "settled"]), roundsCount: nnInt };
const rh2 = { latestDecision: opt, latestCertainty: opt, latestSummary: opt, oscillating: ob };
const ResEvS = o({
  sourcesArchived: nnInt,
  seedsBlocked: nnInt,
  verifiedQuotes: nnInt,
  rejectedQuotes: nnInt,
  reportItemId: uInt,
});
const rs1 = {
  sourceId: s,
  title: s,
  url: s,
  status: e(["archived", "blocked", "queued"]),
  verifiedQuotes: nnInt,
};
const ResSrcS = o({ ...rs1, sha256Short: opt, reason: opt, kbItemId: uInt });
export const ResearchProgressSchema = o({
  topic: s,
  questions: arr(s).max(30),
  hypotheses: arr(o({ ...rh1, ...rh2 })).max(50),
  evidence: ResEvS,
  sources: arr(ResSrcS).max(40).optional(),
  quotes: arr(o({ sourceId: s, title: s, url: s, quote: s, claim: opt }))
    .max(20)
    .optional(),
});
const cp1 = { id: s, label: s, state: e(["met", "failing", "running", "pending", "info"]) };
const CampProgItemS = o({ ...cp1, value: opt, target: opt, detail: opt, attemptId: opt });
export const CampaignProgressOutSchema = o({
  pluginId: s,
  pluginVersion: s,
  modeLabel: s,
  summary: s.max(160),
  metrics: capRec(z.union([z.number().finite(), s, b]), 24, "campaign progress metrics").optional(),
  items: arr(CampProgItemS).max(50).optional(),
});
export type GoalFrontierStageOut = z.output<typeof GoalFrontierStageSchema>;
export type GoalFrontierSummary = z.output<typeof GoalFrontierSummarySchema>;
export type JobStepResultOut = z.output<typeof JobStepResultSchema>;
export type GoalSummary = z.output<typeof GoalSummarySchema>;
export type GoalProgressStatus = z.output<typeof GoalProgressStatusSchema>;
export type GoalProgress = z.output<typeof GoalProgressSchema>;
export type GoalCheckSummary = z.output<typeof GoalCheckSummarySchema>;
export type ResearchProgress = z.output<typeof ResearchProgressSchema>;
export type CampaignProgressOut = z.output<typeof CampaignProgressOutSchema>;
const Run = o({
  runId: s,
  campaignId: s,
  campaignName: opt,
  mode: RunModeOut,
  status: RunSt,
  live: b,
  createdAt: s,
  archivedAt: opt,
  resources: ResAlloc.optional(),
  metricName: opt,
  metricDirection: MetricDir.optional(),
  gitOnChampion: opt,
  gitBranch: opt,
  attemptsCount: uInt,
  promotedCount: uInt,
  heldCount: uInt,
  invalidCount: uInt,
  openNeedsCount: uInt,
  championMetric: z.number().optional(),
  baselineMetric: z.number().optional(),
  championDeltaPct: z.number().optional(),
  sparkline: arr(z.number()).optional(),
  assignedMachineName: opt,
  assignedDeviceLabel: opt,
  models: RunModelConfigSchema.optional(),
  activeModel: AttemptModelProvenanceSchema.optional(),
  usage: UsageTotalsSchema.optional(),
  bootstrap: RunBootstrapStateS.optional(),
  campaignRevision: uInt,
  judgeEpoch: pInt,
  judgeContractDigest: opt,
  progressSummary: s.max(160).optional(),
  hasRepository: ob,
  goalSummary: GoalSummarySchema.optional(),
  startup: RunStartupStateSchema.optional(),
  runtimePrepare: RunRuntimePrepareStateSchema.optional(),
  runtimeImageDigest: opt,
});
export const RunSummarySchema = Run;
export const LaneWorkingPhaseSchema = e([
  "idle",
  "working",
  "previewing",
  "ready",
  "blocked",
  "awaiting_verdict",
]);
export const BlockerCategorySchema = e([
  "missing_asset",
  "env_broken",
  "impossible_spec",
  "toolchain_error",
  "external_dependency",
  "other",
]);
export const LaneLastPreviewSchema = o({
  treeHash: s,
  commitRef: s,
  outcome: JobOutcomeSchema,
  matchesWorktree: ob,
  buildPassed: ob,
  checkPassed: ob,
  passedGoalIds: arr(s).max(64).readonly().optional(),
  failedGoalIds: arr(s).max(64).readonly().optional(),
  targetGoalId: opt,
  targetIdeaId: opt,
  checksPassed: uInt,
  checksTotal: uInt,
  primary: fin,
  baselinePrimary: fin,
  relativeDeltaPct: fin,
  guardsOk: ob,
  metricUnit: opt,
  metricDirection: MetricDir.optional(),
  caseName: opt,
  machineId: opt,
  deviceLabel: opt,
  judgeLabel: opt,
  judgeUntouched: ob,
  errorHash: opt,
  error: opt,
  failedStepId: opt,
  at: nnInt,
});
export const LaneShelvedWipSchema = o({
  seq: nnInt,
  ref: s,
  reason: s,
  primary: fin,
  baselinePrimary: fin,
  relativeDeltaPct: fin,
  metricSummary: opt,
  deviceLabel: opt,
  at: nnInt,
});
export const NeedScopeSchema = o({
  attemptId: opt,
  laneId: opt,
  hypothesisId: opt,
  questionId: opt,
  goalId: opt,
});
export const NeedBlockerDetailSchema = o({
  category: BlockerCategorySchema,
  laneId: opt,
  goalId: opt,
  deviceLabel: opt,
  evidence: s,
  judgeJobsWasted: nnInt,
  alternateGoalIds: arr(s).max(64).readonly().optional(),
});
const RunLane = o({
  laneId: s,
  status: s,
  activeJobId: opt,
  workingPhase: LaneWorkingPhaseSchema.optional(),
  activeGoalId: opt,
  activeGoalCompeting: ob,
  activeIdeaId: opt,
  workerDeviceLabel: opt,
  judgeDeviceLabel: opt,
  wipCommitRef: opt,
  wipTreeHash: opt,
  wipSummary: opt,
  wipTurns: uInt,
  lastPreview: LaneLastPreviewSchema.optional(),
  noSubmitTurns: uInt,
  shelvedCount: uInt,
  recentShelved: arr(LaneShelvedWipSchema).max(3).readonly().optional(),
  blockedNeedId: opt,
  blockedGoalId: opt,
  blockedReason: opt,
});
const RunDirective = o({
  id: s,
  kind: s,
  instruction: s,
  laneId: opt,
  pathPattern: opt,
  condition: opt,
  sourceRole: opt,
  createdAt: uInt,
});
const Att = o({
  ...aBase,
  laneId: s,
  commitRef: s,
  summary: s,
  status: s,
  promoted: b,
  parentId: opt,
  baseCommitRef: opt,
  judgePlugin: opt,
  verdictOutcome: opt,
  metricDelta: z.number().optional(),
  baselinePrimary: z.number().optional(),
  candidatePrimary: z.number().optional(),
  verdictSummary: opt,
  createdAt: opt,
  model: AttemptModelProvenanceSchema.optional(),
  usage: UsageTotalsSchema.optional(),
  campaignRevision: uInt,
  judgeEpoch: pInt,
  judgeDigest: opt,
  runtimeImageDigest: opt,
  extraMetrics: capRec(z.number().finite(), 32, "extra metrics").optional(),
  goalChecks: arr(GoalCheckSummarySchema).max(50).optional(),
  jobOutcome: JobOutcomeSchema.optional(),
  abortedReason: opt,
  durationMs: uInt,
  stepResults: arr(JobStepResultSchema).max(64).optional(),
  jobError: opt,
  ideaId: opt,
  targetGoalIds: arr(s).max(64).optional(),
  isFrontier: ob,
  frontierStage: GoalFrontierStageSchema.optional(),
});
const Need = o({
  needId: s,
  runId: s,
  kind: s,
  summary: s,
  status: NeedSt,
  scope: NeedScopeSchema.optional(),
  questionProposal: ResearchQuestionSpecSchema.optional(),
  blocker: NeedBlockerDetailSchema.optional(),
});
const Dev = o({
  id,
  kind: id,
  name: id,
  cpuCores: pNum,
  memoryBytes: uInt,
  capabilities: oss,
  fractionalCapabilities: FractionalCapabilitiesSchema.optional(),
  parentDeviceId: opt,
});
export const DeviceInfoSchema = Dev;
const DevTelemetry = o({
  id: s,
  utilizationPct: z.number().optional(),
  memoryUsedBytes: uInt,
  memoryFreeBytes: uInt,
  temperatureC: z.number().optional(),
  allocatedMilliShare: uInt,
  activeSlots: uInt,
  isolationMode: GpuIsolationModeSchema.optional(),
  drained: ob,
});
export const DevTelemetrySchema = DevTelemetry;
const devs = arr(Dev);
const mBase = { machineId: s, name: s, status: MachSt, ...wall, wallPassed: b, devices: devs };
const Mach = o({
  ...mBase,
  degraded: ob,
  degradedReason: opt,
  infraCrashStreak: uInt,
  transport: s.max(64).optional(),
  runnerVersion: s.max(64).optional(),
  wallDetail: opt,
  wallProofDigest: opt,
  lastHeartbeatAt: opt,
  activeJobs: oss,
  telemetry: arr(DevTelemetry).optional(),
  deviceProbes: arr(MachineDeviceProbeSchema).optional(),
  runtimeCapabilities: MachineRuntimeCapabilitiesSchema.optional(),
  artifacts: arr(MachineArtifactInfoSchema).optional(),
});
const KbCol = o({
  collectionId: s,
  name: s,
  kind: KbKind,
  campaignId: opt,
  description: opt,
  autoGrantNewCampaigns: ob,
  itemCount: uInt,
  updatedAt: opt,
});
const KbHit = o({
  itemId: s,
  collectionId: s,
  title: s,
  snippet: s,
  score: z.number(),
  kind: s,
  path: opt,
  headingPath: opt,
  lanes: oss,
  virtual: ob,
  collectionKind: KbKind.optional(),
  runId: s.nullable().optional(),
  slot: opt,
  outcome: s.nullable().optional(),
  authority: z.number().optional(),
});
const KbVersion = o({
  version: z.number().int().positive(),
  title: s,
  body: s,
  path: opt,
  by: s,
  at: s,
  meta: rec.optional(),
});
const KbItemDetail = o({
  itemId: s,
  collectionId: s,
  runId: s.nullable().optional(),
  slot: s,
  kind: s,
  path: opt,
  ref: opt,
  mime: opt,
  filename: opt,
  rawSha256: opt,
  virtual: ob,
  version: z.number().int().positive(),
  title: s,
  content: s,
  outcome: s.nullable().optional(),
  authority: z.number(),
  meta: rec.optional(),
  updatedAt: s,
  versions: arr(KbVersion).optional(),
});
const KbTreeEntrySchema = o({
  path: s,
  name: s,
  type: e(["folder", "file"]),
  itemId: opt,
  kind: opt,
  title: opt,
  virtual: ob,
  childCount: uInt,
  updatedAt: opt,
  sizeBytes: uInt,
});
const KbGrant = o({
  granteeCollection: s,
  targetCollection: s,
  grantedBy: s,
  grantedAt: s,
});
const Scope = o({ campaignIds: oss, runIds: oss, collectionIds: oss });
const oScope = Scope.optional();
const gBase = { id: s, label: s, principalKind: Prin, capabilities: ss };
const Grant = o({ ...gBase, scope: oScope, grantedBy: s, expiresAt: opt, revoked: ob });
export const PluginUpdateSourceSchema = e(["remote", "bundled", "local", "none"]);
export type PluginUpdateSource = z.output<typeof PluginUpdateSourceSchema>;
export const RegistrySourceSchema = e(["remote", "cache", "bundled", "offline"]);
export type RegistrySource = z.output<typeof RegistrySourceSchema>;

const Plug = o({
  name: s,
  version: s,
  description: s,
  enabled: b,
  uiEntry: opt,
  cssEntry: opt,
  theme: ThemeMetaSchema.optional(),
  seededByDefault: ob,
  core: ob,
  bundled: ob,
  tier: PluginTierSchema.optional(),
  bundledVersion: opt,
  overlayVersion: opt,
  latestVersion: opt,
  updateAvailable: ob,
  updateSource: PluginUpdateSourceSchema.optional(),
  updateSummary: opt,
  changelogUrl: opt,
  registrySource: RegistrySourceSchema.optional(),
  minThermite: opt,
  compatible: ob,
  restartRecommended: ob,
});
const PluginCatalogItem = o({
  name: s,
  version: s,
  description: s,
  source: s,
  cssEntry: opt,
  theme: ThemeMetaSchema.optional(),
  installed: ob,
  seededByDefault: ob,
  bundled: ob,
  core: ob,
  tier: PluginTierSchema.optional(),
  installable: ob,
  category: opt,
  minThermite: opt,
  compatible: ob,
});
const vI = o({ yaml: id, repoUrl: opt });
const vO = o({
  valid: b,
  errors: ss,
  warnings: ss,
  modeRequirements: ModeRuntimeRequirementsSchema.optional(),
  runtimeWarnings: oss,
});
const dI = o({ yaml: id, machineIds: oss, repoUrl: opt, gitCredentialId: opt });
const d1 = { valid: b, mode: Mode, planSummary: s, matchedMachines: ss, warnings: ss };
const dO = o({
  ...d1,
  errors: oss,
  modelCheck: ModelCheck.optional(),
  gitCheck: GitCheckSchema.optional(),
  poolCheck: PoolCheckSchema.optional(),
  modeRequirements: ModeRuntimeRequirementsSchema.optional(),
  runtimeWarnings: oss,
  readiness: RuntimeReadinessSummarySchema.optional(),
});
const inspectRepoPathS = s
  .min(1)
  .max(512)
  .refine(
    (v) =>
      !hasCtrl(v) &&
      !v.startsWith("/") &&
      !v.endsWith("/") &&
      !v.includes("\\") &&
      !/^[A-Za-z]:/.test(v) &&
      !v
        .split("/")
        .some((seg) => !seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git"),
    "Invalid repo-relative file path (leading '/', '..', NUL/control chars, backslashes, and '.git' are forbidden).",
  );
export const RepoInspectSnippetSchema = o({
  path: s,
  content: opt,
  truncated: ob,
  binary: ob,
  sizeBytes: uInt,
  error: opt,
});
export const CampaignInspectRepoInputSchema = o({
  repoUrl: s.min(1).max(2048),
  gitCredentialId: opt,
  ref: s.max(256).optional(),
  paths: arr(inspectRepoPathS).max(10).optional(),
  maxFiles: z.number().int().min(1).max(200).default(100),
  maxBytesPerFile: z.number().int().min(256).max(16384).default(8192),
});
export const CampaignInspectRepoOutputSchema = o({
  ok: b,
  resolvedBranch: opt,
  commitSha: opt,
  totalFiles: nnInt,
  treeTruncated: b,
  files: ss,
  snippets: arr(RepoInspectSnippetSchema),
  warnings: ss,
});
const cI = o({
  name: id,
  yaml: id,
  repoUrl: opt,
  gitCredentialId: opt,
  readableCollectionIds: arr(id).optional(),
});
const cO = o({ campaignId: s, name: s, mode: Mode, createdAt: s, collectionId: opt });
const rlI = o({
  campaignId: opt,
  status: RunSt.optional(),
  mode: Mode.optional(),
  q: s.max(200).optional(),
  archived: ob,
  limit: lim,
});
const rO = Run.extend({
  config: rec,
  championAttemptId: opt,
  infraCrashStreak: uInt,
  lanes: arr(RunLane).optional(),
  directives: arr(RunDirective).optional(),
  gitSync: o({
    attemptId: s,
    ok: b,
    ref: opt,
    prUrl: opt,
    error: opt,
    syncedAt: uInt,
  }).optional(),
  objective: opt,
  scoreMinEffect: z.number().finite().optional(),
  guards: arr(GuardMetricS).max(20).optional(),
  secondaryMetrics: arr(MetricSpecS).max(20).optional(),
  goals: arr(GoalProgressSchema).max(50).optional(),
  goalFrontier: GoalFrontierSummarySchema.optional(),
  research: ResearchProgressSchema.optional(),
  campaignProgress: CampaignProgressOutSchema.optional(),
  runtime: CampaignRuntimeSchema.optional(),
  extensions: CampaignExtensionsSchema.optional(),
  modeRequirements: ModeRuntimeRequirementsSchema.optional(),
  activeCampaignRevision: uInt,
  teacherIntervalMs: uInt,
  teacherLastStartedAt: uInt,
  teacherRun: o({
    token: s,
    startedAt: nnInt,
    leaseUntil: nnInt,
    reason: s,
  }).optional(),
  queuedIdeasCount: uInt,
  gitMode: RunGitModeSchema.optional(),
  gitPreflight: GitPreflightResultSchema.optional(),
  poolUtilization: PoolUtilizationSchema.optional(),
  researchProgressClock: ResearchProgressClockSchema.optional(),
  handoffRef: opt,
  parentRunId: opt,
  workflowGroupId: opt,
  researchQuestions: arr(ResearchQuestionSpecSchema).max(64).optional(),
  consecutiveFailedAttempts: uInt,
});
export const RunDetailSchema = rO;
const stI = o({
  campaignId: id,
  live: ob,
  resources: ResAlloc.optional(),
  parallelism: RunParallelismConfigSchema.optional(),
  models: RunModelConfigSchema.optional(),
  configOverrides: rec.optional(),
  readableCollectionIds: arr(id).optional(),
  briefingItemIds: arr(z.number().int().positive()).max(50).optional(),
  briefingText: s.max(16_000).optional(),
  ownRunOnly: ob,
  parentRunId: opt,
  parentHandoffRef: opt,
  workflowGroupId: opt,
  requireRemotePush: ob,
});
const stO = o({ runId: s, campaignId: s, status: RunSt });
const cbI = o({
  runId: id,
  yaml: opt,
  runtime: CampaignRuntimeInputSchema.nullable().optional(),
  patch: z
    .looseObject({
      models: RunModelConfigPatchSchema.nullable().optional(),
      runtime: CampaignRuntimeInputSchema.nullable().optional(),
    })
    .optional(),
}).superRefine((v, ctx) => {
  if (v.runtime?.bootstrap === true) {
    ctx.addIssue({
      code: "custom",
      path: ["runtime", "bootstrap"],
      message: "Confirmed runtime cannot leave bootstrap: true unresolved.",
    });
  }
  if (v.patch?.runtime?.bootstrap === true) {
    ctx.addIssue({
      code: "custom",
      path: ["patch", "runtime", "bootstrap"],
      message: "Confirmed runtime cannot leave bootstrap: true unresolved.",
    });
  }
});
const cbO = o({ runId: s, status: RunSt, yaml: opt });
const rbI = o({
  runId: id,
  feedback: s.max(8_000).optional(),
  models: RunModelConfigPatchSchema.nullable().optional(),
});
const rbO = o({ runId: s, status: RunSt, attempt: z.number().int().positive() });
const rWhy = o({ runId: id, reason: opt });
const rSt = o({ runId: s, status: RunSt });
const rCl = o({ runId: s, status: lit("closed") });
const rArchI = o({ runId: id });
const rArchO = o({ runId: s, archived: b, archivedAt: s.nullable() });
const cfI = o({
  runId: id,
  patch: z.looseObject({
    models: RunModelConfigPatchSchema.nullable().optional(),
    resources: ResAlloc.nullable().optional(),
    pools: arr(ResourcePoolEntrySchema).min(1).max(64).readonly().nullable().optional(),
    parallelism: RunParallelismConfigSchema.nullable().optional(),
    goalWipRepairLimit: z.number().int().min(0).max(100).nullable().optional(),
  }),
  applyMode: ModelApplyModeSchema.optional(),
});
const cfO = o({ runId: s, config: rec });
export const CampaignEditTierSchema = e(["none", "runtime", "scope", "judge", "immutable"]);
export const CampaignRevisionSummarySchema = o({
  revision: nnInt,
  judgeEpoch: z.number().int().positive(),
  tier: e(["initial", "bootstrap", "runtime", "scope", "judge"]),
  changedFields: ss,
  reason: opt,
  actor: o({ principalId: s, principalKind: s, grantId: opt }),
  at: s,
  yamlSha256: s,
});
export const EpochBaselineSummarySchema = o({
  judgeEpoch: z.number().int().positive(),
  campaignRevision: nnInt,
  baseCommitRef: s,
  status: e(["pending", "measured", "failed"]),
  primary: z.number().optional(),
  noiseFloor: z.number().optional(),
  falsePositiveRate: z.number().optional(),
  judgeDigest: opt,
  metrics: rec.optional(),
  stage: GoalFrontierStageSchema.optional(),
  passedGoalIds: arr(s).max(64).optional(),
  detail: opt,
  measuredAt: opt,
});
export const CampaignMutabilityInfoSchema = o({
  canEdit: b,
  canEditScope: b,
  canEditJudge: b,
  blockedReason: opt,
  hasCurrentEpochAttempts: b,
  requiresJudgeConfirmation: b,
  runtimeFields: ss,
  scopeFields: ss,
  judgeFields: ss,
  immutableFields: ss,
});
export const CampaignManifestPatchSchema = o({
  name: s.trim().min(1).max(200).optional(),
  device: s.trim().min(1).max(64).optional(),
  runtime: CampaignRuntimeInputSchema.nullable().optional(),
  objective: s.max(16_000).nullable().optional(),
  editable_paths: arr(id).max(200).nullable().optional(),
  build: s.max(8_000).nullable().optional(),
  run: s.max(8_000).nullable().optional(),
  check: s.max(8_000).nullable().optional(),
  buildWatchPaths: arr(id).max(64).nullable().optional(),
  checkWatchPaths: arr(id).max(64).nullable().optional(),
  score: o({
    metric: s.trim().min(1).max(128).optional(),
    direction: MetricDir.optional(),
    minEffect: z.number().nonnegative().optional(),
    equivalenceBand: z.number().nonnegative().nullable().optional(),
    maxBlocks: z
      .union([z.literal(4), z.literal(6), z.literal(8)])
      .nullable()
      .optional(),
    target: z.number().finite().nullable().optional(),
    targetOp: GuardOpS.nullable().optional(),
  })
    .strict()
    .optional(),
  goals: arr(BootstrapGoalSpecS).max(64).nullable().optional(),
  goalValidation: e(["affected", "all"]).nullable().optional(),
  globalTriggerPaths: arr(id).max(64).nullable().optional(),
  judge: JudgeConfigSchema.nullable().optional(),
  teacherIntervalMs: z
    .number()
    .int()
    .nonnegative()
    .max(7 * 86_400_000)
    .nullable()
    .optional(),
  reviewPanel: b.nullable().optional(),
  guards: arr(GuardMetricS).max(64).nullable().optional(),
  secondaryMetrics: arr(MetricSpecS).max(64).nullable().optional(),
  tertiaryMetrics: arr(MetricSpecS).max(64).nullable().optional(),
  informationalMetrics: arr(MetricSpecS).max(64).nullable().optional(),
  cases: z
    .record(id, z.looseObject({ hidden: ob }))
    .nullable()
    .optional(),
  topic: s.max(2_000).nullable().optional(),
  thesis: s.max(4_000).nullable().optional(),
  questions: arr(z.union([id, ResearchQuestionSpecSchema]))
    .max(64)
    .nullable()
    .optional(),
  research: ResearchConfigSchema.nullable().optional(),
  seeds: arr(id).max(64).nullable().optional(),
  maxRounds: z.number().int().positive().nullable().optional(),
  limits: o({
    memoryMb: z.number().positive().nullable().optional(),
    timeoutMs: z.number().positive().nullable().optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    maxAttempts: z.number().int().positive().nullable().optional(),
    maxDurationMs: z.number().positive().nullable().optional(),
    maxSpendUsd: z.number().positive().nullable().optional(),
    maxFailedAttempts: z.number().int().positive().nullable().optional(),
  })
    .strict()
    .nullable()
    .optional(),
  git: o({
    onChampion: e(["push", "pr", "tag", "none"]).optional(),
    branch: s.trim().min(1).max(256).nullable().optional(),
    base: s.trim().min(1).max(256).nullable().optional(),
  })
    .strict()
    .optional(),
  requireRemotePush: b.nullable().optional(),
  live: ob,
  resources: ResAlloc.nullable().optional(),
  parallelism: RunParallelismConfigSchema.nullable().optional(),
  models: RunModelConfigPatchSchema.nullable().optional(),
  knowledge: o({
    readableCollections: arr(id).max(64).nullable().optional(),
    ownRunOnly: ob,
    briefingItemIds: arr(z.number().int().positive()).max(50).optional(),
    briefingText: s.max(16_000).nullable().optional(),
  })
    .strict()
    .optional(),
  extensions: CampaignExtensionsPatchSchema.nullable().optional(),
}).strict();
export type CampaignManifestPatch = z.output<typeof CampaignManifestPatchSchema>;
export const FieldDiffSchema = o({
  field: s,
  tier: e(["runtime", "scope", "judge", "immutable"]),
  reason: s,
});
const rgcI = o({ runId: id, includeHistory: ob });
const rgcO = o({
  runId: s,
  campaignId: s,
  campaignName: s,
  mode: Mode,
  status: RunSt,
  repoUrl: s.nullable(),
  revision: nnInt,
  judgeEpoch: z.number().int().positive(),
  judgeContractDigest: s,
  source: e(["run_snapshot", "campaign_template"]),
  yaml: s,
  yamlSha256: s,
  manifest: rec,
  mutability: CampaignMutabilityInfoSchema,
  epochBaseline: EpochBaselineSummarySchema.optional(),
  revisions: arr(CampaignRevisionSummarySchema).optional(),
  runtime: CampaignRuntimeSchema.optional(),
  runtimeImageDigest: opt,
  runtimePrepare: RunRuntimePrepareStateSchema.optional(),
  modeRequirements: ModeRuntimeRequirementsSchema.optional(),
});
const rucI = o({
  runId: id,
  yaml: s.min(1).max(65_536).optional(),
  patch: CampaignManifestPatchSchema.optional(),
  expectedRevision: uInt,
  applyMode: ModelApplyModeSchema.optional(),
  confirmComparabilityBreak: ob,
  calibrateAA: ob,
  resume: ob,
  resolveBlockingNeeds: ob,
  reason: s.trim().max(500).optional(),
  dryRun: ob,
}).superRefine((v, ctx) => {
  if ((v.yaml !== undefined) === (v.patch !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: [v.yaml !== undefined ? "patch" : "yaml"],
      message: 'Provide exactly one of "yaml" or "patch".',
    });
  }
});
const rucO = o({
  runId: s,
  dryRun: b,
  changed: b,
  revision: nnInt,
  previousRevision: nnInt,
  judgeEpoch: z.number().int().positive(),
  previousJudgeEpoch: z.number().int().positive(),
  epochBumped: b,
  requiresRebaseline: b,
  appliedTier: CampaignEditTierSchema,
  changedFields: ss,
  diff: arr(FieldDiffSchema),
  unifiedDiff: s,
  yaml: s,
  yamlSha256: s,
  judgeContractDigest: s,
  status: RunSt,
  resumed: b,
  resolvedNeedIds: ss,
  warnings: ss,
  artifactSyncPreview: arr(RunArtifactSyncPreviewSchema).optional(),
});
const AttemptStatusFilterSchema = e([
  "submitted",
  "judged",
  "held",
  "promoted",
  "declined",
  "invalidated",
  "aborted",
]);
const alI = o({
  runId: id,
  limit: lim,
  offset: uInt,
  order: e(["asc", "desc"]).optional(),
  status: AttemptStatusFilterSchema.optional(),
  epoch: pInt,
});
const alO = o({ attempts: arr(Att) });
const aW = o({ runId: id, attemptId: id, reason: id });
const rjO = o({ ...aBase, jobId: s });
const iv = o({ ...aBase, invalidated: lit(true) });
const pmI = o({ runId: id, attemptId: id, note: opt });
const pmO = o({ ...aBase, promoted: lit(true) });
const nlI = o({ runId: opt, status: NeedSt.optional() });
const nlO = o({ needs: arr(Need) });
const nrI = o({ needId: id, runId: opt, resolution: Res, note: opt });
const nrO = o({ needId: s, resolution: Res, resolvedAt: s });
const mlI = o({ status: MachSt.optional() });
const mlO = o({ machines: arr(Mach) });
const mId = o({ machineId: id });
const mWhy = o({ machineId: id, reason: opt });
const mtI = o({ label: id, ttlSeconds: ttl });
const mtO = o({
  tokenId: s,
  token: s,
  expiresAt: s,
  installBaseUrl: opt,
  setupScriptUrl: opt,
  joinScriptUrl: opt,
  appTarballUrl: opt,
});

export const DEFAULT_INSTALL_BASE_URL = "https://usethermite.com";

export type InstallUrls = Readonly<{
  installBaseUrl: string;
  setupScriptUrl: string;
  joinScriptUrl: string;
  appTarballUrl?: string;
}>;

const SAFE_SHELL_URL_RE = /^https?:\/\/[^\s'"`$;&|<>\\]+$/;

function cleanShellUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !SAFE_SHELL_URL_RE.test(trimmed)) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveInstallUrls(opts?: {
  installUrl?: string;
  appTarballUrl?: string;
}): InstallUrls {
  const rawBase = cleanShellUrl(opts?.installUrl);
  const installBaseUrl = rawBase
    ? rawBase.replace(/\/(?:setup|join)\.sh$/i, "")
    : DEFAULT_INSTALL_BASE_URL;
  const appTarballUrl = cleanShellUrl(opts?.appTarballUrl);
  return {
    installBaseUrl,
    setupScriptUrl: `${installBaseUrl}/setup.sh`,
    joinScriptUrl: `${installBaseUrl}/join.sh`,
    ...(appTarballUrl ? { appTarballUrl } : {}),
  };
}
const enI = o({
  token: id,
  publicKey: id,
  name: id,
  ...wall,
  devices: devs,
  runnerVersion: s.trim().min(1).max(64).optional(),
});
const enO = o({
  machineId: s,
  natsUrl: s,
  status: MachSt.default("online"),
  wsFallbackUrl: opt,
  busCaPem: opt,
});
const drO = o({ machineId: s, status: lit("draining") });
const udO = o({ machineId: s, status: e(["online", "offline"]) });
const rtO = o({ machineId: s, status: lit("retired") });
const kcI = o({ kind: KbKind.optional(), campaignId: opt });
const kcO = o({ collections: arr(KbCol) });
const knI = KbCol.omit({ collectionId: true, itemCount: true, updatedAt: true }).extend({
  name: id,
});
const kcuI = o({
  collectionId: id,
  name: s.trim().min(1).max(200).optional(),
  description: s.max(2_000).nullable().optional(),
  autoGrantNewCampaigns: ob,
});
const ktI = o({
  collectionId: id,
  runId: opt,
  prefix: opt,
  depth: z.number().int().min(1).max(16).optional(),
});
const ktO = o({
  collectionId: s,
  prefix: s,
  entries: arr(KbTreeEntrySchema),
});
const kbMeta = { collectionIds: oss, campaignId: opt, runId: opt };
const ksI = o({
  query: s.default(""),
  ...kbMeta,
  collectionKind: KbKind.optional(),
  includeGranted: ob,
  pathPrefix: opt,
  includeAttemptLog: ob,
  include_transcripts: b.default(false),
  limit: kbLim,
});
const ksO = o({ hits: arr(KbHit), suggestions: oss });
const itemMeta = {
  kind: ItemKind,
  campaignId: opt,
  runId: opt,
  path: s.max(512).optional(),
  ref: opt,
  mime: opt,
  expectedVersion: pInt,
  tags: oss,
};
const kiI = o({ collectionId: id, title: id, content: s, ...itemMeta });
const kiO = o({ itemId: s, versionId: s, collectionId: s, path: opt, version: pInt });
const kiuI = o({
  itemId: id,
  title: s.trim().min(1).max(400).optional(),
  content: s.optional(),
  path: s.max(512).nullable().optional(),
  kind: ItemKindBase.optional(),
  tags: oss,
  expectedVersion: pInt,
});
const kiuO = o({ item: KbItemDetail });
const kidI = o({ itemId: id });
const kidO = o({ itemId: s, collectionId: s, deleted: lit(true) });
export const MAX_KB_UPLOAD_BODY_BYTES = 14 * 1024 * 1024;
const kupI = o({
  collectionId: id,
  filename: s.trim().min(1).max(256),
  mime: s.trim().min(1).max(128).optional(),
  contentBase64: id,
  path: s.max(512).optional(),
  title: s.trim().min(1).max(400).optional(),
  kind: ItemKindBase.optional(),
  tags: oss,
  runId: opt,
});
const kupO = o({
  itemId: s,
  versionId: s,
  collectionId: s,
  path: s,
  filename: s,
  mime: s,
  rawSha256: s,
  sizeBytes: nnInt,
  extractedChars: nnInt,
  pages: uInt,
});
const kgI = o({
  itemId: id,
  maxChars: z.number().int().min(200).max(5_000_000).optional(),
  offset: z.number().int().min(0).optional(),
  includeVersions: ob,
});
const kgO = o({
  item: KbItemDetail,
  truncated: ob,
  totalChars: uInt,
  nextOffset: z.number().int().nonnegative().nullable().optional(),
});
const kglI = o({ granteeCollection: opt, targetCollection: opt });
const kglO = o({ grants: arr(KbGrant) });
const kgcI = o({ granteeCollection: id, targetCollection: id });
const kgcO = o({ grant: KbGrant });
const kgrI = o({ granteeCollection: id, targetCollection: id });
const kgrO = o({ granteeCollection: s, targetCollection: s, revoked: lit(true) });

export const IdeaPrioritySchema = e(["urgent", "high", "normal", "low"]);
export const IdeaStatusSchema = e([
  "queued",
  "claimed",
  "completed",
  "dismissed",
  "superseded",
  "stalled",
]);
export const IdeaProducerKindSchema = e([
  "owner",
  "worker",
  "teacher",
  "reviewer",
  "auditor",
  "mcp",
  "thermy",
  "system",
]);
export const IdeaResearchStanceSchema = e(["support", "refute", "explore", "verify"]);
export const IdeaPayloadSchema = z.discriminatedUnion("mode", [
  o({
    mode: lit("goal"),
    targetGoalIds: arr(id).max(64).optional(),
    baseAttemptId: id.optional(),
    forceBase: ob,
    filesHint: arr(id).max(64).optional(),
    strategyTag: opt,
  }),
  o({
    mode: lit("hill_climb"),
    hypothesis: s.max(2_000).optional(),
    expectedDirection: MetricDir.optional(),
    baseAttemptId: id.optional(),
    filesHint: arr(id).max(64).optional(),
  }),
  o({
    mode: lit("research"),
    questionId: opt,
    hypothesisId: opt,
    researchPath: s.max(2_000).optional(),
    seedUrls: arr(id).max(32).optional(),
    stance: IdeaResearchStanceSchema.optional(),
  }),
]);
export const IdeaProvenanceSchema = o({
  producerKind: IdeaProducerKindSchema,
  producerId: s,
  actor: o({ principalId: s, principalKind: s, grantId: opt }).optional(),
  sourceAttemptId: opt,
  parentIdeaId: opt,
  novel: ob,
});
export const IdeaItemSchema = o({
  ideaId: s,
  runId: s,
  title: s,
  body: opt,
  priority: IdeaPrioritySchema,
  score: z.number().min(0).max(1000).optional(),
  status: IdeaStatusSchema,
  laneId: opt,
  payload: IdeaPayloadSchema,
  provenance: IdeaProvenanceSchema,
  dedupeKey: s,
  endorsements: nnInt,
  endorsedBy: ss,
  enqueuedAt: nnInt,
  updatedAt: nnInt,
  claimedByLaneId: opt,
  claimToken: uInt,
  claimedAt: uInt,
  leaseUntil: uInt,
  releaseRetries: nnInt,
  lastReleaseReason: opt,
  completedAttemptId: opt,
  completedAt: uInt,
  completedOutcome: opt,
  dismissedReason: opt,
  supersededByIdeaId: opt,
  dismissedAt: uInt,
});
const sfI = o({
  runId: id,
  attemptId: id.nullable(),
  laneId: id.optional(),
  reason: s.trim().max(500).optional(),
});
const sfO = o({
  runId: s,
  pinnedBaseAttemptId: s.nullable(),
  frontierAttemptId: s.nullable(),
  frontierGeneration: nnInt,
  laneId: opt,
});
const ilI = o({
  runId: id,
  status: IdeaStatusSchema.optional(),
  priority: IdeaPrioritySchema.optional(),
  producerKind: IdeaProducerKindSchema.optional(),
  targetGoalId: id.optional(),
  laneId: id.optional(),
  limit: lim,
  order: e(["priority", "newest", "oldest"]).optional(),
});
const ilO = o({ runId: s, ideas: arr(IdeaItemSchema), total: nnInt });
const ieI = o({
  runId: id,
  ideaId: id.optional(),
  title: s.trim().min(1).max(200),
  body: s.max(8_000).optional(),
  priority: IdeaPrioritySchema.default("normal"),
  score: z.number().min(0).max(1000).optional(),
  laneId: id.optional(),
  payload: IdeaPayloadSchema.optional(),
  targetGoalIds: arr(id).max(64).optional(),
  baseAttemptId: id.optional(),
  forceBase: ob,
  filesHint: arr(id).max(64).optional(),
  strategyTag: opt,
  hypothesis: s.max(2_000).optional(),
  expectedDirection: MetricDir.optional(),
  questionId: opt,
  hypothesisId: opt,
  researchPath: s.max(2_000).optional(),
  seedUrls: arr(id).max(32).optional(),
  stance: IdeaResearchStanceSchema.optional(),
  producerKind: IdeaProducerKindSchema.optional(),
  novel: ob,
});
const ieO = o({ idea: IdeaItemSchema, deduplicated: b });
const iuI = o({
  runId: id,
  ideaId: id,
  title: s.trim().min(1).max(200).optional(),
  body: s.max(8_000).nullable().optional(),
  priority: IdeaPrioritySchema.optional(),
  score: z.number().min(0).max(1000).nullable().optional(),
  laneId: id.nullable().optional(),
  targetGoalIds: arr(id).max(64).optional(),
  filesHint: arr(id).max(64).optional(),
  payload: IdeaPayloadSchema.optional(),
});
const iuO = o({ idea: IdeaItemSchema });
const idI = o({
  runId: id,
  ideaId: id,
  reason: s.trim().min(1).max(500).default("dismissed"),
  supersededByIdeaId: id.optional(),
});
const idO = o({ idea: IdeaItemSchema });
const setI = o({ section: opt });
const upI = o({
  patch: z.looseObject({
    observability: ObservabilitySettingsPatchSchema.optional(),
    registries: SystemRegistriesSettingsPatchSchema.optional(),
  }),
});
const setO = o({ settings: rec });
const tlI = o({ includeRevoked: ob });
const tlO = o({ grants: arr(Grant) });
const tOpt = { profile: Prof.optional(), capabilities: arr(id).optional(), scope: oScope };
const tnI = o({ label: id, principalKind: Prin, ...tOpt, expiresAt: opt });
const tnO = o({ grant: Grant, token: s });
const trI = o({ grantId: id });
const trO = o({ grantId: s, revoked: lit(true) });
const plI = o({ refresh: ob });
const plO = o({
  plugins: arr(Plug),
  available: arr(PluginCatalogItem).optional(),
  offlineMode: ob,
  registrySource: RegistrySourceSchema.optional(),
  checkedAt: opt,
  stale: ob,
  warning: opt,
});
const paI = o({
  source: s.min(1).max(2048),
  ref: s.min(1).max(256).optional(),
  gitCredentialId: id.optional(),
  settings: z.record(s, s).optional(),
});
const paO = o({
  name: s,
  version: s,
  installed: lit(true),
  commitSha: opt,
  reloadedLive: ob,
  restartRecommended: ob,
  note: opt,
});
const pseI = o({ name: id, enabled: b });
const pseO = o({ name: s, enabled: b });
const pluginSlug = s.regex(PLUGIN_NAME_RE, "Expected lowercase plugin slug");
const plugUpI = o({
  name: pluginSlug,
  version: s.regex(SEMVER_RE, "Expected semantic version").optional(),
  source: e(["auto", "remote", "bundled", "local"]).optional(),
});
export const PluginUpdateOutputSchema = o({
  name: s,
  previousVersion: opt,
  version: s,
  updated: b,
  source: PluginUpdateSourceSchema.optional(),
  reloadedLive: b,
  restartRecommended: b,
  note: opt,
  uiEntry: opt,
  cssEntry: opt,
  sha256: opt,
});
export type PluginUpdateOutput = z.output<typeof PluginUpdateOutputSchema>;
const pdI = o({ pluginName: id });
const pdO = o({ name: s, uninstalled: lit(true) });
const tmI = o({ runId: id, laneId: opt, data: id });
const tmO = o({ runId: s, accepted: lit(true), delivery: e(["live", "queued"]).optional() });
const pvLO = o({ providers: arr(ProviderSummarySchema) });
const pvMI = o({ providerId: id, refresh: ob });
const pvM1 = {
  providerId: s,
  models: arr(ProviderModelOptionSchema),
  source: ModelCatalogSourceSchema,
};
const pvMO = o({
  ...pvM1,
  cachedAt: opt,
  stale: ob,
  warning: opt,
  authStatus: ProviderAuthStatusSchema.optional(),
});
const cwNull = z.number().int().positive().nullable().optional();
const pu1 = { providerId: id, name: s.trim().min(1).max(200).optional(), enabled: ob };
const pu2 = { defaultModel: mN, defaultEffort: efN, modelIds: arr(mIdStr).max(200).optional() };
const pvUI = o({
  ...pu1,
  ...pu2,
  contextWindow: cwNull,
  temperature: tempN,
  topP: topPN,
  setAsWorkspaceDefault: ob,
}).strict();
const pvUO = o({ provider: ProviderSummarySchema });
const CampItem = o({
  campaignId: s,
  name: s,
  mode: s,
  repoUrl: s.nullable(),
  yaml: s,
  createdAt: s,
});
const clO = o({ campaigns: arr(CampItem) });
const evI = o({
  runId: opt,
  type: opt,
  sinceSeq: uInt,
  limit: z.number().finite().optional(),
});
const EvItem = o({
  seq: z.number(),
  at: z.number(),
  type: s,
  runId: s.nullable(),
  machineId: s.nullable(),
  payload: rec,
});
const evO = o({ events: arr(EvItem) });
const logsQueryI = LogsFilterBase.extend({
  order: e(["desc", "asc"]).default("desc"),
  sort: LogSortSchema.optional(),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: s.max(256).optional(),
  includeHistogram: b.default(false),
  buckets: z.number().int().min(6).max(60).default(24),
  includeContentPreview: ob,
});
const logsQueryO = o({
  entries: arr(LogEntrySchema),
  nextCursor: s.nullable(),
  totalMatched: nnInt.optional(),
  truncatedStreams: arr(
    o({
      streamId: s,
      jobId: s.nullable(),
      keptBytes: nnInt,
      droppedBytes: nnInt,
      retainedUntilMs: z.number().int(),
    }),
  ).optional(),
  histogram: arr(HistogramBucketSchema).optional(),
  retentionDays: z.number().int().positive(),
  maxJobLogBytes: z.number().int().positive(),
  backend: e(["pg", "external"]),
});
const logsFacetsI = LogsFilterBase.extend({
  buckets: z.number().int().min(6).max(60).default(24),
  topN: z.number().int().min(1).max(50).default(12),
});
const logsFacetsO = o({
  totalMatched: nnInt,
  facets: o({
    source: arr(FacetBucketSchema),
    stream: arr(FacetBucketSchema),
    level: arr(FacetBucketSchema),
    runId: arr(FacetBucketSchema),
    attemptId: arr(FacetBucketSchema),
    modelId: arr(FacetBucketSchema),
    providerId: arr(FacetBucketSchema),
    stepId: arr(FacetBucketSchema),
    machineId: arr(FacetBucketSchema),
    outcome: arr(FacetBucketSchema),
  }),
  histogram: arr(HistogramBucketSchema),
});
const logsContextI = o({
  entryId: s.min(1).max(128),
  before: z.number().int().min(0).max(200).default(20),
  after: z.number().int().min(0).max(200).default(20),
});
const logsContextO = o({
  targetId: s,
  streamId: s.nullable(),
  truncated: b,
  droppedBytes: nnInt,
  retainedUntilMs: z.number().int().nullable(),
  lines: arr(LogEntrySchema.extend({ isTarget: b })),
});
const attLogsI = o({
  runId: id,
  attemptId: id,
  jobId: id.optional(),
  stepId: id.optional(),
  stream: e(["stdout", "stderr"]).optional(),
  includeAgentTrace: b.default(false),
  tailLines: z.number().int().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(500).default(200),
  cursor: s.max(256).optional(),
});
const attLogsO = o({
  runId: s,
  attemptId: s,
  streams: arr(
    o({
      streamId: s,
      jobId: s.nullable(),
      source: LogSourceSchema,
      machineId: s.nullable(),
      outcome: s.nullable(),
      lineCount: nnInt,
      totalBytes: nnInt,
      keptBytes: nnInt,
      droppedBytes: nnInt,
      truncated: b,
      retainedUntilMs: z.number().int(),
    }),
  ),
  entries: arr(LogEntrySchema),
  nextCursor: s.nullable(),
  retentionDays: z.number().int().positive(),
  maxJobLogBytes: z.number().int().positive(),
});
export const AttemptArtifactSummarySchema = o({
  name: s,
  sha256: s,
  bytes: nnInt,
  mime: s,
  createdAt: s,
});
export type AttemptArtifactSummary = z.output<typeof AttemptArtifactSummarySchema>;
const attArtsI = o({ runId: id, attemptId: id });
const attArtsO = o({ artifacts: arr(AttemptArtifactSummarySchema) });
const attArtGetI = o({
  runId: id,
  attemptId: id,
  name: s.refine(isValidAttemptArtifactName, "Invalid attempt artifact filename."),
});
const attArtGetO = o({
  runId: s,
  attemptId: s,
  name: s,
  sha256: s,
  bytes: nnInt,
  mime: s,
  encoding: lit("base64"),
  contentBase64: s,
  createdAt: s,
});
const llmReqListI = o({
  runId: s.min(1).max(128).optional(),
  campaignId: s.min(1).max(128).optional(),
  attemptId: s.min(1).max(128).optional(),
  laneId: s.min(1).max(128).optional(),
  role: s.min(1).max(32).optional(),
  providerId: s.min(1).max(128).optional(),
  modelId: s.min(1).max(128).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  errorsOnly: b.default(false),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: s.max(256).optional(),
});
const llmReqListO = o({
  requests: arr(LlmRequestSummarySchema),
  nextCursor: s.nullable(),
  captureLlmPayloads: LlmPayloadCaptureModeSchema,
  maxLlmPayloadBytes: z.number().int().positive(),
});
const llmReqGetI = o({ requestId: s.min(1).max(128) });
const llmReqGetO = LlmRequestSummarySchema.extend({
  requestBody: rec.nullable(),
  responseBody: rec.nullable(),
  retainedUntilMs: z.number().int(),
});
const expViewsListI = o({
  runId: s.min(1).max(128).optional(),
  campaignId: s.min(1).max(128).optional(),
});
const expViewsListO = o({
  views: arr(ExplorerViewSchema),
});
const expViewsSaveI = ExplorerViewSaveInputSchema;
const expViewsSaveO = o({
  view: ExplorerViewSchema,
});
const expViewsDeleteI = o({
  viewId: s.regex(EXPLORER_VIEW_ID_RE),
});
const expViewsDeleteO = o({
  viewId: s,
  deleted: lit(true),
});
const adI = o({
  runId: id,
  attemptId: id,
  compareTo: e(["parent", "epoch_base"]).optional(),
});
const adO = o({
  attemptId: s,
  runId: s,
  commitRef: s,
  parentRef: s.nullable(),
  parentCommitRef: s.nullable().optional(),
  files: ss,
  diffText: s,
});
const DirAct = e(["add", "remove"]);
const DirKind = e(["avoid", "focus", "constraint"]);
const dmI = o({
  runId: id,
  action: DirAct,
  kind: DirKind.optional(),
  instruction: s.trim().min(1).max(2000).optional(),
  laneId: s.trim().min(1).max(128).optional(),
  pathPattern: s.trim().min(1).max(256).optional(),
  condition: s.trim().min(1).max(512).optional(),
  directiveId: s.trim().min(1).max(128).optional(),
}).superRefine((v, ctx) => {
  if (v.action === "add") {
    if (!v.kind)
      ctx.addIssue({ code: "custom", path: ["kind"], message: 'Required when action is "add".' });
    if (!v.instruction)
      ctx.addIssue({
        code: "custom",
        path: ["instruction"],
        message: 'Required when action is "add".',
      });
  } else if (!v.directiveId) {
    ctx.addIssue({
      code: "custom",
      path: ["directiveId"],
      message: 'Required when action is "remove".',
    });
  }
});
const dmO = o({ runId: s, directives: arr(RunDirective) });
const rttI = o({
  runId: id,
  topic: s.trim().min(1).max(2_000).optional(),
  laneId: s.trim().min(1).max(128).optional(),
});
const rttO = o({
  triggered: b,
  runId: s,
  reason: opt,
  token: opt,
});
const blO = o({ runId: s, entries: arr(rec) });
const rvO = o({ queued: lit(true), machineId: s });
const prcI = o({
  machineId: id,
  maxCacheGb: z.number().nonnegative().max(10_000).optional(),
  all: ob,
  scope: RuntimeCachePruneScopeSchema.optional(),
});
const prcO = o({ queued: lit(true), machineId: s, jobId: opt });
const masI = o({
  machineId: id,
  artifactStorage: ArtifactStorageTargetSchema,
});
const masO = o({
  machineId: s,
  artifactStorage: ArtifactStorageTargetSchema,
  previousStorage: ArtifactStorageTargetSchema.optional(),
  updatedAt: s,
});
const ProvCatEntry = z.looseObject({
  id: s,
  name: s,
  about: s,
  group: s,
  connect: s,
  authKind: s,
  apiShape: s,
  models: s,
  order: z.number().int().optional(),
  signIn: ob,
  keyless: ob,
  baseUrl: opt,
  keyPage: opt,
  hint: opt,
  defaultModels: oss,
});
const pvCatO = o({ providers: arr(ProvCatEntry) });
const LocalHostWallModeS = e(["host", "container"]);
const LocalHostInfoS = o({
  hostname: s,
  platform: s,
  arch: s,
  wallMode: LocalHostWallModeS,
  detectedAt: opt,
  devices: devs,
});
const LocalHostMachS = o({
  ...mBase,
  transport: s.max(64).optional(),
  runnerVersion: s.max(64).optional(),
});
const lhGetO = o({
  available: b,
  canConfigure: b,
  host: LocalHostInfoS.optional(),
  machine: LocalHostMachS.nullable(),
  allowedDevices: ss.nullable(),
});
const LH_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LH_DEV_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const lhCfgI = o({
  name: s.regex(LH_NAME_RE).optional(),
  devices: arr(s.regex(LH_DEV_RE)).nullable().optional(),
  wall: LocalHostWallModeS.optional(),
});
const lhCfgO = o({ queued: lit(true), requestId: s, devices: ss.nullable() });
const smO = o({ name: s, yaml: s });
export const TemplateSourceSchema = e(["remote", "cache", "bundled"]);
export type TemplateSource = z.output<typeof TemplateSourceSchema>;
const tplId = s.regex(TEMPLATE_ID_RE, "Expected lowercase template slug");
const tplSha256 = s.regex(SHA256_HEX_RE, "Expected 64-character lowercase hex SHA-256 digest");
export const TemplateSummarySchema = o({
  id: tplId,
  name: id,
  mode: Mode,
  categories: arr(id),
  tags: arr(id),
  summary: id,
  yamlUrl: id,
  sha256: tplSha256,
  device: opt,
});
export type TemplateSummary = z.output<typeof TemplateSummarySchema>;
export const TemplateDetailSchema = TemplateSummarySchema.extend({
  yaml: id,
  source: TemplateSourceSchema,
  offlineMode: b,
  stale: ob,
  cachedAt: opt,
  warning: opt,
});
export type TemplateDetail = z.output<typeof TemplateDetailSchema>;
const tplListI = o({
  category: s.trim().max(64).optional(),
  mode: Mode.optional(),
  q: s.trim().max(200).optional(),
  refresh: ob,
});
const tplListO = o({
  templates: arr(TemplateSummarySchema),
  categories: ss,
  source: TemplateSourceSchema,
  offlineMode: b,
  stale: ob,
  cachedAt: opt,
  warning: opt,
});
const tplGetI = o({
  templateId: tplId,
  refresh: ob,
});
const tplGetO = TemplateDetailSchema;

export const SystemControlUpdateSchema = o({
  current: s,
  latest: s.nullable(),
  updateAvailable: b,
  channel: ControlUpdateChannelSchema.optional(),
  registrySource: RegistrySourceSchema.optional(),
  publishedAt: opt,
  notesUrl: opt,
  minRunnerVersion: opt,
  upgradeCommand: opt,
  dockerUpgradeCommand: opt,
});
export type SystemControlUpdate = z.output<typeof SystemControlUpdateSchema>;
export const SystemRunnerUpdateSchema = o({
  machineId: s,
  name: s,
  runnerVersion: s.nullable(),
  status: RunnerVersionStatusSchema,
  machineStatus: MachSt.optional(),
});
export type SystemRunnerUpdate = z.output<typeof SystemRunnerUpdateSchema>;
export const SystemPluginUpdateEntrySchema = o({
  name: opt,
  version: opt,
  bundledVersion: opt,
  overlayVersion: opt,
  latestVersion: opt,
  updateAvailable: b,
  updateSource: PluginUpdateSourceSchema.optional(),
  updateSummary: opt,
  changelogUrl: opt,
  registrySource: RegistrySourceSchema.optional(),
  minThermite: opt,
  compatible: ob,
  core: ob,
  bundled: ob,
  restartRecommended: ob,
});
export type SystemPluginUpdateEntry = z.output<typeof SystemPluginUpdateEntrySchema>;
const sysUpI = o({
  refresh: ob,
});
export const SystemUpdatesOutputSchema = o({
  offlineMode: b,
  control: SystemControlUpdateSchema,
  runners: arr(SystemRunnerUpdateSchema),
  plugins: z.record(s, SystemPluginUpdateEntrySchema),
  upgradeCommand: s,
  controlUpgradeCommand: opt,
  offlineUpgradeHint: opt,
  checkedAt: opt,
  stale: ob,
  warning: opt,
});
export type SystemUpdatesOutput = z.output<typeof SystemUpdatesOutputSchema>;

type Cap = Exclude<CoreCapability, "*">;
type Spec = `${HttpMethod} /${string}|${Cap}|${string}`;
type HttpExtra = Partial<Pick<ActionDef["http"], "status" | "cacheControl" | "maxBodyBytes">>;
type Extra = Pick<
  ActionDef,
  "idempotent" | "mcp" | "cli" | "deferScopeToHandler" | "extractScope"
> & {
  readonly http?: HttpExtra;
};

function autoScope(input: unknown): ActionScope {
  if (!input || typeof input !== "object") return {};
  const {
    campaignId: c,
    runId: r,
    machineId: m,
    collectionId: col,
  } = input as {
    campaignId?: unknown;
    runId?: unknown;
    machineId?: unknown;
    collectionId?: unknown;
  };
  return {
    ...(typeof c === "string" && c ? { campaignId: c } : {}),
    ...(typeof r === "string" && r ? { runId: r } : {}),
    ...(typeof m === "string" && m ? { machineId: m } : {}),
    ...(typeof col === "string" && col ? { collectionId: col } : {}),
  };
}

const mk =
  (extra?: Extra) =>
  <const N extends string, I extends z.ZodType, O extends z.ZodType>(
    name: N,
    spec: Spec,
    input: I,
    output: O,
  ): ActionDef<N, I, O> => {
    const [route, capability, summary] = spec.split("|") as [string, Cap, string];
    const sp = route.indexOf(" ");
    const { http: httpExtra, ...restExtra } = extra ?? {};
    const http = {
      method: route.slice(0, sp) as HttpMethod,
      path: `/v1${route.slice(sp + 1)}`,
      ...httpExtra,
    };
    const base = { name, summary, capability, http, input, output, extractScope: autoScope };
    return defineAction({ ...base, ...restExtra });
  };

const act = mk();
const ro = mk({ idempotent: true, mcp: { readOnly: true } });
const roScoped = mk({ idempotent: true, mcp: { readOnly: true }, deferScopeToHandler: true });
const roNoStore = mk({
  idempotent: true,
  mcp: { readOnly: true },
  http: { cacheControl: "no-store" },
});
const roNoStoreScoped = mk({
  idempotent: true,
  mcp: { readOnly: true },
  deferScopeToHandler: true,
  http: { cacheControl: "no-store" },
});
const idem = mk({ idempotent: true });
const idemNoStore = mk({ idempotent: true, http: { cacheControl: "no-store" } });
const idem202 = mk({ idempotent: true, http: { status: 202, cacheControl: "no-store" } });
const acc202 = mk({ http: { status: 202, cacheControl: "no-store" } });
const ds = mk({ idempotent: true, mcp: { destructive: true } });
const kbRo = mk({ idempotent: true, mcp: { readOnly: true }, deferScopeToHandler: true });
const kbAct = mk({ deferScopeToHandler: true });
const kbIdem = mk({ idempotent: true, deferScopeToHandler: true });
const kbDs = mk({ idempotent: true, mcp: { destructive: true }, deferScopeToHandler: true });
const kbUpload = mk({
  deferScopeToHandler: true,
  http: { maxBodyBytes: MAX_KB_UPLOAD_BODY_BYTES },
});
const tok = mk({ cli: { path: "thermite machine token" } });
const CP = "/campaigns/:campaignId" as const;
const AP = "/runs/:runId/attempts/:attemptId" as const;
const MP = "/machines/:machineId" as const;
const KP = "/kb/collections/:collectionId" as const;
const PP = "/plugins/:pluginName" as const;
const PR = "/providers/:providerId" as const;

export const CORE_ACTIONS = [
  roScoped("campaigns.list", "GET /campaigns|runs:read|List stored campaigns.", o({}), clO),
  ro("campaigns.validate", "POST /campaigns/validate|runs:read|Validate campaign yaml.", vI, vO),
  ro("campaigns.dry_run", "POST /campaigns/dry-run|runs:read|Dry-run campaign plan.", dI, dO),
  ro(
    "campaigns.inspect_repo",
    "POST /campaigns/inspect-repo|runs:read|Inspect repository file tree and text snippets read-only.",
    CampaignInspectRepoInputSchema,
    CampaignInspectRepoOutputSchema,
  ),
  act("campaigns.create", "POST /campaigns|runs:write|Create a campaign.", cI, cO),
  mk({ idempotent: true, mcp: { readOnly: true }, deferScopeToHandler: true })(
    "events.list",
    "GET /events|runs:read|Query persisted control domain events.",
    evI,
    evO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite logs query" },
  })(
    "logs.query",
    "GET /logs|runs:read|Query unified logs, agent traces, LLM requests, events, and system records.",
    logsQueryI,
    logsQueryO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite logs facets" },
  })(
    "logs.facets",
    "GET /logs/facets|runs:read|Aggregate facet counts and histogram buckets for unified log queries.",
    logsFacetsI,
    logsFacetsO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite logs context" },
  })(
    "logs.context",
    "GET /logs/:entryId/context|runs:read|Fetch surrounding lines before and after a log entry.",
    logsContextI,
    logsContextO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite llm-requests list" },
  })(
    "llm_requests.list",
    "GET /llm-requests|runs:read|List captured LLM request/response exchanges (metadata only).",
    llmReqListI,
    llmReqListO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite llm-requests get" },
  })(
    "llm_requests.get",
    "GET /llm-requests/:requestId|runs:read|Fetch a captured LLM request/response exchange with scrubbed payloads.",
    llmReqGetI,
    llmReqGetO,
  ),
  roScoped("runs.list", "GET /runs|runs:read|List campaign runs.", rlI, o({ runs: arr(Run) })),
  roScoped(
    "runs.get",
    "GET /runs/:runId|runs:read|Get run details and config.",
    o({ runId: id }),
    rO,
  ),
  act("runs.start", `POST ${CP}/runs|runs:write|Start a campaign run.`, stI, stO),
  idem("runs.pause", "POST /runs/:runId/pause|runs:write|Pause an active run.", rWhy, rSt),
  idem("runs.resume", "POST /runs/:runId/resume|runs:write|Resume a paused run.", rWhy, rSt),
  ds("runs.close", "POST /runs/:runId/close|runs:close|Permanently close a run.", rWhy, rCl),
  idem(
    "runs.archive",
    "POST /runs/:runId/archive|runs:write|Archive a run to hide it from the left navigation rail.",
    rArchI,
    rArchO,
  ),
  idem(
    "runs.unarchive",
    "POST /runs/:runId/unarchive|runs:write|Restore an archived run to the left navigation rail.",
    rArchI,
    rArchO,
  ),
  idem("runs.update_config", "PATCH /runs/:runId/config|runs:write|Patch run config.", cfI, cfO),
  roNoStoreScoped(
    "runs.get_campaign",
    "GET /runs/:runId/campaign|runs:read|Inspect run campaign manifest, mutability, and history.",
    rgcI,
    rgcO,
  ),
  idem(
    "runs.update_campaign",
    "PATCH /runs/:runId/campaign|runs:write|Edit a run campaign manifest in place with tiered mutability.",
    rucI,
    rucO,
  ),
  act(
    "runs.directives_mutate",
    "POST /runs/:runId/directives|runs:write|Add or dismiss scoped steering directives on a run.",
    dmI,
    dmO,
  ),
  idem(
    "runs.set_frontier",
    "POST /runs/:runId/frontier|runs:write|Pin, advance, or revert the Goal working base without terminating the run.",
    sfI,
    sfO,
  ),
  idem(
    "runs.trigger_teacher",
    "POST /runs/:runId/trigger-teacher|runs:write|Trigger an on-demand Teacher research and review round on a run.",
    rttI,
    rttO,
  ),
  ro(
    "ideas.list",
    "GET /runs/:runId/ideas|runs:read|List priority queue ideas for a run.",
    ilI,
    ilO,
  ),
  idem(
    "ideas.enqueue",
    "POST /runs/:runId/ideas|runs:write|Enqueue a prioritized work idea on a run.",
    ieI,
    ieO,
  ),
  idem(
    "ideas.update",
    "PATCH /runs/:runId/ideas/:ideaId|runs:write|Update priority, lane, or details of a queued idea.",
    iuI,
    iuO,
  ),
  idem(
    "ideas.dismiss",
    "POST /runs/:runId/ideas/:ideaId/dismiss|runs:write|Dismiss or supersede an idea on a run.",
    idI,
    idO,
  ),
  idem(
    "runs.confirm_bootstrap",
    "POST /runs/:runId/bootstrap/confirm|runs:write|Confirm Teacher bootstrap config and start run.",
    cbI,
    cbO,
  ),
  act(
    "runs.retry_bootstrap",
    "POST /runs/:runId/bootstrap/retry|runs:write|Ask Teacher to revise the bootstrap config.",
    rbI,
    rbO,
  ),
  roNoStore(
    "runs.bootstrap_log",
    "GET /runs/:runId/bootstrap/log|runs:read|Fetch buffered Teacher bootstrap live log entries.",
    o({ runId: id }),
    blO,
  ),
  roScoped("attempts.list", "GET /runs/:runId/attempts|runs:read|List run attempts.", alI, alO),
  roScoped(
    "attempts.diff",
    `GET ${AP}/diff|runs:read|Inspect unified git diff for an attempt.`,
    adI,
    adO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite attempts logs" },
  })(
    "attempts.logs",
    `GET ${AP}/logs|runs:read|Inspect durable stdout, stderr, and optional agent trace logs for an attempt.`,
    attLogsI,
    attLogsO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
  })(
    "attempts.artifacts",
    `GET ${AP}/artifacts|runs:read|List bounded judge-captured artifacts for an attempt.`,
    attArtsI,
    attArtsO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
  })(
    "attempts.artifact_get",
    `GET ${AP}/artifacts/:name|runs:read|Fetch a judge-captured artifact for an attempt (raw bytes over REST; base64 JSON envelope via MCP or x-thermite-artifact-format: json).`,
    attArtGetI,
    attArtGetO,
  ),
  act("attempts.rejudge", `POST ${AP}/rejudge|attempts:rejudge|Rejudge an attempt.`, aW, rjO),
  ds(
    "attempts.invalidate",
    `POST ${AP}/invalidate|attempts:invalidate|Invalidate verdict.`,
    aW,
    iv,
  ),
  act("promotions.approve", `POST ${AP}/promote|promotions:approve|Approve promotion.`, pmI, pmO),
  mk({ idempotent: true, mcp: { readOnly: true }, deferScopeToHandler: true })(
    "needs.list",
    "GET /needs|runs:read|List open or resolved needs.",
    nlI,
    nlO,
  ),
  mk({ idempotent: true, deferScopeToHandler: true, extractScope: () => ({}) })(
    "needs.resolve",
    "POST /needs/:needId/resolve|needs:resolve|Resolve open need.",
    nrI,
    nrO,
  ),
  ro("machines.list", "GET /machines|compute:read|List enrolled machines.", mlI, mlO),
  roNoStore(
    "machines.local_host_get",
    "GET /machines/local-host|compute:read|Inspect local host hardware, runner status, and device constraints.",
    o({}),
    lhGetO,
  ),
  acc202(
    "machines.local_host_configure",
    "POST /machines/local-host/configure|compute:manage|Queue local host runner enrollment or update allowed devices.",
    lhCfgI,
    lhCfgO,
  ),
  ro("machines.get", `GET ${MP}|compute:read|Get machine details.`, mId, Mach),
  tok("machines.token_create", "POST /machines/tokens|compute:manage|Mint join token.", mtI, mtO),
  act("machines.enroll", "POST /machines/enroll|compute:manage|Enroll machine runner.", enI, enO),
  idem202(
    "machines.reverify",
    `POST ${MP}/reverify|compute:manage|Queue immediate wall self-test reverification on a runner.`,
    mId,
    rvO,
  ),
  mk({
    idempotent: true,
    http: { status: 202, cacheControl: "no-store" },
    cli: { path: "thermite machines prune-cache" },
  })(
    "machines.prune_runtime_cache",
    `POST ${MP}/runtime-cache/prune|compute:manage|Queue runtime OCI image or artifact cache prune on a compute runner.`,
    prcI,
    prcO,
  ),
  mk({
    idempotent: true,
    http: { cacheControl: "no-store" },
    cli: { path: "thermite machines set-artifact-storage" },
  })(
    "machines.set_artifact_storage",
    `PATCH ${MP}/artifact-storage|compute:manage|Configure per-machine artifact storage target (container_volume or runner_host).`,
    masI,
    masO,
  ),
  idem("machines.drain", `POST ${MP}/drain|compute:manage|Drain compute machine.`, mWhy, drO),
  idem(
    "machines.undrain",
    `POST ${MP}/undrain|compute:manage|Restore a draining compute machine to online or offline without clearing degraded state.`,
    mWhy,
    udO,
  ),
  ds("machines.retire", `DELETE ${MP}|compute:manage|Retire compute machine.`, mWhy, rtO),
  kbRo("kb.collections_list", "GET /kb/collections|kb:read|List KB collections.", kcI, kcO),
  kbAct("kb.collection_create", "POST /kb/collections|kb:write|Create KB collection.", knI, KbCol),
  kbIdem(
    "kb.collection_update",
    `PATCH ${KP}|kb:write|Update KB collection metadata or auto-grant policy.`,
    kcuI,
    KbCol,
  ),
  kbRo(
    "kb.tree",
    "GET /kb/tree|kb:read|Browse hierarchical folders, documents, and virtual attempt-log entries in a KB collection.",
    ktI,
    ktO,
  ),
  kbRo("kb.search", "POST /kb/search|kb:read|Search knowledge collections.", ksI, ksO),
  kbIdem("kb.item_write", `POST ${KP}/items|kb:write|Write knowledge item.`, kiI, kiO),
  kbRo("kb.item_get", "GET /kb/items/:itemId|kb:read|Get knowledge item details.", kgI, kgO),
  kbIdem(
    "kb.item_update",
    "PATCH /kb/items/:itemId|kb:write|Update or move a knowledge item and append a new version.",
    kiuI,
    kiuO,
  ),
  kbDs(
    "kb.item_delete",
    "DELETE /kb/items/:itemId|kb:write|Delete a knowledge item and reclaim orphaned blobs.",
    kidI,
    kidO,
  ),
  kbUpload(
    "kb.item_upload",
    `POST ${KP}/upload|kb:write|Upload a bounded binary or text document into a KB collection.`,
    kupI,
    kupO,
  ),
  kbRo("kb.grants_list", "GET /kb/grants|kb:read|List knowledge collection grants.", kglI, kglO),
  kbIdem("kb.grant_create", "POST /kb/grants|kb:write|Grant collection read access.", kgcI, kgcO),
  kbDs("kb.grant_revoke", "DELETE /kb/grants|kb:write|Revoke collection read access.", kgrI, kgrO),
  ro("settings.get", "GET /settings|settings:read|Read control settings.", setI, setO),
  idem("settings.update", "PATCH /settings|settings:write|Update control settings.", upI, setO),
  ro("providers.list", "GET /providers|settings:read|List connected model providers.", o({}), pvLO),
  ro(
    "providers.catalog",
    "GET /providers/catalog|settings:read|List bundled model provider catalog definitions.",
    o({}),
    pvCatO,
  ),
  ro(
    "providers.models",
    `GET ${PR}/models|settings:read|List available models for a provider.`,
    pvMI,
    pvMO,
  ),
  idem(
    "providers.update",
    `PATCH ${PR}|settings:write|Update non-secret provider defaults.`,
    pvUI,
    pvUO,
  ),
  ro("tokens.list", "GET /tokens|tokens:manage|List policy grants.", tlI, tlO),
  act("tokens.create", "POST /tokens|tokens:manage|Mint policy grant token.", tnI, tnO),
  ds("tokens.revoke", "DELETE /tokens/:grantId|tokens:manage|Revoke policy grant.", trI, trO),
  roNoStore("plugins.list", "GET /plugins|settings:read|List installed plugins.", plI, plO),
  act(
    "plugins.install",
    "POST /plugins/install|plugins:manage|Install plugin package from slug or Git URL.",
    paI,
    paO,
  ),
  idem(
    "plugins.set_enabled",
    "PATCH /plugins/:name|settings:write|Enable or disable an installed plugin.",
    pseI,
    pseO,
  ),
  idemNoStore(
    "plugins.update",
    "POST /plugins/:name/update|plugins:manage|Upgrade an installed plugin package safely in place.",
    plugUpI,
    PluginUpdateOutputSchema,
  ),
  ds("plugins.uninstall", `DELETE ${PP}|plugins:manage|Uninstall plugin package.`, pdI, pdO),
  act("terminal.input", "POST /runs/:runId/terminal|terminal:input|Send terminal input.", tmI, tmO),
  ro(
    "samples.matmul_cpu",
    "GET /samples/matmul-cpu|runs:read|Fetch bundled matmul-cpu starter campaign YAML.",
    o({}),
    smO,
  ),
  roNoStoreScoped(
    "templates.list",
    "GET /templates|runs:read|List curated campaign starter templates.",
    tplListI,
    tplListO,
  ),
  roNoStoreScoped(
    "templates.get",
    "GET /templates/:templateId|runs:read|Fetch a verified campaign starter template YAML by slug.",
    tplGetI,
    tplGetO,
  ),
  roNoStoreScoped(
    "system.updates",
    "GET /system/updates|settings:read|Check Control release, runner version drift, and plugin updates.",
    sysUpI,
    SystemUpdatesOutputSchema,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite explorer views" },
  })(
    "explorer.views_list",
    "GET /explorer/views|runs:read|List persisted Explorer saved views.",
    expViewsListI,
    expViewsListO,
  ),
  mk({
    idempotent: true,
    deferScopeToHandler: true,
    cli: { path: "thermite explorer view-save" },
  })(
    "explorer.views_save",
    "POST /explorer/views|runs:write|Create or update a persisted Explorer saved view.",
    expViewsSaveI,
    expViewsSaveO,
  ),
  mk({
    idempotent: true,
    mcp: { destructive: true },
    deferScopeToHandler: true,
    cli: { path: "thermite explorer view-delete" },
  })(
    "explorer.views_delete",
    "DELETE /explorer/views/:viewId|runs:write|Delete a persisted Explorer saved view.",
    expViewsDeleteI,
    expViewsDeleteO,
  ),
  mk({
    idempotent: true,
    mcp: { readOnly: true },
    deferScopeToHandler: true,
    cli: { path: "thermite analytics query" },
  })(
    "analytics.query",
    "POST /analytics/query|runs:read|Run an allowlisted parameterized analytics aggregation query.",
    AnalyticsQueryInputSchema,
    AnalyticsQueryOutputSchema,
  ),
] as const;

export type CoreActionDef = (typeof CORE_ACTIONS)[number];
export type CoreActionName = CoreActionDef["name"];
export type ActionByName<K extends CoreActionName> = Extract<CoreActionDef, { readonly name: K }>;
export type InputOf<K extends CoreActionName> = z.input<ActionByName<K>["input"]>;
export type OutputOf<K extends CoreActionName> = z.output<ActionByName<K>["output"]>;
export type AnyActionDef = ActionDef<string, z.ZodType, z.ZodType>;
export const CORE_ACTIONS_BY_NAME: ReadonlyMap<CoreActionName, CoreActionDef> = new Map(
  CORE_ACTIONS.map((d) => [d.name, d]),
);
export function getCoreAction<K extends CoreActionName>(name: K): ActionByName<K> {
  const found = CORE_ACTIONS_BY_NAME.get(name);
  if (!found) throw new Error(`Unknown core action: ${name}`);
  return found as ActionByName<K>;
}
