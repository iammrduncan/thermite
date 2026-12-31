import { z } from "zod";
import {
  isValidCpuSetSpec,
  MAX_CPU_ID,
  MAX_CPUSET_SPEC_LENGTH,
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
export const WallBoundarySchema = e(["app", "wasm", "os", "container", "microvm"]);
const wall = {
  wallPlugin: id.describe("Execution wall plugin name (for example wall-container or wall-host)."),
  wallVersion: id.describe("Semantic version of the execution wall plugin."),
  wallBoundary: WallBoundarySchema.optional().describe(
    "Execution isolation boundary reported by the wall plugin self-test (app, wasm, os, container, or microvm).",
  ),
};
const pNum = z.number().positive().optional();
const pInt = z.number().int().positive().optional();
const utf8 = new TextEncoder();
const isMid = (v: string) =>
  utf8.encode(v).length <= 1024 && [...v].every((c) => c.charCodeAt(0) >= 32 && c !== "\x7f");
const mIdStr = s.trim().min(1).max(1024).refine(isMid, "Invalid modelId");
const pIdStr = s.trim().min(1).max(128);
const rolesOf = <V extends z.ZodType>(v: V) =>
  o({
    worker: v.describe("Model override for worker agents executing code or research turns."),
    advisor: v.describe("Model override for Teacher and advisor rounds."),
    research: v.describe("Model override for research-mode agents."),
    judge: v.describe("Model override for LLM rubric judges and reviewers."),
  })
    .strict()
    .describe("Per-role model overrides (worker, advisor, research, judge).");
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
  providerId: pO.describe(
    "Configured provider ID (for example anthropic, openai, or a custom ID).",
  ),
  providerKind: pO.describe("Provider kind identifier (for example anthropic, openai, ollama)."),
  modelId: mO.describe("Model identifier exposed by the selected provider."),
  effort: efO.describe("Reasoning effort level (default, off, low, medium, high, xhigh, or max)."),
  temperature: tempO.describe("Sampling temperature between 0 and 2."),
  topP: topPO.describe("Nucleus sampling cumulative probability threshold (0 < topP <= 1)."),
})
  .strict()
  .describe("Model provider, model ID, reasoning effort, and sampling selection.");
const msP = o({
  providerId: pN.describe("Configured provider ID, or null to inherit default."),
  providerKind: pN.describe("Provider kind identifier, or null to inherit default."),
  modelId: mN.describe("Model identifier, or null to inherit default."),
  effort: efN.describe("Reasoning effort level, or null to clear."),
  temperature: tempN.describe("Sampling temperature (0–2), or null to clear."),
  topP: topPN.describe("Nucleus sampling top-p (0 < topP <= 1), or null to clear."),
})
  .strict()
  .describe("Partial model specification patch; pass null on any field to clear it.");
export const [ModelSpecSchema, ModelSpecPatchSchema] = [msS, msP];
const [mOpt, mPOpt] = [msS.optional(), msP.nullable().optional()];
const [rS, rP] = [rolesOf(mOpt).optional(), rolesOf(mPOpt).nullable().optional()];
const [lS, lP] = [z.record(id, msS).optional(), z.record(id, msP.nullable()).nullable().optional()];
export const AdvisorModelsConfigSchema = o({
  teachers: arr(msS)
    .max(5)
    .readonly()
    .optional()
    .describe("Up to five Teacher advisor models consulted in parallel."),
  combiner: mOpt.describe("Model used to synthesize multiple Teacher outputs into directives."),
  combinerEnabled: ob.describe("Enable the combiner model when multiple Teachers are configured."),
  auditor: mOpt.describe("Model used for independent audit-hold review."),
  reviewer: mOpt.describe("Model used for rubric and code review checks."),
})
  .strict()
  .describe("Advisor model routing for Teachers, combiner, auditor, and reviewer.");
export const AdvisorModelsConfigPatchSchema = o({
  teachers: arr(msS)
    .max(5)
    .readonly()
    .nullable()
    .optional()
    .describe("Up to five Teacher models, or null to reset to default."),
  combiner: mPOpt.describe("Combiner model patch, or null to clear."),
  combinerEnabled: b
    .nullable()
    .optional()
    .describe("Enable or disable the combiner model, or null to inherit default."),
  auditor: mPOpt.describe("Auditor model patch, or null to clear."),
  reviewer: mPOpt.describe("Reviewer model patch, or null to clear."),
})
  .strict()
  .describe("Partial patch for advisor model routing.");
export const RunModelConfigSchema = o({
  default: mOpt.describe("Default model used whenever no role or lane override matches."),
  fallback: mOpt.describe("Fallback model used if the primary provider fails or is unavailable."),
  roles: rS.describe("Per-role model overrides (worker, advisor, research, judge)."),
  lanes: lS.describe("Per-lane model overrides keyed by laneId."),
  advisors: AdvisorModelsConfigSchema.optional().describe(
    "Model routing for Teachers, combiner, auditor, and reviewer.",
  ),
})
  .strict()
  .describe("Model routing configuration for a run.");
export const RunModelConfigPatchSchema = o({
  default: mPOpt.describe("Patch default model selection, or null to clear."),
  fallback: mPOpt.describe("Patch fallback model selection, or null to clear."),
  roles: rP.describe("Patch per-role model overrides, or null to clear all role overrides."),
  lanes: lP.describe("Patch per-lane model overrides keyed by laneId, or null to clear."),
  advisors: AdvisorModelsConfigPatchSchema.nullable()
    .optional()
    .describe("Patch advisor model routing, or null to clear."),
})
  .strict()
  .describe("Partial patch for run model routing configuration.");
const pvMeta = { providerId: opt, providerKind: opt, providerName: opt };
const attProv = o({ ...pvMeta, modelId: id, effort: opt, harness: opt });
export const AttemptModelProvenanceSchema = attProv;
const nnInt = z.number().int().nonnegative();
export const UsageTotalsSchema = o({
  inputTokens: nnInt.describe("Total prompt input tokens consumed."),
  outputTokens: nnInt.describe("Total completion output tokens generated."),
  cacheReadTokens: nnInt.describe("Total prompt tokens served from provider cache."),
  cacheWriteTokens: nnInt.describe("Total prompt tokens written into provider cache."),
  reasoningTokens: nnInt.optional().describe("Total reasoning tokens billed, when reported."),
  costUsd: z.number().nonnegative().nullable().describe("Estimated cumulative USD cost, or null."),
  calls: nnInt.describe("Total number of LLM API requests made."),
}).describe("Aggregated token usage, cost, and request count.");
export const ModelCatalogSourceSchema = e(["live", "cache", "stale", "stale_cache", "static"]);
const pv1 = {
  id: s.describe("Unique provider identifier."),
  kind: s.describe("Provider kind slug (for example anthropic, openai, ollama)."),
  name: s.describe("Human-readable provider display name."),
  authKind: s.describe("Authentication method (api_key, oauth, or none)."),
  apiShape: s.describe("Wire API protocol shape."),
  baseUrl: s.nullable().describe("Custom or default API base URL, or null."),
};
const pv2 = {
  enabled: b.describe("True when this provider is enabled for runs."),
  hasSecret: b.describe("True when a sealed API key or OAuth token is stored."),
  isDefault: b.describe("True when this is the workspace default provider."),
  defaultModel: opt.describe("Default model ID for this provider."),
  defaultEffort: efO.describe("Default reasoning effort level for this provider."),
};
const pv3 = {
  modelIds: oss.describe("Optional explicit allowlist of model IDs."),
  contextWindow: pInt.describe("Overridden context window size in tokens."),
  temperature: tempO.describe("Default sampling temperature."),
  topP: topPO.describe("Default nucleus sampling top-p."),
  authStatus: ProviderAuthStatusSchema.optional().describe("Derived credential health status."),
  tokenExpiresAt: opt.describe("ISO-8601 OAuth token expiration timestamp, if applicable."),
  canRefresh: ob.describe("True when stored OAuth credentials support automatic refresh."),
  authError: opt.describe("Latest scrubbed authentication error message, if any."),
  authCheckedAt: opt.describe("ISO-8601 timestamp of the latest credential health check."),
  createdAt: s.describe("ISO-8601 creation timestamp."),
  updatedAt: s.describe("ISO-8601 last-modified timestamp."),
};
export const ProviderSummarySchema = o({ ...pv1, ...pv2, ...pv3 });
const pm1 = {
  id: s.describe("Model identifier passed to the provider API."),
  name: opt.describe("Human-readable model display name."),
  contextWindow: pInt.describe("Maximum context window in tokens."),
  supportsToolUse: ob.describe("True when the model supports tool/function calling."),
  supportsVision: ob.describe("True when the model accepts image inputs."),
};
const pm2 = {
  supportsReasoning: ob.describe("True when the model supports configurable reasoning effort."),
  supportedEfforts: arr(ReasoningEffortSchema)
    .optional()
    .describe("Supported reasoning effort levels for this model."),
};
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
export const CpuCoreGroupKindSchema = e(["p_core", "e_core", "standard"]);
export const CpuCpusetMethodSchema = e(["cgroup_cpuset", "taskset", "none"]);
export const CpuCoreClassSchema = e(["any", "p_core", "e_core"]);
export const CpuSmtPolicySchema = e(["allow_smt", "one_thread_per_core"]);
export const CpuCoreGroupSchema = o({
  kind: CpuCoreGroupKindSchema.describe("Core group classification (p_core, e_core, or standard)."),
  label: id.describe("Human-readable group label (for example P-cores or E-cores)."),
  physicalCores: z
    .number()
    .int()
    .positive()
    .max(MAX_CPU_ID + 1)
    .describe("Count of physical CPU cores in this group."),
  logicalCpus: arr(z.number().int().min(0).max(MAX_CPU_ID))
    .min(1)
    .max(MAX_CPU_ID + 1)
    .readonly()
    .describe("Sorted logical CPU IDs belonging to this core group."),
  primaryLogicalCpus: arr(z.number().int().min(0).max(MAX_CPU_ID))
    .min(1)
    .max(MAX_CPU_ID + 1)
    .readonly()
    .describe("Sorted primary (one thread per physical core) logical CPU IDs in this group."),
  smtSiblings: arr(arr(z.number().int().min(0).max(MAX_CPU_ID)).min(1).max(16).readonly())
    .max(MAX_CPU_ID + 1)
    .readonly()
    .optional()
    .describe("Physical-core SMT sibling logical CPU groups when SMT is active."),
}).describe("Physical and logical core group within a host CPU topology.");
export const CpuTopologySchema = o({
  physicalCores: z
    .number()
    .int()
    .positive()
    .max(MAX_CPU_ID + 1)
    .describe("Total physical CPU cores detected on this host."),
  logicalCpus: z
    .number()
    .int()
    .positive()
    .max(MAX_CPU_ID + 1)
    .describe("Total logical CPU threads detected on this host."),
  smtEnabled: b.describe(
    "True when simultaneous multithreading (SMT/Hyper-Threading) is active on this CPU.",
  ),
  hybrid: b.describe("True when distinct performance and efficiency core groups were detected."),
  numaNodes: z.number().int().positive().max(256).describe("Number of detected NUMA memory nodes."),
  groups: arr(CpuCoreGroupSchema)
    .min(1)
    .max(16)
    .readonly()
    .describe("Detected CPU core groups (standard, or hybrid p_core and e_core)."),
  cpusetEnforceable: b.describe(
    "True when the active execution wall can enforce hard CPU core pinning.",
  ),
  cpusetMethod: CpuCpusetMethodSchema.describe(
    "Enforcement mechanism used for CPU pinning (cgroup_cpuset, taskset, or none).",
  ),
  cpusetDetail: s
    .max(512)
    .optional()
    .describe("Diagnostic detail explaining cpuset enforcement or remediation when unavailable."),
}).describe("Probed physical/logical CPU layout, hybrid core groups, and cpuset support.");
export const FractionalCapabilitiesSchema = o({
  supported: b.describe("Whether the device supports fractional GPU sharing."),
  modes: arr(GpuIsolationModeSchema)
    .max(8)
    .readonly()
    .describe("Supported GPU isolation modes (exclusive, mig, mps_soft, unisolated_time_slice)."),
  minMilliShare: z
    .number()
    .int()
    .min(100)
    .max(WHOLE_GPU_MILLI_SHARE)
    .optional()
    .describe("Smallest schedulable GPU slice in milli-shares (100–1000)."),
  migInstance: ob.describe("True when this device represents a hardware MIG partition."),
  parentDeviceId: opt.describe("Parent physical GPU device ID for partitioned instances."),
  mpsPipeDir: opt.describe("Host CUDA MPS pipe directory path when MPS sharing is active."),
  notice: opt.describe("Optional operator note describing device sharing caveats."),
}).describe("Fractional GPU allocation and isolation capabilities reported by the runner.");
export const PoolIsolationPreferenceSchema = e(["auto", "exclusive", "mig", "mps", "time_slice"]);
export const ResourcePoolRoleSchema = z
  .union([
    e(["judge", "worker", "shared"]).describe(
      "Pool role: judge (measurement only), worker (code/preview only), or shared.",
    ),
    o({
      laneId: id.describe("Worker lane ID that exclusively owns this resource pool."),
    })
      .strict()
      .describe("Bind this pool exclusively to one worker lane."),
  ])
  .describe("Execution role or specific worker lane bound to this resource pool.");
export const DeviceFractionSpecSchema = o({
  deviceId: id.describe("Runner device identifier to allocate from (for example cuda-0)."),
  gpuShare: z
    .number()
    .positive()
    .max(1)
    .optional()
    .describe("Fractional GPU share between 0.1 and 1.0 (in 0.1 increments)."),
  gpuMilliShare: z
    .number()
    .int()
    .min(100)
    .max(WHOLE_GPU_MILLI_SHARE)
    .optional()
    .describe("Fractional GPU share in milli-shares (100–1000; 1000 equals one full GPU)."),
  gpuMemoryMb: pInt.describe("VRAM cap in MiB requested on this device."),
  isolationPreference: PoolIsolationPreferenceSchema.optional().describe(
    "Preferred GPU isolation mode (auto, exclusive, mig, mps, or time_slice).",
  ),
})
  .superRefine((v, ctx) => {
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
  })
  .describe("Per-device fractional GPU slice specification.");
export const ResourcePoolEntrySchema = o({
  poolId: id.describe("Unique identifier for this resource pool within the run."),
  role: ResourcePoolRoleSchema.describe(
    'Pool role ("judge", "worker", "shared", or { laneId }) controlling which jobs use it.',
  ),
  machineId: opt.describe("Pin this pool to a specific enrolled machine ID."),
  cpuCores: z.number().positive().max(1024).optional().describe("CPU core budget for this pool."),
  cpuSet: s
    .max(MAX_CPUSET_SPEC_LENGTH)
    .refine(
      isValidCpuSetSpec,
      'Invalid CPU set specification (expected comma-separated CPU IDs or ascending ranges 0–4095, e.g. "0,2,4-7").',
    )
    .optional()
    .describe('Explicit Linux cpuset CPU list/range pinned to this pool (for example "0,2,4,6").'),
  cpuCoreClass: CpuCoreClassSchema.optional().describe(
    "Declarative CPU core class filter on hybrid hosts (any, p_core, or e_core).",
  ),
  cpuSmtPolicy: CpuSmtPolicySchema.optional().describe(
    "SMT thread allocation policy (allow_smt or one_thread_per_core).",
  ),
  memoryMb: pInt.describe("Host RAM budget in MiB for this pool."),
  diskMb: pInt.describe("Scratch disk budget in MiB for this pool."),
  gpuShare: z
    .number()
    .nonnegative()
    .max(64)
    .optional()
    .describe("Total GPU share budget across this pool (0 or >= 0.1)."),
  gpuMemoryMb: pInt.describe("VRAM budget in MiB for this pool."),
  deviceIds: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Explicit device IDs pinned to this pool (for example cuda-0)."),
  devices: arr(DeviceFractionSpecSchema)
    .max(64)
    .readonly()
    .optional()
    .describe("Explicit per-device fractional GPU allocations for this pool."),
  attachedDevices: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Additional hardware device IDs attached alongside primary compute."),
  isolationPreference: PoolIsolationPreferenceSchema.optional().describe(
    "Preferred GPU isolation mode (auto, exclusive, mig, mps, or time_slice).",
  ),
})
  .superRefine((v, ctx) => {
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
  })
  .describe("Role-scoped compute resource pool allocation.");
export const ExperimentDemandSchema = o({
  cpuCores: z.number().positive().max(1024).optional().describe("CPU cores required per job."),
  memoryMb: pInt.describe("Host RAM required per job in MiB."),
  diskMb: pInt.describe("Scratch disk space required per job in MiB."),
  gpuShare: z
    .number()
    .nonnegative()
    .max(64)
    .optional()
    .describe("GPU share required per job (0 for CPU-only, or >= 0.1)."),
  gpuMemoryMb: pInt.describe("GPU VRAM required per job in MiB."),
  attachedDevices: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Specific extra device IDs required per job."),
  exclusiveDevice: ob.describe("Require exclusive ownership of the assigned GPU or accelerator."),
})
  .superRefine((v, ctx) => {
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
  })
  .describe("Per-job hardware demand used by the scheduler to pack concurrent jobs.");
export const LaneSubmitPolicySchema = e(["await_verdict", "async_continue"]);
export const SubmissionGateModeSchema = e(["verified_preview", "explicit_only"]);
export const RunParallelismConfigSchema = o({
  workerLanes: z
    .number()
    .int()
    .min(1)
    .max(64)
    .optional()
    .describe("Number of concurrent worker lanes proposing attempts (1–64)."),
  judgeConcurrency: z
    .number()
    .int()
    .min(1)
    .max(32)
    .optional()
    .describe("Maximum concurrent judge measurement jobs (1–32)."),
  experimentDemand: ExperimentDemandSchema.optional().describe(
    "Default per-job hardware demand when role-specific demands are unset.",
  ),
  workerDemand: ExperimentDemandSchema.optional().describe(
    "Per-job hardware demand for worker preview and build jobs.",
  ),
  judgeDemand: ExperimentDemandSchema.optional().describe(
    "Per-job hardware demand for independent judge measurement jobs.",
  ),
  laneSubmitPolicy: LaneSubmitPolicySchema.optional().describe(
    "Whether a worker lane waits for its verdict (await_verdict) or continues asynchronously (async_continue).",
  ),
  allowSharedJudgeTiming: ob.describe(
    "Allow timing-sensitive judge jobs on shared fractional GPUs (off by default to protect benchmark hygiene).",
  ),
  submissionGate: SubmissionGateModeSchema.optional().describe(
    "Submission requirement: verified_preview (worker preview must pass) or explicit_only.",
  ),
  workerMaxRegressionPct: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      "Maximum tolerated fractional regression (0–1) during worker preview before blocking submission.",
    ),
  workerProbe: ob.describe(
    "Enable lightweight worker hardware probe runs before full judge dispatch.",
  ),
}).describe("Multi-lane concurrency, scheduling demand, and submission-gate settings.");
export const ResourceLeaseSchema = o({
  gpuMilliShare: nnInt,
  cpuCores: z.number().positive().max(1024).optional(),
  cpusetCpus: s
    .max(MAX_CPUSET_SPEC_LENGTH)
    .refine(isValidCpuSetSpec, "Invalid cpusetCpus specification.")
    .optional(),
  cpuSmtExclusive: ob,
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
  id: id.describe("Unique identifier for the research question."),
  text: id.describe("Full text of the research question, hypothesis, or claim."),
  kind: ResearchQuestionKindSchema.optional().describe(
    "Entry classification (question, hypothesis, or claim).",
  ),
  targetGrade: AnswerGradeSchema.optional().describe(
    "Evidence grade required to consider this question answered (unanswered to verified).",
  ),
  grade: AnswerGradeSchema.optional().describe("Current achieved evidence grade."),
  proposedBy: opt.describe("Originating role or principal that proposed this question."),
}).describe("Structured research question with evidence grading criteria.");
export const ResearchWrapUpModeSchema = e(["drain", "immediate"]);
export const ResearchWrapUpReasonSchema = e([
  "target_grades_met",
  "no_progress_cooldown",
  "operator_requested",
]);
export const ResearchProgressClockSchema = o({
  activeElapsedMs: nnInt.describe("Active wall-clock research time elapsed in milliseconds."),
  lastResumedAt: uInt.describe("Unix epoch milliseconds when the research clock last resumed."),
  lastProgressAt: nnInt.describe("Unix epoch milliseconds of the last recorded progress event."),
  minDurationMs: uInt.describe("Minimum active research duration before auto-completion."),
  noProgressCooldownMs: uInt.describe("Inactivity cooldown before triggering research wrap-up."),
  wrapUpRequestedAt: uInt.describe("Unix epoch milliseconds when wrap-up was requested, if any."),
  wrapUpReason: ResearchWrapUpReasonSchema.optional().describe(
    "Reason research wrap-up was requested (target_grades_met, no_progress_cooldown, or operator_requested).",
  ),
  wrapUpMode: ResearchWrapUpModeSchema.optional().describe(
    "Wrap-up drain mode (drain finishes active rounds before synthesis; immediate aborts active turns).",
  ),
}).describe("Research-mode duration and progress tracking clock.");
export const ResearchOutputKindSchema = e(["paper", "report", "brief", "notes"]);
export const ResearchConfigSchema = o({
  minDurationMs: uInt.describe("Minimum active duration in milliseconds before completion."),
  noProgressCooldownMs: uInt.describe(
    "Idle window in milliseconds without new findings before wrap-up.",
  ),
  targetGrade: AnswerGradeSchema.optional().describe(
    "Default target evidence grade across research questions.",
  ),
  allowAgentProposedQuestions: ob.describe(
    "Allow research agents to propose new follow-up questions via operator Needs.",
  ),
  outputKind: ResearchOutputKindSchema.optional().describe(
    "Target final deliverable format (paper, report, brief, or notes).",
  ),
  questions: arr(z.union([id, ResearchQuestionSpecSchema]))
    .max(64)
    .optional()
    .describe("Up to 64 research questions as plain strings or structured question objects."),
})
  .strict()
  .describe("Research-mode pacing, grading, and output format configuration.");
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
  machineId: id.describe("Enrolled machine ID to include in this run's compute allocation."),
  cpuCores: z
    .number()
    .positive()
    .max(1024)
    .optional()
    .describe("CPU cores allocated on this machine."),
  memoryMb: pInt.describe("Host RAM allocated on this machine in MiB."),
  gpuCount: z
    .number()
    .int()
    .nonnegative()
    .max(64)
    .optional()
    .describe("Number of GPUs allocated on this machine."),
  gpuMemoryMb: pInt.describe("GPU VRAM cap in MiB on this machine."),
  deviceIds: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Explicit device IDs pinned on this machine (for example cuda-0)."),
}).describe("Per-machine hardware share allocation.");
const ResAlloc = o({
  cpuCores: z
    .number()
    .positive()
    .max(1024)
    .optional()
    .describe("Total CPU cores allocated to the run."),
  memoryMb: pInt.describe("Host RAM limit in MiB for the run."),
  gpuCount: z
    .number()
    .int()
    .nonnegative()
    .max(64)
    .optional()
    .describe("Number of GPUs allocated to the run."),
  gpuMemoryMb: pInt.describe("GPU VRAM cap in MiB."),
  machineId: opt.describe("Pin the run to a single enrolled machine ID."),
  machines: arr(MachineResAlloc)
    .min(1)
    .max(64)
    .refine(
      (ms) => new Set(ms.map((m) => m.machineId)).size === ms.length,
      "Duplicate machineId in resources.machines",
    )
    .readonly()
    .optional()
    .describe("Explicit per-machine resource allocations across multiple enrolled runners."),
  pools: arr(ResourcePoolEntrySchema)
    .min(1)
    .max(64)
    .refine(
      (ps) => new Set(ps.map((p) => p.poolId)).size === ps.length,
      "Duplicate poolId in resources.pools",
    )
    .readonly()
    .optional()
    .describe("Explicit role-scoped compute pools (judge, worker, shared, or per-lane)."),
}).describe("Compute resource and machine/pool allocation for a run.");
export const ResourceAllocationSchema = ResAlloc;
const MetricDir = e(["min", "max"]);
const GuardOpS = e(["<", "<=", ">", ">=", "=="]);
const MetricSpecS = o({
  metric: id.describe("Metric key reported by the campaign benchmark command."),
  direction: MetricDir.optional().describe("Optimization direction (min or max)."),
  unit: opt.describe("Display unit label (for example ms, tflops, MB)."),
  label: opt.describe("Human-readable label for the metric."),
}).describe("Secondary, tertiary, or informational metric definition.");
const GuardMetricS = o({
  metric: id.describe("Metric key checked by this hard guard constraint."),
  op: GuardOpS.describe("Comparison operator (<, <=, >, >=, or ==)."),
  value: z.number().finite().describe("Numeric threshold value the guard enforces."),
  label: opt.describe("Optional human-readable label for the guard."),
}).describe("Hard numeric guard constraint enforced by the judge.");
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
  artifact: s
    .refine(isValidRuntimeArtifactName, "Invalid logical runtime artifact name.")
    .describe("Logical name of the read-only artifact or dataset to mount."),
  target: s
    .refine(
      (v) => isValidRuntimeMountTarget(v),
      "Mount target must stay under /artifacts/, /data/, or /models/ without traversal.",
    )
    .describe("Container mount target path under /artifacts/, /data/, or /models/."),
  env: rtEnvKeyS
    .optional()
    .describe("Optional uppercase environment variable exported with the mounted path."),
  optional: ob.describe("Allow the run to proceed if this mount is absent on the runner."),
  provider: s
    .regex(ARTIFACT_PROVIDER_ID_RE, "Invalid artifact provider id.")
    .optional()
    .describe("Artifact provider plugin slug used to fetch this asset (for example huggingface)."),
  source: s
    .trim()
    .min(1)
    .max(1024)
    .refine((v) => !hasCtrl(v), "Control characters are forbidden in runtime mount source.")
    .optional()
    .describe("Provider-specific source locator (for example a Hugging Face repo ID)."),
  revision: s
    .trim()
    .min(1)
    .max(256)
    .refine(
      (v) => !hasCtrl(v) && !/\s/.test(v),
      "Whitespace and control characters are forbidden in runtime mount revision.",
    )
    .optional()
    .describe("Pinned upstream revision, tag, or commit hash for the artifact."),
  files: arr(rtMountFilePatternS)
    .max(64)
    .optional()
    .describe("Optional relative file patterns to fetch from the source artifact."),
  digest: s
    .regex(ARTIFACT_DIGEST_RE, 'Mount digest must be "sha256:<64-hex>".')
    .optional()
    .describe("Expected SHA-256 content digest (sha256:<64-hex>) verified before mounting."),
})
  .strict()
  .describe("Read-only runtime artifact or dataset mount specification.");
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
  enabled: ob.describe("Enable persistent build cache directories across attempts."),
  paths: arr(
    s.refine(
      isValidBuildCacheMountPath,
      "Build cache path must be an absolute path outside /workspace, /judge-hidden, and system directories.",
    ),
  )
    .max(16)
    .optional()
    .describe("Up to 16 absolute container paths mounted as writable build caches."),
  env: rtEnvS.optional().describe("Non-secret uppercase environment variables for build caching."),
  maxGb: z.number().positive().max(1024).optional().describe("Maximum cache volume size in GiB."),
})
  .strict()
  .describe("Persistent container build cache settings.");

export const CampaignBuildCacheInputSchema = o({
  enabled: ob.describe("Enable persistent build cache directories across attempts."),
  paths: arr(
    s.refine(
      isValidBuildCacheMountPath,
      "Build cache path must be an absolute path outside /workspace, /judge-hidden, and system directories.",
    ),
  )
    .max(16)
    .optional()
    .describe("Up to 16 absolute container paths mounted as writable build caches."),
  env: rtEnvS.optional().describe("Non-secret uppercase environment variables for build caching."),
  maxGb: z
    .number()
    .positive()
    .max(1024)
    .optional()
    .describe("Maximum cache volume size in GiB (mutually exclusive with max_gb)."),
  max_gb: z
    .number()
    .positive()
    .max(1024)
    .optional()
    .describe("Snake-case alias for maxGb (maximum cache size in GiB)."),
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
  })
  .describe("Persistent container build cache configuration.");

export const JudgeHiddenRepoSchema = o({
  url: id.max(2048).describe("Git URL of the private held-out judge repository."),
  ref: opt.describe("Pinned Git branch, tag, or commit ref for the hidden judge repository."),
  credentialId: opt.describe("Saved Git credential ID used to clone the hidden repository."),
  mountAt: s
    .trim()
    .min(1)
    .max(256)
    .refine(
      isValidHiddenMountAt,
      "judge.hidden.repo.mountAt must be an absolute path outside /workspace and system directories.",
    )
    .optional()
    .describe(
      "Absolute container path where the held-out repo is mounted read-only for the judge.",
    ),
})
  .strict()
  .describe("Private held-out Git repository visible only to judge jobs.");

export const JudgeHiddenSchema = o({
  repo: JudgeHiddenRepoSchema.optional().describe(
    "Held-out Git repository mounted read-only during judge execution.",
  ),
  mounts: rtMountsS
    .optional()
    .describe("Read-only artifact mounts exposed exclusively to judge jobs."),
  hiddenFeedback: e(["binary", "category"])
    .optional()
    .describe(
      "Feedback granularity returned to workers when hidden checks fail (binary or category).",
    ),
})
  .strict()
  .describe("Held-out evaluation assets kept strictly invisible to workers and planners.");

export const JudgeSystem1Schema = o({
  mode: e(["prejudge", "replace"]).describe(
    "Whether the fast System-1 judge screens before LLM review (prejudge) or replaces it (replace).",
  ),
  target: e(["reviewer", "auditor", "both"]).describe(
    "Which judge stage System-1 applies to (reviewer, auditor, or both).",
  ),
  judgeId: opt.describe("Registered System-1 judge plugin identifier."),
  passThreshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Confidence score threshold (0–1) above which candidates auto-pass."),
  failThreshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      "Confidence score threshold (0–1) below which candidates auto-fail (<= passThreshold).",
    ),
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
  })
  .describe("Fast System-1 pre-judge or replacement judge policy.");

export const JudgeConfigSchema = o({
  hidden: JudgeHiddenSchema.optional().describe(
    "Held-out test repositories, mounts, and worker feedback policy.",
  ),
  system1: JudgeSystem1Schema.optional().describe(
    "Optional System-1 judge screening configuration.",
  ),
})
  .strict()
  .describe("Judge-only hidden evaluation and System-1 configuration.");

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
  image: rtImageS.optional().describe("Pre-built OCI container image reference."),
  dockerfile: rtDfS.optional().describe("Repo-relative path to a Dockerfile or Containerfile."),
  dockerfileInline: rtDfInlineS.optional().describe("Inline Dockerfile source (up to 16 KiB)."),
  context: rtCtxS.optional().describe("Repo-relative Docker build context directory."),
  buildArgs: rtBuildArgsS.optional().describe("Up to 32 non-secret Docker build arguments."),
  bootstrap: ob.describe("Let the Teacher propose a runtime Dockerfile during bootstrap."),
  guidance: rtGuidanceS.optional().describe("Runtime bootstrap instructions for the Teacher."),
  tmpfsMb: rtTmpfsMbS
    .default(DEFAULT_RUNTIME_TMPFS_MB)
    .describe("Writable /tmp tmpfs size in MiB (64–16384, default 512)."),
  tmpfsExec: b
    .default(DEFAULT_RUNTIME_TMPFS_EXEC)
    .describe("Allow executing binaries stored inside /tmp tmpfs (default false)."),
  maxProcs: rtMaxProcsS
    .default(DEFAULT_RUNTIME_MAX_PROCS)
    .describe("Container PID limit (64–8192, default 1024)."),
  prepareTimeoutMs: rtPrepToS
    .default(DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS)
    .describe("Timeout in milliseconds for image build and artifact preparation (default 600000)."),
  mounts: rtMountsS.optional().describe("Up to 16 read-only artifact/dataset/model mounts."),
  env: rtEnvS.optional().describe("Up to 32 non-secret uppercase container environment variables."),
  hostEnvAllowlist: rtHostAllowS
    .optional()
    .describe(
      "Up to 16 non-secret runner host environment variables forwarded when using --wall host.",
    ),
  buildCache: CampaignBuildCacheSchema.optional().describe(
    "Persistent container build cache settings.",
  ),
})
  .strict()
  .superRefine(refineRuntimeSpec)
  .describe("Normalized container execution runtime configuration.");

export const CampaignRuntimeInputSchema = o({
  image: rtImageS
    .optional()
    .describe("Pre-built OCI container image reference (mutually exclusive with dockerfile)."),
  dockerfile: rtDfS
    .optional()
    .describe("Repo-relative path to a Dockerfile/Containerfile (mutually exclusive with image)."),
  dockerfileInline: rtDfInlineS
    .optional()
    .describe("Inline Dockerfile source containing a FROM instruction (up to 16 KiB)."),
  dockerfile_inline: rtDfInlineS.optional().describe("Snake-case alias for dockerfileInline."),
  context: rtCtxS
    .optional()
    .describe(
      "Repo-relative Docker build context path (only valid with dockerfile/dockerfileInline).",
    ),
  buildArgs: rtBuildArgsS
    .optional()
    .describe("Up to 32 non-secret build-time ARG key/value pairs."),
  build_args: rtBuildArgsS.optional().describe("Snake-case alias for buildArgs."),
  bootstrap: ob.describe("Request Teacher runtime bootstrap discovery before starting attempts."),
  guidance: rtGuidanceS
    .optional()
    .describe("Hints for Teacher runtime bootstrap (requires bootstrap: true)."),
  tmpfsMb: rtTmpfsMbS
    .optional()
    .describe("Writable /tmp tmpfs size in MiB (64–16384; default 512)."),
  tmpfs_mb: rtTmpfsMbS.optional().describe("Snake-case alias for tmpfsMb."),
  tmpfsExec: ob.describe("Permit executing binaries inside /tmp tmpfs (default false)."),
  tmpfs_exec: ob.describe("Snake-case alias for tmpfsExec."),
  maxProcs: rtMaxProcsS.optional().describe("Container PID limit (64–8192; default 1024)."),
  max_procs: rtMaxProcsS.optional().describe("Snake-case alias for maxProcs."),
  prepareTimeoutMs: rtPrepToS
    .optional()
    .describe("Timeout in milliseconds for image/artifact prepare step (10000–3600000)."),
  prepare_timeout_ms: rtPrepToS.optional().describe("Snake-case alias for prepareTimeoutMs."),
  mounts: rtMountsS
    .optional()
    .describe("Up to 16 read-only mounts under /artifacts/, /data/, or /models/."),
  env: rtEnvS.optional().describe("Up to 32 non-secret uppercase container environment variables."),
  hostEnvAllowlist: rtHostAllowS
    .optional()
    .describe("Up to 16 non-secret host env var names forwarded under --wall host."),
  host_env_allowlist: rtHostAllowS.optional().describe("Snake-case alias for hostEnvAllowlist."),
  buildCache: CampaignBuildCacheInputSchema.optional().describe(
    "Persistent build cache configuration across attempts.",
  ),
  build_cache: CampaignBuildCacheInputSchema.optional().describe(
    "Snake-case alias for buildCache.",
  ),
})
  .strict()
  .superRefine(refineRuntimeSpec)
  .describe("Container or host runtime environment configuration.");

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
  artifactProviders: oss.describe("Enabled runner-side artifact provider plugin slugs."),
  availableArtifactProviders: oss.describe(
    "Runner-installed artifact provider plugin slugs available on disk for live enablement.",
  ),
  artifactPluginsLocked: ob.describe(
    "True when runner host policy locks artifactPlugins against remote updates.",
  ),
  ctrlLane: ob,
  notebooksSupported: ob,
  allowNotebookEgress: ob,
  allowHostHiddenInputs: ob.describe(
    "True when runner host policy explicitly permits hidden judge inputs on unsandboxed wall-host execution.",
  ),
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
  id: id.describe("Unique identifier for this goal within the campaign."),
  run: id.describe("Shell command executed by the judge to evaluate this goal."),
  metric: opt.describe("Optional metric key checked alongside op and value."),
  op: GuardOpS.optional().describe(
    "Comparison operator (<, <=, >, >=, or ==) for metric threshold.",
  ),
  value: z.number().finite().optional().describe("Target numeric threshold for the goal metric."),
  review: ob.describe("Require LLM reviewer sign-off after deterministic checks pass."),
  watchPaths: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Repo file globs whose changes trigger re-running this goal."),
  dependsOn: arr(id)
    .max(64)
    .readonly()
    .optional()
    .describe("Prerequisite goal IDs that must pass before this goal runs."),
  kind: GoalKindSchema.optional().describe("Evaluation kind (deterministic, llm, or hybrid)."),
  rubric: s.max(8_000).optional().describe("Grading rubric text for llm or hybrid goals."),
  judgeId: opt.describe("Optional custom judge identifier for this goal."),
  hidden: ob.describe("Keep this goal's command and details hidden from workers."),
  timeoutMs: pInt.describe("Per-goal execution timeout in milliseconds."),
  continueOnFail: ob.describe("Continue evaluating remaining goals even if this goal fails."),
})
  .superRefine((g, ctx) => {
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
  })
  .describe("Goal-mode verification check specification.");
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
  runId: s.describe("Unique run identifier."),
  campaignId: s.describe("Parent campaign identifier."),
  campaignName: opt.describe("Parent campaign display name."),
  mode: RunModeOut.describe(
    "Active campaign mode slug (hill_climb, goal, research, or plugin mode).",
  ),
  status: RunSt.describe("Current run lifecycle status."),
  live: b.describe("True when live streaming is enabled on the run."),
  createdAt: s.describe("ISO-8601 run creation timestamp."),
  archivedAt: opt.describe("ISO-8601 archive timestamp when archived."),
  resources: ResAlloc.optional().describe("Effective compute resource allocation."),
  metricName: opt.describe("Primary scored metric key for hill_climb runs."),
  metricDirection: MetricDir.optional().describe(
    "Primary metric optimization direction (min or max).",
  ),
  gitOnChampion: opt.describe("Configured champion Git delivery action (push, pr, tag, or none)."),
  gitBranch: opt.describe("Configured target Git branch for champion delivery."),
  attemptsCount: uInt.describe("Total recorded attempts in this run."),
  promotedCount: uInt.describe("Number of attempts promoted to champion."),
  heldCount: uInt.describe("Number of attempts currently held pending operator review."),
  invalidCount: uInt.describe("Number of attempts with invalidated or failed-infra verdicts."),
  openNeedsCount: uInt.describe("Count of currently open operator Needs on this run."),
  championMetric: z.number().optional().describe("Current champion primary metric value."),
  baselineMetric: z
    .number()
    .optional()
    .describe("Current judge epoch baseline primary metric value."),
  championDeltaPct: z
    .number()
    .optional()
    .describe("Percentage improvement of champion over baseline."),
  sparkline: arr(z.number())
    .optional()
    .describe("Recent judged primary metric series for trend plotting."),
  assignedMachineName: opt.describe("Display name of the primary assigned compute machine."),
  assignedDeviceLabel: opt.describe("Human-readable label of the assigned compute device."),
  models: RunModelConfigSchema.optional().describe("Effective run model routing configuration."),
  activeModel: AttemptModelProvenanceSchema.optional().describe(
    "Most recently active model provenance.",
  ),
  usage: UsageTotalsSchema.optional().describe(
    "Cumulative token usage and cost totals for the run.",
  ),
  bootstrap: RunBootstrapStateS.optional().describe(
    "Teacher bootstrap progress and proposal state.",
  ),
  campaignRevision: uInt.describe("Current campaign manifest revision number."),
  judgeEpoch: pInt.describe("Current judge comparability epoch number."),
  judgeContractDigest: opt.describe("SHA-256 digest of the active judge contract."),
  progressSummary: s.max(160).optional().describe("Short human-readable progress summary."),
  allLanesPaused: ob.describe(
    "True when a running code run has zero active worker lanes (all paused or parked on audit review).",
  ),
  hasRepository: ob.describe("True when the run is backed by a Git repository."),
  goalSummary: GoalSummarySchema.optional().describe("Goal-mode pass/fail progress counts."),
  startup: RunStartupStateSchema.optional().describe("Current run startup stage and timestamps."),
  runtimePrepare: RunRuntimePrepareStateSchema.optional().describe(
    "Latest runtime image and artifact prepare status.",
  ),
  runtimeImageDigest: opt.describe("Resolved OCI image digest for the active runtime."),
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
  baselineCaveat: opt.describe(
    "Caveat noting when worker preview runs on an asymmetric or shared/contended pool relative to Judge.",
  ),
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
  pauseReason: opt.describe(
    "Why the lane is paused (manual, audit_hold, audit_timeout, worker_blocked, build_loop, goal_stalled, or infra_crash_loop).",
  ),
  sessionGen: uInt.describe("Monotonic worker harness session generation counter."),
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
  attemptId: s.describe("Unique attempt identifier."),
  runId: s.describe("Parent run identifier."),
  laneId: s.describe("Worker lane ID that produced this attempt."),
  commitRef: s.describe("Git commit ref of the candidate submission."),
  summary: s.describe("Short worker summary of the proposed change."),
  status: s.describe(
    "Attempt lifecycle status (submitted, judged, held, promoted, declined, invalidated, aborted).",
  ),
  promoted: b.describe("True when this attempt was promoted to champion."),
  parentId: opt.describe("Parent attempt ID this candidate branched from."),
  baseCommitRef: opt.describe("Git base commit ref this candidate was diffed against."),
  judgePlugin: opt.describe("Judge plugin identifier that scored this attempt."),
  verdictOutcome: opt.describe("Judge verdict classification."),
  metricDelta: z.number().optional().describe("Primary metric delta relative to baseline."),
  baselinePrimary: z
    .number()
    .optional()
    .describe("Baseline primary metric measured for comparison."),
  candidatePrimary: z
    .number()
    .optional()
    .describe("Candidate primary metric measured by the judge."),
  verdictSummary: opt.describe("Human-readable judge verdict summary."),
  createdAt: opt.describe("ISO-8601 attempt submission timestamp."),
  model: AttemptModelProvenanceSchema.optional().describe(
    "Model and harness provenance for this attempt.",
  ),
  usage: UsageTotalsSchema.optional().describe("Token usage and estimated cost for this attempt."),
  campaignRevision: uInt.describe("Campaign manifest revision active when evaluated."),
  judgeEpoch: pInt.describe("Judge comparability epoch under which this attempt was judged."),
  judgeDigest: opt.describe("SHA-256 digest of the judge contract used."),
  runtimeImageDigest: opt.describe("Pinned container image digest used during measurement."),
  extraMetrics: capRec(z.number().finite(), 32, "extra metrics")
    .optional()
    .describe("Additional numeric metrics captured by the judge."),
  goalChecks: arr(GoalCheckSummarySchema)
    .max(50)
    .optional()
    .describe("Per-goal pass/fail outcomes for Goal-mode attempts."),
  jobOutcome: JobOutcomeSchema.optional().describe("Underlying runner job execution outcome."),
  abortedReason: opt.describe("Reason if the attempt was aborted prior to verdict."),
  durationMs: uInt.describe("Total judge measurement duration in milliseconds."),
  stepResults: arr(JobStepResultSchema)
    .max(64)
    .optional()
    .describe("Per-step build, check, and goal execution results."),
  jobError: opt.describe("Error detail if the runner job failed."),
  ideaId: opt.describe("Ideas Queue entry ID that motivated this attempt, if any."),
  targetGoalIds: arr(s).max(64).optional().describe("Goal IDs targeted by this attempt."),
  isFrontier: ob.describe("True when this attempt advanced or defines the Goal frontier."),
  frontierStage: GoalFrontierStageSchema.optional().describe(
    "Highest Goal progression stage achieved.",
  ),
});
const Need = o({
  needId: s.describe("Unique operator Need identifier."),
  runId: s.describe("Run identifier that raised this Need."),
  kind: s.describe(
    "Need classification (for example audit_hold, build_loop, worker_blocked, research_question_proposal).",
  ),
  summary: s.describe("Human-readable summary of why operator attention is requested."),
  status: NeedSt.describe("Current Need status (open or resolved)."),
  scope: NeedScopeSchema.optional().describe(
    "Optional attempt, lane, hypothesis, question, or goal scope.",
  ),
  advisory: ob.describe(
    "True when this Need is a non-blocking operator advisory that does not stall the target lane or hypothesis.",
  ),
  questionProposal: ResearchQuestionSpecSchema.optional().describe(
    "Proposed research question awaiting operator approval, when applicable.",
  ),
  blocker: NeedBlockerDetailSchema.optional().describe(
    "Structured worker blocker details and evidence, when applicable.",
  ),
});
const Dev = o({
  id: id.describe("Runner-local device identifier (for example cpu-0 or cuda-0)."),
  kind: id.describe("Device driver kind (for example cpu, cuda, metal, rocm, vulkan)."),
  name: id.describe("Human-readable hardware model name."),
  cpuCores: pNum.describe("Logical CPU core count for CPU devices."),
  memoryBytes: uInt.describe("Total device memory or host RAM in bytes."),
  capabilities: oss.describe(
    "Detected hardware capabilities or instruction sets (for example avx2, fp8).",
  ),
  fractionalCapabilities: FractionalCapabilitiesSchema.optional().describe(
    "Fractional GPU sharing and isolation capabilities, when supported.",
  ),
  parentDeviceId: opt.describe(
    "Parent physical GPU ID for partitioned devices such as MIG slices.",
  ),
  cpuTopology: CpuTopologySchema.optional().describe(
    "Probed physical core layout, hybrid P/E core groups, and cpuset enforcement capability.",
  ),
}).describe("Compute device reported by a hardware runner.");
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
const mBase = {
  machineId: s.describe("Unique enrolled compute machine identifier."),
  name: s.describe("Human-readable machine name."),
  status: MachSt.describe("Machine lifecycle status (online, draining, offline, or retired)."),
  ...wall,
  wallPassed: b.describe("True when the execution wall self-test passed on this runner."),
  devices: devs.describe("Probed CPU and accelerator devices available on this machine."),
};
const Mach = o({
  ...mBase,
  degraded: ob.describe(
    "True when the runner is marked degraded after repeated infrastructure crashes.",
  ),
  degradedReason: opt.describe("Explanation for the degraded health flag."),
  infraCrashStreak: uInt.describe("Consecutive infrastructure crash count."),
  transport: s.max(64).optional().describe("Active NATS transport mode (tcp or wss)."),
  runnerVersion: s.max(64).optional().describe("Reported thermite-runner semantic version."),
  wallDetail: opt.describe("Detailed execution wall self-test report."),
  wallProofDigest: opt.describe("SHA-256 digest of the latest verified wall self-test proof."),
  lastHeartbeatAt: opt.describe("ISO-8601 timestamp of the latest runner heartbeat."),
  activeJobs: oss.describe("IDs of jobs currently executing on this machine."),
  telemetry: arr(DevTelemetry)
    .optional()
    .describe("Latest per-device utilization, memory, and temperature telemetry."),
  deviceProbes: arr(MachineDeviceProbeSchema)
    .optional()
    .describe("Device driver self-probe diagnostics."),
  runtimeCapabilities: MachineRuntimeCapabilitiesSchema.optional().describe(
    "Container engine, image policy, cache usage, and notebook capabilities.",
  ),
  artifacts: arr(MachineArtifactInfoSchema)
    .optional()
    .describe("Cached runtime artifacts present on this machine."),
});
const KbCol = o({
  collectionId: s.describe("Unique Knowledge Base collection identifier."),
  name: s.describe("Display name of the Knowledge Base collection."),
  kind: KbKind.describe("Collection visibility scope (campaign, shared, or private)."),
  campaignId: opt.describe("Owning campaign ID when kind is campaign."),
  description: opt.describe("Optional summary describing what this collection stores."),
  autoGrantNewCampaigns: ob.describe(
    "Automatically grant read access to this collection for newly created campaigns.",
  ),
  itemCount: uInt.describe("Number of stored items in this collection."),
  updatedAt: opt.describe("ISO-8601 timestamp of the latest modification."),
}).describe("Knowledge Base collection metadata.");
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
const Scope = o({
  campaignIds: oss.describe("Restrict the grant to these campaign IDs."),
  runIds: oss.describe("Restrict the grant to these run IDs."),
  collectionIds: oss.describe("Restrict Knowledge Base access to these collection IDs."),
}).describe("Optional resource allowlist constraining a PolicyGrant token.");
const oScope = Scope.optional();
const gBase = {
  id: s.describe("Unique PolicyGrant identifier."),
  label: s.describe("Human-readable token or grant label."),
  principalKind: Prin.describe("Principal classification for this grant."),
  capabilities: ss.describe("Granted capability strings (for example runs:read, runs:write, *)."),
};
const Grant = o({
  ...gBase,
  scope: oScope.describe("Optional campaign, run, or collection allowlist restricting this grant."),
  grantedBy: s.describe("Principal ID that minted this grant."),
  expiresAt: opt.describe("ISO-8601 expiration timestamp, if set."),
  revoked: ob.describe("True when this grant has been revoked."),
});
export const PluginUpdateSourceSchema = e(["remote", "bundled", "local", "none"]);
export type PluginUpdateSource = z.output<typeof PluginUpdateSourceSchema>;
export const RegistrySourceSchema = e(["remote", "cache", "bundled", "offline"]);
export type RegistrySource = z.output<typeof RegistrySourceSchema>;

const Plug = o({
  name: s.describe("Unique lowercase plugin slug."),
  version: s.describe("Installed semantic version."),
  description: s.describe("Short plain-English summary of what the plugin provides."),
  enabled: b.describe("True when the plugin is currently active."),
  uiEntry: opt.describe("Control HTTP path serving the plugin's UI bundle, if any."),
  cssEntry: opt.describe("Control HTTP path serving the plugin's theme CSS, if any."),
  theme: ThemeMetaSchema.optional().describe("Theme display metadata for CSS theme plugins."),
  seededByDefault: ob.describe("True when enabled automatically in fresh workspaces."),
  core: ob.describe("True for core bundled Control plugins."),
  bundled: ob.describe("True when shipped inside the Control distribution."),
  tier: PluginTierSchema.optional().describe("License tier (oss, pro, or enterprise)."),
  bundledVersion: opt.describe("Version shipped inside the Control bundle."),
  overlayVersion: opt.describe("Installed user overlay version overriding the bundled version."),
  latestVersion: opt.describe("Latest compatible version reported by the plugin registry."),
  updateAvailable: ob.describe("True when a newer compatible version is available."),
  updateSource: PluginUpdateSourceSchema.optional().describe("Source of the available update."),
  updateSummary: opt.describe("Short release note for the available update."),
  changelogUrl: opt.describe("Public changelog URL for the plugin."),
  registrySource: RegistrySourceSchema.optional().describe("Registry feed source used."),
  minThermite: opt.describe("Minimum required Thermite semantic version."),
  compatible: ob.describe("True when compatible with the running Control version."),
  restartRecommended: ob.describe("True when restarting Control is recommended after changes."),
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
const vI = o({
  yaml: id.describe("Campaign YAML document to parse and validate."),
  repoUrl: opt.describe("Optional repository URL used to validate Git and runtime references."),
});
const vO = o({
  valid: b.describe("True when the campaign YAML passes schema and policy validation."),
  errors: ss.describe("Blocking validation errors that must be fixed before running."),
  warnings: ss.describe("Non-blocking advisory warnings about the campaign configuration."),
  modeRequirements: ModeRuntimeRequirementsSchema.optional().describe(
    "Device, wall, and runtime support rules required by the campaign mode.",
  ),
  runtimeWarnings: oss.describe("Runtime image, mount, or environment advisories."),
});
const dI = o({
  yaml: id.describe("Campaign YAML document to dry-run against current workspace state."),
  machineIds: oss.describe(
    "Optional subset of enrolled machine IDs to evaluate scheduling against.",
  ),
  repoUrl: opt.describe("Optional Git repository URL to preflight alongside the campaign."),
  gitCredentialId: opt.describe("Optional saved Git credential ID used for repository preflight."),
});
const d1 = {
  valid: b.describe("True when the campaign can be scheduled and executed."),
  mode: Mode.describe("Resolved campaign mode (hill_climb, goal, or research)."),
  planSummary: s.describe(
    "Human-readable summary of the planned execution lanes and compute match.",
  ),
  matchedMachines: ss.describe("Enrolled machine IDs eligible to execute jobs for this campaign."),
  warnings: ss.describe("Non-blocking preflight warnings."),
};
const dO = o({
  ...d1,
  errors: oss.describe("Blocking preflight errors preventing run launch."),
  willBootstrap: ob.describe(
    "True when launching this manifest will enter Teacher bootstrap before running attempts.",
  ),
  bootstrapReasons: oss.describe(
    "Plain-English reasons why this manifest triggers Teacher bootstrap.",
  ),
  modelCheck: ModelCheck.optional().describe("Resolved model provider readiness check."),
  gitCheck: GitCheckSchema.optional().describe("Repository clone and push preflight check."),
  poolCheck: PoolCheckSchema.optional().describe(
    "Resource pool slot capacity and timing guard check.",
  ),
  modeRequirements: ModeRuntimeRequirementsSchema.optional().describe(
    "Device and execution wall requirements for the campaign mode.",
  ),
  runtimeWarnings: oss.describe("Runtime container or mount warnings."),
  readiness: RuntimeReadinessSummarySchema.optional().describe(
    "Per-machine artifact and device readiness breakdown.",
  ),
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
  repoUrl: s.min(1).max(2048).describe("Git repository HTTPS, SSH, or local URL to inspect."),
  gitCredentialId: opt.describe(
    "Optional saved Git credential ID for authenticating private repos.",
  ),
  ref: s
    .max(256)
    .optional()
    .describe("Optional Git branch, tag, or commit ref (defaults to HEAD)."),
  paths: arr(inspectRepoPathS)
    .max(10)
    .optional()
    .describe("Up to 10 repo-relative file paths whose bounded text contents should be returned."),
  maxFiles: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(100)
    .describe(
      "Maximum number of file paths returned from the repository tree (1–200, default 100).",
    ),
  maxBytesPerFile: z
    .number()
    .int()
    .min(256)
    .max(16384)
    .default(8192)
    .describe("Maximum UTF-8 bytes returned per requested snippet (256–16384, default 8192)."),
});
export const CampaignInspectRepoOutputSchema = o({
  ok: b.describe("True when the repository was read successfully."),
  resolvedBranch: opt.describe("Resolved default or requested branch name."),
  commitSha: opt.describe("Resolved HEAD commit SHA inspected."),
  totalFiles: nnInt.describe("Total file count in the repository tree."),
  treeTruncated: b.describe("True when files[] was truncated to maxFiles."),
  files: ss.describe("Sorted list of repo-relative file paths."),
  snippets: arr(RepoInspectSnippetSchema).describe("Requested file content snippets."),
  warnings: ss.describe("Non-fatal inspection warnings."),
});
export const MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL = 50 as const;
export const MAX_CAMPAIGN_DRAFT_YAML_BYTES = 256 * 1024;
export const CAMPAIGN_DRAFT_ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;
export const CampaignDraftEntrySchema = e(["guided", "template_guided", "manual"]);
export const CampaignDraftStatusSchema = e(["draft", "launched"]);
export const CampaignDraftSummarySchema = o({
  draftId: s.describe("Unique campaign draft identifier."),
  name: s.describe("Draft campaign display name (may be empty before naming)."),
  mode: Mode.describe("Campaign execution mode (hill_climb, goal, or research)."),
  entry: CampaignDraftEntrySchema.describe(
    "Campaign Studio creation path (guided, template_guided, or manual).",
  ),
  templateId: s.nullable().optional().describe("Starter template slug if seeded from a template."),
  blankMode: Mode.nullable()
    .optional()
    .describe("Selected blank-canvas campaign mode when not starting from a template."),
  repoUrl: s.nullable().optional().describe("Attached Git repository URL, if any."),
  device: s
    .nullable()
    .optional()
    .describe("Target compute device kind (for example cpu, cuda, metal)."),
  guidedSessionId: s
    .nullable()
    .optional()
    .describe("Opaque linked guided assistant session identifier, if any."),
  guidedScopeId: s
    .nullable()
    .optional()
    .describe("Opaque linked guided assistant scope identifier, if any."),
  dryRunValid: b
    .nullable()
    .optional()
    .describe("Validity status from the most recent preflight dry-run, if recorded."),
  summaryNote: s
    .nullable()
    .optional()
    .describe("Short human-readable summary of the latest draft update."),
  status: CampaignDraftStatusSchema.describe("Draft lifecycle status (draft or launched)."),
  launchedRunId: s
    .nullable()
    .optional()
    .describe("Launched run ID once this draft has been launched."),
  createdAt: s.describe("ISO-8601 draft creation timestamp."),
  updatedAt: s.describe("ISO-8601 draft last-modified timestamp."),
}).describe("Summary metadata for a persisted Campaign Studio draft.");
export const CampaignDraftDetailSchema = CampaignDraftSummarySchema.extend({
  yaml: s.describe("Persisted draft campaign YAML text (up to 256 KiB UTF-8)."),
  gitCredentialId: s
    .nullable()
    .optional()
    .describe("Referenced saved Git credential ID (never raw credentials)."),
  structuredState: rec
    .nullable()
    .optional()
    .describe(
      "Non-secret Campaign Studio UI state (pools, parallelism, models, step, editor mode).",
    ),
  lastDryRun: rec
    .nullable()
    .optional()
    .describe("Most recent preflight dry-run snapshot JSON, if recorded."),
}).describe("Full persisted Campaign Studio draft record.");
export type CampaignDraftEntry = z.output<typeof CampaignDraftEntrySchema>;
export type CampaignDraftStatus = z.output<typeof CampaignDraftStatusSchema>;
export type CampaignDraftSummary = z.output<typeof CampaignDraftSummarySchema>;
export type CampaignDraftDetail = z.output<typeof CampaignDraftDetailSchema>;
const campDraftListI = o({
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL)
    .optional()
    .describe("Maximum number of drafts to return (1–50, newest first)."),
  includeLaunched: ob.describe(
    "Include previously launched drafts in the response when true (hidden by default).",
  ),
});
const campDraftListO = o({
  drafts: arr(CampaignDraftSummarySchema).describe(
    "Caller-owned Campaign Studio drafts ordered newest-first.",
  ),
});
const campDraftGetI = o({
  draftId: s
    .regex(CAMPAIGN_DRAFT_ID_RE, "Invalid campaign draft ID.")
    .describe("Unique campaign draft identifier to load."),
});
const campDraftGetO = o({
  draft: CampaignDraftDetailSchema.describe(
    "Full persisted Campaign Studio draft including YAML, structured UI state, and dry-run snapshot.",
  ),
});
export const CampaignDraftSaveInputSchema = o({
  draftId: s
    .regex(CAMPAIGN_DRAFT_ID_RE, "Invalid campaign draft ID.")
    .optional()
    .describe("Existing campaign draft ID to update, or omit to create a new draft."),
  name: s.max(200).optional().describe("Human-readable draft name (up to 200 characters)."),
  mode: Mode.optional().describe(
    "Campaign execution mode (hill_climb, goal, or research). Defaults to hill_climb on create; preserved on partial updates when omitted.",
  ),
  entry: CampaignDraftEntrySchema.optional().describe(
    "Campaign Studio entry path (guided, template_guided, or manual). Defaults to manual on create; preserved on partial updates when omitted.",
  ),
  templateId: s
    .max(128)
    .nullable()
    .optional()
    .describe("Starter template slug if seeded from a template, or null."),
  blankMode: Mode.nullable().optional().describe("Selected blank-canvas campaign mode, or null."),
  repoUrl: s
    .max(2048)
    .nullable()
    .optional()
    .describe("Attached Git repository URL without embedded credentials, or null."),
  device: s
    .max(64)
    .nullable()
    .optional()
    .describe("Target compute device kind (for example cpu, cuda, metal), or null."),
  gitCredentialId: s
    .max(128)
    .nullable()
    .optional()
    .describe("Referenced saved Git credential ID (never raw secrets), or null."),
  yaml: s
    .max(MAX_CAMPAIGN_DRAFT_YAML_BYTES)
    .refine(
      (v) => utf8.encode(v).length <= MAX_CAMPAIGN_DRAFT_YAML_BYTES,
      `Draft YAML exceeds maximum size of ${MAX_CAMPAIGN_DRAFT_YAML_BYTES} UTF-8 bytes (256 KiB).`,
    )
    .optional()
    .describe(
      "Campaign YAML draft content (up to 256 KiB UTF-8). Defaults to empty on create; preserved on partial updates when omitted.",
    ),
  structuredState: rec
    .nullable()
    .optional()
    .describe(
      "Non-secret Campaign Studio UI state (pools, parallelism, models, step, editor mode), or null.",
    ),
  guidedSessionId: s
    .max(128)
    .nullable()
    .optional()
    .describe("Opaque linked guided assistant session identifier, or null."),
  guidedScopeId: s
    .max(256)
    .nullable()
    .optional()
    .describe("Opaque linked guided assistant scope identifier, or null."),
  lastDryRun: rec
    .nullable()
    .optional()
    .describe("Most recent preflight dry-run snapshot JSON, or null."),
  dryRunValid: b
    .nullable()
    .optional()
    .describe("Validity status from the most recent preflight dry-run, or null."),
  summaryNote: s
    .max(500)
    .nullable()
    .optional()
    .describe("Short human-readable summary of the latest draft update, or null."),
  expectedUpdatedAt: s
    .max(64)
    .optional()
    .describe(
      "Optional optimistic concurrency timestamp matching the draft's current updatedAt ISO-8601 value.",
    ),
});
export type CampaignDraftSaveInput = z.input<typeof CampaignDraftSaveInputSchema>;
const campDraftSaveO = o({
  draft: CampaignDraftDetailSchema.describe("Persisted Campaign Studio draft record."),
});
const campDraftDelI = o({
  draftId: s
    .regex(CAMPAIGN_DRAFT_ID_RE, "Invalid campaign draft ID.")
    .describe("Unique campaign draft identifier to delete."),
});
const campDraftDelO = o({
  deleted: lit(true).describe("Confirmation flag (always true)."),
  draftId: s.describe("Deleted campaign draft identifier."),
});
const cI = o({
  name: id.describe("Human-readable campaign name."),
  yaml: id.describe(
    "Campaign YAML manifest defining mode, commands, metrics, goals, or research config.",
  ),
  repoUrl: opt.describe("Optional Git repository URL attached to this campaign."),
  gitCredentialId: opt.describe(
    "Optional saved Git credential ID used for cloning and champion delivery.",
  ),
  readableCollectionIds: arr(id)
    .optional()
    .describe(
      "Existing Knowledge Base collection IDs granted read access to runs of this campaign.",
    ),
  draftId: s
    .regex(CAMPAIGN_DRAFT_ID_RE, "Invalid campaign draft ID.")
    .optional()
    .describe(
      "Optional Campaign Studio draft ID to mark as launched once the campaign is created.",
    ),
});
const cO = o({
  campaignId: s.describe("Unique ID of the newly created campaign."),
  name: s.describe("Saved campaign display name."),
  mode: Mode.describe("Campaign execution mode (hill_climb, goal, or research)."),
  createdAt: s.describe("ISO-8601 creation timestamp."),
  collectionId: opt.describe(
    "Campaign-scoped Knowledge Base collection ID created for this campaign.",
  ),
});
const rlI = o({
  campaignId: opt.describe("Filter runs belonging to a specific campaign ID."),
  status: RunSt.optional().describe(
    "Filter by lifecycle status (bootstrapping, awaiting_confirmation, running, paused, completed, closed).",
  ),
  mode: Mode.optional().describe("Filter by campaign mode (hill_climb, goal, or research)."),
  q: s
    .max(200)
    .optional()
    .describe("Case-insensitive search substring matched against run and campaign names."),
  archived: ob.describe(
    "Include archived runs when true; omit or false to show active navigation runs.",
  ),
  limit: lim.describe("Maximum number of runs to return (1–200)."),
  includeCost: ob.describe(
    "Include effective model cost rollups when true (default true); pass false for fast label and navigation lookups.",
  ),
});
const rO = Run.extend({
  config: rec.describe("Effective merged run configuration map."),
  championAttemptId: opt.describe("Attempt ID of the current promoted champion."),
  infraCrashStreak: uInt.describe("Consecutive infrastructure failure count on this run."),
  lanes: arr(RunLane).optional().describe("Per-lane worker execution and WIP state."),
  directives: arr(RunDirective).optional().describe("Active steering directives on this run."),
  gitSync: o({
    attemptId: s,
    ok: b,
    ref: opt,
    prUrl: opt,
    error: opt,
    syncedAt: uInt,
  })
    .optional()
    .describe("Latest champion Git sync or pull request delivery result."),
  objective: opt.describe("Campaign objective text shown to agents."),
  scoreMinEffect: z
    .number()
    .finite()
    .optional()
    .describe("Minimum relative effect size required for promotion."),
  guards: arr(GuardMetricS).max(20).optional().describe("Active hard numeric guard constraints."),
  secondaryMetrics: arr(MetricSpecS)
    .max(20)
    .optional()
    .describe("Secondary metrics tracked per attempt."),
  goals: arr(GoalProgressSchema)
    .max(50)
    .optional()
    .describe("Current per-goal pass/fail progress in Goal mode."),
  goalFrontier: GoalFrontierSummarySchema.optional().describe(
    "Goal-mode frontier and WIP tracking summary.",
  ),
  research: ResearchProgressSchema.optional().describe(
    "Research-mode hypotheses, sources, and verified quotes.",
  ),
  campaignProgress: CampaignProgressOutSchema.optional().describe(
    "Plugin-reported campaign progress summary.",
  ),
  runtime: CampaignRuntimeSchema.optional().describe(
    "Effective container or host runtime configuration.",
  ),
  extensions: CampaignExtensionsSchema.optional().describe(
    "Effective per-plugin campaign extension overrides.",
  ),
  modeRequirements: ModeRuntimeRequirementsSchema.optional().describe(
    "Device and wall requirements for the campaign mode.",
  ),
  activeCampaignRevision: uInt.describe("Active campaign manifest revision number."),
  teacherIntervalMs: uInt.describe("Configured periodic Teacher review interval in milliseconds."),
  teacherLastStartedAt: uInt.describe(
    "Unix epoch milliseconds when the last Teacher round started.",
  ),
  teacherRun: o({
    token: s,
    startedAt: nnInt,
    leaseUntil: nnInt,
    reason: s,
  })
    .optional()
    .describe("Active in-flight Teacher round lease metadata."),
  queuedIdeasCount: uInt.describe("Count of currently queued Ideas waiting for worker lanes."),
  gitMode: RunGitModeSchema.optional().describe(
    "Resolved Git delivery mode (remote_push, internal_mirror, or internal_managed).",
  ),
  gitPreflight: GitPreflightResultSchema.optional().describe(
    "Latest Git read/push preflight check result.",
  ),
  poolUtilization: PoolUtilizationSchema.optional().describe(
    "Live worker and judge resource pool utilization.",
  ),
  researchProgressClock: ResearchProgressClockSchema.optional().describe(
    "Research-mode elapsed time and cooldown clock.",
  ),
  handoffRef: opt.describe("Path or ref to this run's emitted campaign handoff artifact."),
  parentRunId: opt.describe("Upstream run ID this run chained from."),
  workflowGroupId: opt.describe("Workflow identifier grouping chained runs."),
  researchQuestions: arr(ResearchQuestionSpecSchema)
    .max(64)
    .optional()
    .describe("Structured research questions and current evidence grades."),
  consecutiveFailedAttempts: uInt.describe(
    "Consecutive failed attempts count tracked by safety breakers.",
  ),
});
export const RunDetailSchema = rO;
const stI = o({
  campaignId: id.describe("Saved campaign ID to launch a run from."),
  live: ob.describe("Enable live streaming updates for this run."),
  resources: ResAlloc.optional().describe(
    "Override compute resource limits, pinned machine(s), or role-scoped GPU pools.",
  ),
  parallelism: RunParallelismConfigSchema.optional().describe(
    "Override worker lane count, judge concurrency, per-job demand, and submission policy.",
  ),
  models: RunModelConfigSchema.optional().describe(
    "Override default, fallback, per-role, per-lane, or advisor model routing.",
  ),
  configOverrides: rec
    .optional()
    .describe("Additional run-level configuration key/value overrides merged at launch."),
  readableCollectionIds: arr(id)
    .optional()
    .describe("Additional Knowledge Base collection IDs readable by agents in this run."),
  briefingItemIds: arr(z.number().int().positive())
    .max(50)
    .optional()
    .describe("Up to 50 Knowledge Base item IDs injected into the run's initial briefing."),
  briefingText: s
    .max(16_000)
    .optional()
    .describe(
      "Free-form operator briefing text provided to workers at run startup (up to 16,000 chars).",
    ),
  ownRunOnly: ob.describe("Restrict agent Knowledge Base reads strictly to this run's own items."),
  parentRunId: opt.describe("Optional upstream run ID this run chains from."),
  parentHandoffRef: opt.describe("Optional handoff artifact path or ref produced by parentRunId."),
  workflowGroupId: opt.describe("Optional workflow identifier grouping related chained runs."),
  requireRemotePush: ob.describe(
    "Fail preflight if the remote Git repository cannot be pushed to when champion delivery is configured.",
  ),
  draftId: s
    .regex(CAMPAIGN_DRAFT_ID_RE, "Invalid campaign draft ID.")
    .optional()
    .describe(
      "Optional Campaign Studio draft ID to link with the launched runId and mark as launched.",
    ),
});
const stO = o({
  runId: s.describe("Unique ID of the newly started run."),
  campaignId: s.describe("Parent campaign ID."),
  status: RunSt.describe("Initial run lifecycle status (running or bootstrapping)."),
  warnings: arr(s)
    .optional()
    .describe("Non-fatal configuration or briefing warnings detected at run launch."),
});
const cbI = o({
  runId: id.describe("Run ID currently in awaiting_confirmation status."),
  yaml: opt.describe("Optional edited campaign YAML replacing the Teacher-proposed draft."),
  runtime: CampaignRuntimeInputSchema.nullable()
    .optional()
    .describe(
      "Optional resolved runtime override (bootstrap cannot remain true), or null to clear.",
    ),
  patch: z
    .looseObject({
      models: RunModelConfigPatchSchema.nullable()
        .optional()
        .describe("Optional model routing patch applied on confirmation, or null to clear."),
      runtime: CampaignRuntimeInputSchema.nullable()
        .optional()
        .describe("Optional runtime configuration patch (bootstrap cannot remain true), or null."),
    })
    .optional()
    .describe("Optional config patch applied when confirming bootstrap."),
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
const cbO = o({
  runId: s.describe("Confirmed run ID."),
  status: RunSt.describe("Updated run lifecycle status."),
  yaml: opt.describe("Final confirmed campaign YAML snapshot."),
});
const rbI = o({
  runId: id.describe("Run ID currently in awaiting_confirmation or failed bootstrap state."),
  feedback: s
    .max(8_000)
    .optional()
    .describe("Operator revision notes telling the Teacher what to change in the proposal."),
  models: RunModelConfigPatchSchema.nullable()
    .optional()
    .describe("Optional model routing override for the next Teacher bootstrap attempt."),
});
const rbO = o({
  runId: s.describe("Run ID returned to bootstrapping."),
  status: RunSt.describe("Updated run lifecycle status (bootstrapping)."),
  attempt: z.number().int().positive().describe("Incremented bootstrap attempt counter."),
});
const rWhy = o({
  runId: id.describe("Unique run identifier."),
  reason: opt.describe("Optional audit reason recorded with this lifecycle transition."),
});
const rSt = o({
  runId: s.describe("Run identifier."),
  status: RunSt.describe("Updated run lifecycle status."),
});
const rCl = o({
  runId: s.describe("Closed run identifier."),
  status: lit("closed").describe('Terminal status ("closed").'),
});
const rWrapI = o({
  runId: id.describe("Research run ID."),
  mode: ResearchWrapUpModeSchema.optional().describe("drain (default) or immediate."),
  reason: opt.describe("Optional wrap-up note."),
});
const rWrapO = o({
  runId: s.describe("Research run ID."),
  status: RunSt.describe("Updated run status."),
  wrapUpRequestedAt: nnInt.describe("Wrap-up request timestamp (ms)."),
  wrapUpReason: ResearchWrapUpReasonSchema.describe("Recorded wrap-up reason."),
  mode: ResearchWrapUpModeSchema.describe("Effective drain mode."),
  alreadyRequested: b.describe("True if already requested."),
  resumedFromPause: b.describe("True if resumed from pause."),
});
const rArchI = o({ runId: id.describe("Unique run identifier.") });
const rArchO = o({
  runId: s.describe("Run identifier."),
  archived: b.describe("Whether the run is now archived."),
  archivedAt: s.nullable().describe("ISO-8601 archive timestamp, or null when unarchived."),
});
const cfI = o({
  runId: id.describe("Run ID whose live runtime configuration will be patched."),
  patch: z
    .looseObject({
      models: RunModelConfigPatchSchema.nullable()
        .optional()
        .describe("Partial model routing override, or null to reset."),
      resources: ResAlloc.nullable()
        .optional()
        .describe("Replacement compute resource allocation, or null to reset."),
      pools: arr(ResourcePoolEntrySchema)
        .min(1)
        .max(64)
        .readonly()
        .nullable()
        .optional()
        .describe("Replacement role-scoped compute pools, or null to clear."),
      parallelism: RunParallelismConfigSchema.nullable()
        .optional()
        .describe("Replacement worker/judge parallelism and demand settings, or null to reset."),
      goalWipRepairLimit: z
        .number()
        .int()
        .min(0)
        .max(100)
        .nullable()
        .optional()
        .describe(
          "Maximum consecutive WIP repair turns before shelving (0–100), or null for default.",
        ),
    })
    .describe("Live runtime configuration fields to merge into the run config."),
  applyMode: ModelApplyModeSchema.optional().describe(
    "When to apply model changes: next_attempt (default) or apply_now.",
  ),
});
const cfO = o({
  runId: s.describe("Updated run identifier."),
  config: rec.describe("Full effective run configuration after applying the patch."),
  warnings: arr(s)
    .optional()
    .describe("Non-fatal configuration warnings detected after applying the config patch."),
});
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
  name: s.trim().min(1).max(200).optional().describe("Updated campaign display name."),
  device: s
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Target compute device kind (for example cpu, cuda, metal)."),
  runtime: CampaignRuntimeInputSchema.nullable()
    .optional()
    .describe("Updated container or host runtime spec, or null to clear."),
  objective: s
    .max(16_000)
    .nullable()
    .optional()
    .describe("High-level campaign objective prompt given to agents, or null to clear."),
  editable_paths: arr(id)
    .max(200)
    .nullable()
    .optional()
    .describe("Repo-relative glob patterns workers are allowed to edit, or null to reset."),
  build: s
    .max(8_000)
    .nullable()
    .optional()
    .describe("Judge-executed build command, or null to clear."),
  run: s
    .max(8_000)
    .nullable()
    .optional()
    .describe("Judge-executed benchmark/run command, or null to clear."),
  check: s
    .max(8_000)
    .nullable()
    .optional()
    .describe("Judge-executed correctness check command, or null to clear."),
  buildWatchPaths: arr(id)
    .max(64)
    .nullable()
    .optional()
    .describe("File globs whose modification triggers rebuilding before checks, or null."),
  checkWatchPaths: arr(id)
    .max(64)
    .nullable()
    .optional()
    .describe("File globs whose modification triggers running the check command, or null."),
  score: o({
    metric: s
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe("Primary numeric metric key optimized in hill_climb mode."),
    direction: MetricDir.optional().describe(
      "Optimization direction for the primary metric (min or max).",
    ),
    minEffect: z
      .number()
      .nonnegative()
      .optional()
      .describe("Minimum relative effect size required to promote a candidate."),
    equivalenceBand: z
      .number()
      .nonnegative()
      .nullable()
      .optional()
      .describe("Noise equivalence band around the baseline score, or null to clear."),
    maxBlocks: z
      .union([z.literal(4), z.literal(6), z.literal(8)])
      .nullable()
      .optional()
      .describe("Maximum interleaved A/B+B/A confirmation blocks (4, 6, or 8), or null."),
    target: z
      .number()
      .finite()
      .nullable()
      .optional()
      .describe("Optional numeric stop target for the primary metric, or null."),
    targetOp: GuardOpS.nullable()
      .optional()
      .describe("Comparison operator applied to score.target (<, <=, >, >=, ==), or null."),
  })
    .strict()
    .optional()
    .describe("Primary score metric, statistical judging parameters, and stop target."),
  goals: arr(BootstrapGoalSpecS)
    .max(64)
    .nullable()
    .optional()
    .describe("Goal-mode verification goals list, or null to clear."),
  goalValidation: e(["affected", "all"])
    .nullable()
    .optional()
    .describe("Whether Goal mode re-runs only affected goals or all goals on each attempt."),
  globalTriggerPaths: arr(id)
    .max(64)
    .nullable()
    .optional()
    .describe("File globs that trigger re-validating every goal when modified."),
  judge: JudgeConfigSchema.nullable()
    .optional()
    .describe("Hidden judge repo/mounts and System-1 judge configuration, or null."),
  teacherIntervalMs: z
    .number()
    .int()
    .nonnegative()
    .max(7 * 86_400_000)
    .nullable()
    .optional()
    .describe("Periodic Teacher review interval in milliseconds (0 disables), or null."),
  reviewPanel: b
    .nullable()
    .optional()
    .describe("Enable multi-model review panel on judge checks, or null."),
  guards: arr(GuardMetricS)
    .max(64)
    .nullable()
    .optional()
    .describe("Hard numeric guard constraints that candidates must satisfy, or null."),
  secondaryMetrics: arr(MetricSpecS)
    .max(64)
    .nullable()
    .optional()
    .describe("Secondary metrics tracked alongside the primary metric, or null."),
  tertiaryMetrics: arr(MetricSpecS)
    .max(64)
    .nullable()
    .optional()
    .describe("Tertiary diagnostic metrics recorded per attempt, or null."),
  informationalMetrics: arr(MetricSpecS)
    .max(64)
    .nullable()
    .optional()
    .describe("Informational metrics logged without affecting promotion verdicts, or null."),
  cases: z
    .record(
      id,
      z
        .looseObject({
          hidden: ob.describe("Keep this evaluation case hidden from worker agents and planners."),
        })
        .describe("Named benchmark or test case configuration."),
    )
    .nullable()
    .optional()
    .describe("Map of named evaluation cases, or null to clear."),
  topic: s.max(2_000).nullable().optional().describe("Research-mode topic statement, or null."),
  thesis: s
    .max(4_000)
    .nullable()
    .optional()
    .describe("Research-mode thesis or central claim, or null."),
  questions: arr(z.union([id, ResearchQuestionSpecSchema]))
    .max(64)
    .nullable()
    .optional()
    .describe("Top-level research questions (strings or structured specs), or null."),
  research: ResearchConfigSchema.nullable()
    .optional()
    .describe("Research-mode pacing, grading, and output format configuration, or null."),
  seeds: arr(id)
    .max(64)
    .nullable()
    .optional()
    .describe("Initial primary-source URLs or seeds for research mode, or null."),
  maxRounds: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe("Explicit maximum research rounds cap, or null for unbounded."),
  limits: o({
    memoryMb: z
      .number()
      .positive()
      .nullable()
      .optional()
      .describe("Per-job container RAM cap in MiB, or null."),
    timeoutMs: z
      .number()
      .positive()
      .nullable()
      .optional()
      .describe("Per-job execution timeout in milliseconds, or null."),
    maxTurns: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("Explicit max worker turns budget, or null."),
    maxAttempts: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("Explicit max attempts budget, or null."),
    maxDurationMs: z
      .number()
      .positive()
      .nullable()
      .optional()
      .describe("Explicit max wall-clock duration in milliseconds, or null."),
    maxSpendUsd: z
      .number()
      .positive()
      .nullable()
      .optional()
      .describe("Explicit max LLM spend budget in USD, or null."),
    maxFailedAttempts: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("Explicit cap on failed attempts before pausing, or null."),
  })
    .strict()
    .nullable()
    .optional()
    .describe("Explicit user-configured resource, timeout, attempt, duration, and spend limits."),
  git: o({
    onChampion: e(["push", "pr", "tag", "none"])
      .optional()
      .describe(
        "Automatic delivery action when a new champion is promoted (push, pr, tag, or none).",
      ),
    branch: s
      .trim()
      .min(1)
      .max(256)
      .nullable()
      .optional()
      .describe("Target Git branch for champion delivery, or null."),
    base: s
      .trim()
      .min(1)
      .max(256)
      .nullable()
      .optional()
      .describe("Base Git branch for pull requests, or null."),
  })
    .strict()
    .optional()
    .describe("Git champion delivery settings."),
  requireRemotePush: b
    .nullable()
    .optional()
    .describe("Require remote Git push verification before starting/running, or null."),
  live: ob.describe("Enable or disable live streaming updates on the run."),
  resources: ResAlloc.nullable()
    .optional()
    .describe("Updated compute resource allocation, or null to reset."),
  parallelism: RunParallelismConfigSchema.nullable()
    .optional()
    .describe("Updated worker/judge parallelism configuration, or null to reset."),
  models: RunModelConfigPatchSchema.nullable()
    .optional()
    .describe("Updated model routing patch, or null to reset."),
  knowledge: o({
    readableCollections: arr(id)
      .max(64)
      .nullable()
      .optional()
      .describe("Knowledge Base collection IDs readable by agents, or null."),
    ownRunOnly: ob.describe("Restrict agent Knowledge Base reads to this run's own entries."),
    briefingItemIds: arr(z.number().int().positive())
      .max(50)
      .optional()
      .describe("Up to 50 Knowledge Base item IDs pinned into the run briefing."),
    briefingText: s
      .max(16_000)
      .nullable()
      .optional()
      .describe("Free-form operator briefing text (up to 16,000 chars), or null to clear."),
  })
    .strict()
    .optional()
    .describe("Run Knowledge Base visibility and briefing settings."),
  extensions: CampaignExtensionsPatchSchema.nullable()
    .optional()
    .describe("Per-plugin agent extension overrides, or null to reset."),
})
  .strict()
  .describe("Structured partial patch against a run's campaign manifest.");
export type CampaignManifestPatch = z.output<typeof CampaignManifestPatchSchema>;
export const FieldDiffSchema = o({
  field: s,
  tier: e(["runtime", "scope", "judge", "immutable"]),
  reason: s,
});
const rgcI = o({
  runId: id.describe("Unique run identifier."),
  includeHistory: ob.describe("Include past campaign manifest revisions in the response."),
});
const rgcO = o({
  runId: s.describe("Run identifier."),
  campaignId: s.describe("Parent campaign identifier."),
  campaignName: s.describe("Campaign display name."),
  mode: Mode.describe("Campaign mode (hill_climb, goal, or research)."),
  status: RunSt.describe("Current run lifecycle status."),
  repoUrl: s.nullable().describe("Configured repository URL, or null for repo-less campaigns."),
  revision: nnInt.describe("Current monotonic campaign revision number on this run."),
  judgeEpoch: z.number().int().positive().describe("Current judge comparability epoch counter."),
  judgeContractDigest: s.describe("SHA-256 digest of the active judge contract."),
  source: e(["run_snapshot", "campaign_template"]).describe(
    "Origin of the returned YAML snapshot.",
  ),
  yaml: s.describe("Active campaign YAML document."),
  yamlSha256: s.describe("SHA-256 digest of the active YAML text."),
  manifest: rec.describe("Parsed campaign manifest object."),
  mutability: CampaignMutabilityInfoSchema.describe("Tiered mutability permissions for this run."),
  epochBaseline: EpochBaselineSummarySchema.optional().describe(
    "Current judge epoch baseline measurement.",
  ),
  revisions: arr(CampaignRevisionSummarySchema)
    .optional()
    .describe("Revision audit trail when includeHistory is true."),
  runtime: CampaignRuntimeSchema.optional().describe("Effective normalized runtime spec."),
  runtimeImageDigest: opt.describe("Pinned OCI image digest resolved for this run."),
  runtimePrepare: RunRuntimePrepareStateSchema.optional().describe(
    "Latest runtime preparation status.",
  ),
  modeRequirements: ModeRuntimeRequirementsSchema.optional().describe(
    "Device and execution wall requirements for the mode.",
  ),
});
const rucI = o({
  runId: id.describe("Unique run identifier."),
  yaml: s
    .min(1)
    .max(65_536)
    .optional()
    .describe("Full replacement campaign YAML (mutually exclusive with patch)."),
  patch: CampaignManifestPatchSchema.optional().describe(
    "Structured partial campaign manifest patch (mutually exclusive with yaml).",
  ),
  expectedRevision: uInt.describe(
    "Optional optimistic concurrency check against the run's current campaign revision.",
  ),
  applyMode: ModelApplyModeSchema.optional().describe(
    "When to apply model edits: next_attempt or apply_now.",
  ),
  confirmComparabilityBreak: ob.describe(
    "Required true for judge-tier edits once attempts exist in the current judge epoch.",
  ),
  calibrateAA: ob.describe("Run A/A noise floor calibration after bumping the judge epoch."),
  resume: ob.describe("Automatically resume a paused run after applying the campaign edit."),
  resolveBlockingNeeds: ob.describe(
    "Automatically resolve open blocking Needs addressed by this edit.",
  ),
  reason: s
    .trim()
    .max(500)
    .optional()
    .describe("Short operator rationale recorded in the campaign revision history."),
  dryRun: ob.describe(
    "Preview tier classification, unified diff, and warnings without persisting changes.",
  ),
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
  runId: s.describe("Updated run identifier."),
  dryRun: b.describe("True when this call was a non-mutating preview."),
  changed: b.describe("True when at least one manifest field changed."),
  revision: nnInt.describe("New (or unchanged) campaign revision number."),
  previousRevision: nnInt.describe("Campaign revision before this edit."),
  judgeEpoch: z
    .number()
    .int()
    .positive()
    .describe("Effective judge comparability epoch after the edit."),
  previousJudgeEpoch: z.number().int().positive().describe("Judge epoch before this edit."),
  epochBumped: b.describe("True when a judge-tier edit started a new judge epoch."),
  requiresRebaseline: b.describe("True when the new judge epoch must re-measure its baseline."),
  appliedTier: CampaignEditTierSchema.describe(
    "Highest mutability tier touched (none, runtime, scope, judge, immutable).",
  ),
  changedFields: ss.describe("List of changed manifest field paths."),
  diff: arr(FieldDiffSchema).describe("Per-field tier classification and rationale."),
  unifiedDiff: s.describe("Unified diff between previous and updated campaign YAML."),
  yaml: s.describe("Resulting campaign YAML document."),
  yamlSha256: s.describe("SHA-256 digest of the resulting YAML."),
  judgeContractDigest: s.describe("SHA-256 digest of the resulting judge contract."),
  status: RunSt.describe("Current run lifecycle status."),
  resumed: b.describe("True when the run was automatically resumed."),
  resolvedNeedIds: ss.describe("Need IDs resolved automatically during this edit."),
  warnings: ss.describe("Non-blocking advisories about the edit."),
  artifactSyncPreview: arr(RunArtifactSyncPreviewSchema)
    .optional()
    .describe("Per-machine artifact download preview when runtime mounts changed."),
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
  runId: id.describe("Unique run identifier."),
  limit: lim.describe("Maximum number of attempts to return (1–200)."),
  offset: uInt.describe("Zero-based pagination offset."),
  order: e(["asc", "desc"]).optional().describe("Chronological sort order (asc or desc)."),
  status: AttemptStatusFilterSchema.optional().describe(
    "Filter by attempt status (submitted, judged, held, promoted, declined, invalidated, aborted).",
  ),
  epoch: pInt.describe("Filter attempts to a specific positive judge epoch number."),
  compact: ob.describe(
    "Omit verbose stepResults and extra metric payloads for fast table pagination when true.",
  ),
});
const alO = o({
  attempts: arr(Att).describe("Matching attempts for the run."),
  total: uInt.describe("Total matching attempts before limit and offset pagination."),
  hasMore: ob.describe("True when additional matching attempts exist after this page."),
});
const aW = o({
  runId: id.describe("Run ID owning the attempt."),
  attemptId: id.describe("Target attempt identifier."),
  reason: id.describe("Required operator explanation recorded in audit and verdict history."),
});
const rjO = o({
  attemptId: s.describe("Rejudged attempt identifier."),
  runId: s.describe("Run identifier."),
  jobId: s.describe("Queued judge measurement job identifier."),
});
const iv = o({
  attemptId: s.describe("Invalidated attempt identifier."),
  runId: s.describe("Run identifier."),
  invalidated: lit(true).describe("Confirmation flag (always true)."),
});
const pmI = o({
  runId: id.describe("Run ID owning the judged candidate attempt."),
  attemptId: id.describe(
    'Judged candidate attempt ID to approve for promotion (must have status "judged" with no open blocking Need or pending audit).',
  ),
  note: opt.describe("Optional operator note recorded with the promotion approval."),
});
const pmO = o({
  attemptId: s.describe("Promoted attempt identifier."),
  runId: s.describe("Run identifier."),
  promoted: lit(true).describe("Confirmation flag (always true)."),
});
const nlI = o({
  runId: opt.describe("Restrict Needs to a specific run ID."),
  needId: z
    .string()
    .max(512)
    .optional()
    .describe("Filter to one Need by raw ID or pasted #/plugins/inbox?item=... URL."),
  status: NeedSt.optional().describe("Filter by Need status (open or resolved)."),
  limit: lim.describe("Maximum number of needs to return (1–200)."),
  offset: uInt.describe("Zero-based pagination offset."),
});
const nlO = o({ needs: arr(Need).describe("Matching operator Needs.") });
const nrI = o({
  needId: id.describe("Unique Need identifier to resolve."),
  runId: opt.describe("Optional run ID for disambiguation or scoped token enforcement."),
  resolution: Res.describe(
    'Resolution action: for attempt holds (audit_hold, audit_timeout, approval), "approve" or "override" clears the hold (held -> judged so promotions.approve can promote it) while "decline" or "dismiss" upholds the hold and rejects the attempt (held -> declined); for pause/blocker Needs, "resume" or "override" resumes the paused scope and "dismiss" acknowledges or settles it.',
  ),
  note: opt.describe("Optional operator note explaining the resolution decision."),
});
const nrO = o({
  needId: s.describe("Resolved Need identifier."),
  resolution: Res.describe("Applied resolution action."),
  resolvedAt: s.describe("ISO-8601 resolution timestamp."),
});
const mlI = o({
  status: MachSt.optional().describe(
    "Filter machines by lifecycle status (online, draining, offline, or retired).",
  ),
});
const mlO = o({ machines: arr(Mach).describe("Matching enrolled compute machines.") });
const mId = o({ machineId: id.describe("Unique enrolled machine identifier.") });
const mWhy = o({
  machineId: id.describe("Unique enrolled machine identifier."),
  reason: opt.describe("Optional operator reason recorded in the machine audit trail."),
});
const mtI = o({
  label: id.describe("Human-readable label for the runner machine joining with this token."),
  ttlSeconds: ttl.describe("Token lifetime in seconds (60–86400)."),
});
const mtO = o({
  tokenId: s.describe("Unique identifier of the minted join token."),
  token: s.describe("Single-use join secret passed to thermite join or join.sh (shown once)."),
  expiresAt: s.describe("ISO-8601 expiration timestamp for the join token."),
  installBaseUrl: opt.describe("Resolved base URL for Thermite install scripts."),
  setupScriptUrl: opt.describe("Resolved setup.sh script URL."),
  joinScriptUrl: opt.describe("Resolved join.sh script URL for runner onboarding."),
  appTarballUrl: opt.describe("Optional air-gapped runner tarball URL when configured."),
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
  token: id.describe("Single-use join token minted by machines.token_create."),
  publicKey: id.describe("Runner Ed25519 NKey user public key authorized on NATS JetStream."),
  name: id.describe("Human-readable hostname or label for this compute runner."),
  ...wall,
  devices: devs.describe("Hardware devices (CPU, CUDA, Metal, ROCm, Vulkan) probed by the runner."),
  runnerVersion: s
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Semantic version reported by the enrolling thermite-runner daemon."),
});
const enO = o({
  machineId: s.describe("Assigned persistent machine identifier."),
  natsUrl: s.describe("Primary NATS JetStream broker URL for runner connection."),
  status: MachSt.default("online").describe("Initial enrolled machine status."),
  wsFallbackUrl: opt.describe("Optional Control WSS /nats fallback URL when TCP NATS is blocked."),
  busCaPem: opt.describe("Optional PEM-encoded CA certificate pinning the NATS TLS server."),
  recommendedArtifactPlugins: oss.describe(
    "Enabled Control artifact provider plugin slugs with runner extensions recommended for auto-enable during join.",
  ),
});
const drO = o({
  machineId: s.describe("Draining machine identifier."),
  status: lit("draining").describe('Updated machine status ("draining").'),
});
const udO = o({
  machineId: s.describe("Restored machine identifier."),
  status: e(["online", "offline"]).describe("Restored machine status based on heartbeat recency."),
});
const rtO = o({
  machineId: s.describe("Retired machine identifier."),
  status: lit("retired").describe('Terminal machine status ("retired").'),
});
const mdO = o({
  machineId: s.describe("Deleted retired machine identifier."),
  deleted: lit(true).describe("Confirmation flag (always true)."),
  deletedAt: s.describe("ISO-8601 deletion timestamp."),
});
const kcI = o({
  kind: KbKind.optional().describe("Filter by collection kind (campaign, shared, or private)."),
  campaignId: opt.describe("Filter collections linked to a specific campaign ID."),
});
const kcO = o({ collections: arr(KbCol).describe("Matching Knowledge Base collections.") });
const knI = KbCol.omit({ collectionId: true, itemCount: true, updatedAt: true }).extend({
  name: id.describe("Display name for the new Knowledge Base collection."),
});
const kcuI = o({
  collectionId: id.describe("Knowledge Base collection ID to update."),
  name: s.trim().min(1).max(200).optional().describe("Updated display name for the collection."),
  description: s
    .max(2_000)
    .nullable()
    .optional()
    .describe("Updated collection summary, or null to clear."),
  autoGrantNewCampaigns: ob.describe(
    "Automatically grant read access to newly created campaigns when true.",
  ),
});
const ktI = o({
  collectionId: id.describe("Knowledge Base collection ID to browse."),
  runId: opt.describe("Optional run ID to include virtual per-run attempt logs in the tree."),
  prefix: opt.describe("Optional POSIX folder path prefix to list beneath."),
  depth: z
    .number()
    .int()
    .min(1)
    .max(16)
    .optional()
    .describe("Maximum folder traversal depth (1–16)."),
});
const ktO = o({
  collectionId: s.describe("Browsed Knowledge Base collection ID."),
  prefix: s.describe("Normalized path prefix that was listed."),
  entries: arr(KbTreeEntrySchema).describe("Folders, documents, and virtual entries under prefix."),
});
const kbMeta = {
  collectionIds: oss.describe("Restrict search to these Knowledge Base collection IDs."),
  campaignId: opt.describe("Scope search to collections readable by this campaign ID."),
  runId: opt.describe("Scope search to collections and run-local items readable by this run ID."),
};
const ksI = o({
  query: s.default("").describe("Full-text search query string (empty string lists recent items)."),
  ...kbMeta,
  collectionKind: KbKind.optional().describe(
    "Filter results to a collection kind (campaign, shared, or private).",
  ),
  includeGranted: ob.describe("Include items from collections granted read access to the scope."),
  pathPrefix: opt.describe("Restrict hits to items whose logical path starts with this prefix."),
  includeAttemptLog: ob.describe("Include synthetic attempt-log summary entries in search hits."),
  include_transcripts: b
    .default(false)
    .describe("Include raw agent transcripts in search results (false by default)."),
  limit: kbLim.describe("Maximum number of search hits to return (1–100, default 10)."),
});
const ksO = o({
  hits: arr(KbHit).describe("Ranked Knowledge Base search matches."),
  suggestions: oss.describe("Optional query refinement suggestions."),
});
const itemMeta = {
  kind: ItemKind.describe(
    "Semantic item kind (note, lesson, plan, finding, decision, experiment, attempt, verdict, doc, source, or transcript).",
  ),
  campaignId: opt.describe("Optional campaign ID associated with this item."),
  runId: opt.describe("Optional run ID associated with this item."),
  path: s
    .max(512)
    .optional()
    .describe("Optional logical POSIX path within the collection (for example lessons/cache.md)."),
  ref: opt.describe("Optional external reference URI, commit SHA, or citation key."),
  mime: opt.describe("Optional MIME media type (for example text/markdown)."),
  expectedVersion: pInt.describe(
    "Optional expected current version number for optimistic concurrency control.",
  ),
  tags: oss.describe("Optional searchable keyword tags attached to the item."),
};
const kiI = o({
  collectionId: id.describe("Target Knowledge Base collection ID."),
  title: id.describe("Short human-readable item title."),
  content: s.describe("UTF-8 Markdown or plain-text body content of the item."),
  ...itemMeta,
});
const kiO = o({
  itemId: s.describe("Stable identifier of the created or updated KB item."),
  versionId: s.describe("Unique identifier of the appended item version."),
  collectionId: s.describe("Owning Knowledge Base collection ID."),
  path: opt.describe("Stored logical path inside the collection."),
  version: pInt.describe("Monotonic version number of the written item."),
});
const kiuI = o({
  itemId: id.describe("Knowledge Base item ID to update."),
  title: s.trim().min(1).max(400).optional().describe("Updated item title."),
  content: s.optional().describe("Updated UTF-8 text content appended as a new version."),
  path: s
    .max(512)
    .nullable()
    .optional()
    .describe("New logical POSIX path to move the item to, or null to clear."),
  kind: ItemKindBase.optional().describe("Updated semantic item kind."),
  tags: oss.describe("Replacement list of keyword tags."),
  expectedVersion: pInt.describe(
    "Optional expected current version number for optimistic concurrency control.",
  ),
});
const kiuO = o({ item: KbItemDetail.describe("Updated Knowledge Base item details.") });
const kidI = o({ itemId: id.describe("Knowledge Base item ID to permanently delete.") });
const kidO = o({
  itemId: s.describe("Deleted item identifier."),
  collectionId: s.describe("Collection that owned the deleted item."),
  deleted: lit(true).describe("Confirmation flag (always true)."),
});
export const MAX_KB_UPLOAD_BODY_BYTES = 14 * 1024 * 1024;
const kupI = o({
  collectionId: id.describe("Target Knowledge Base collection ID."),
  filename: s
    .trim()
    .min(1)
    .max(256)
    .describe("Original filename with extension (for example paper.pdf)."),
  mime: s
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional explicit MIME type of the uploaded file."),
  contentBase64: id.describe(
    "Base64-encoded raw file bytes (total request body capped at 14 MiB).",
  ),
  path: s.max(512).optional().describe("Optional logical destination path inside the collection."),
  title: s
    .trim()
    .min(1)
    .max(400)
    .optional()
    .describe("Optional display title overriding the filename."),
  kind: ItemKindBase.optional().describe(
    "Optional semantic item kind (defaults by MIME/extension).",
  ),
  tags: oss.describe("Optional searchable keyword tags attached to the uploaded item."),
  runId: opt.describe("Optional run ID associated with the uploaded document."),
});
const kupO = o({
  itemId: s.describe("Created Knowledge Base item ID."),
  versionId: s.describe("Initial item version ID."),
  collectionId: s.describe("Owning collection ID."),
  path: s.describe("Stored logical path inside the collection."),
  filename: s.describe("Sanitized uploaded filename."),
  mime: s.describe("Detected or supplied MIME type."),
  rawSha256: s.describe("Hex SHA-256 digest of the stored raw bytes."),
  sizeBytes: nnInt.describe("Raw uploaded file size in bytes."),
  extractedChars: nnInt.describe("Indexed text character count extracted from the document."),
  pages: uInt.describe("Page count when extracted from a paged document such as PDF."),
});
const kgI = o({
  itemId: id.describe("Knowledge Base item ID to fetch."),
  maxChars: z
    .number()
    .int()
    .min(200)
    .max(5_000_000)
    .optional()
    .describe("Maximum content characters returned in this slice (200–5,000,000)."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based character offset for reading long items in chunks."),
  includeVersions: ob.describe("Include historical item version snapshots in the response."),
});
const kgO = o({
  item: KbItemDetail.describe("Full Knowledge Base item record and requested content slice."),
  truncated: ob.describe("True when additional content remains beyond offset + maxChars."),
  totalChars: uInt.describe("Total character length of the full item content."),
  nextOffset: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .describe("Next character offset to request, or null if at the end."),
});
const kglI = o({
  granteeCollection: opt.describe("Filter grants received by this collection ID."),
  targetCollection: opt.describe("Filter grants pointing to this target collection ID."),
});
const kglO = o({ grants: arr(KbGrant).describe("Matching cross-collection read grants.") });
const kgcI = o({
  granteeCollection: id.describe(
    "Collection ID receiving read access (usually a campaign collection).",
  ),
  targetCollection: id.describe("Target Knowledge Base collection ID being shared read-only."),
});
const kgcO = o({ grant: KbGrant.describe("Created or existing collection read grant.") });
const kgrI = o({
  granteeCollection: id.describe("Collection ID losing read access."),
  targetCollection: id.describe("Target collection ID whose grant is revoked."),
});
const kgrO = o({
  granteeCollection: s.describe("Collection ID whose access was revoked."),
  targetCollection: s.describe("Target collection ID."),
  revoked: lit(true).describe("Confirmation flag (always true)."),
});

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
export const IdeaPayloadSchema = z
  .discriminatedUnion("mode", [
    o({
      mode: lit("goal").describe('Mode discriminator ("goal").'),
      targetGoalIds: arr(id).max(64).optional().describe("Specific goal IDs this idea targets."),
      baseAttemptId: id
        .optional()
        .describe("Optional attempt ID to branch from instead of the current frontier."),
      forceBase: ob.describe("Force branching from baseAttemptId even if a newer frontier exists."),
      filesHint: arr(id)
        .max(64)
        .optional()
        .describe("Suggested repo-relative file paths to inspect or edit."),
      strategyTag: opt.describe("Optional short tag categorizing the implementation strategy."),
    }).describe("Goal-mode idea payload."),
    o({
      mode: lit("hill_climb").describe('Mode discriminator ("hill_climb").'),
      hypothesis: s.max(2_000).optional().describe("Optimization hypothesis to test."),
      expectedDirection: MetricDir.optional().describe(
        "Expected primary metric direction (min or max).",
      ),
      baseAttemptId: id
        .optional()
        .describe("Optional attempt ID to branch from instead of the current champion."),
      filesHint: arr(id).max(64).optional().describe("Suggested repo-relative file paths to edit."),
    }).describe("Hill-climb mode idea payload."),
    o({
      mode: lit("research").describe('Mode discriminator ("research").'),
      questionId: opt.describe("Target research question ID."),
      hypothesisId: opt.describe("Target research hypothesis ID."),
      researchPath: s.max(2_000).optional().describe("Specific investigation angle or query path."),
      seedUrls: arr(id).max(32).optional().describe("Up to 32 primary-source URLs to inspect."),
      stance: IdeaResearchStanceSchema.optional().describe(
        "Investigation stance (support, refute, explore, or verify).",
      ),
    }).describe("Research-mode idea payload."),
  ])
  .describe("Mode-specific structured payload for a queued work idea.");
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
  runId: id.describe("Goal-mode run identifier."),
  attemptId: id
    .nullable()
    .describe(
      "Attempt ID to pin as the working base commit, or null to unpin and follow the frontier.",
    ),
  laneId: id
    .optional()
    .describe("Optional single worker lane ID to pin; omit to apply across all lanes."),
  reason: s
    .trim()
    .max(500)
    .optional()
    .describe("Optional operator note recorded with the frontier change."),
});
const sfO = o({
  runId: s.describe("Updated run identifier."),
  pinnedBaseAttemptId: s
    .nullable()
    .describe("Currently pinned base attempt ID, or null if unpinned."),
  frontierAttemptId: s.nullable().describe("Effective frontier attempt ID."),
  frontierGeneration: nnInt.describe("Monotonic frontier generation counter."),
  laneId: opt.describe("Lane ID affected if scoped to a single lane."),
});
const ilI = o({
  runId: id.describe("Run identifier whose Ideas Queue to list."),
  status: IdeaStatusSchema.optional().describe(
    "Filter by idea status (queued, claimed, completed, dismissed, superseded, or stalled).",
  ),
  priority: IdeaPrioritySchema.optional().describe(
    "Filter by priority level (urgent, high, normal, or low).",
  ),
  producerKind: IdeaProducerKindSchema.optional().describe(
    "Filter by originator role (owner, worker, teacher, reviewer, auditor, mcp, thermy, system).",
  ),
  targetGoalId: id.optional().describe("Filter Goal-mode ideas targeting a specific goal ID."),
  laneId: id.optional().describe("Filter ideas pinned to or claimed by a specific worker lane ID."),
  limit: lim.describe("Maximum number of ideas to return (1–200)."),
  order: e(["priority", "newest", "oldest"])
    .optional()
    .describe("Sort order (priority, newest, or oldest)."),
});
const ilO = o({
  runId: s.describe("Run identifier."),
  ideas: arr(IdeaItemSchema).describe("Matching Ideas Queue entries."),
  total: nnInt.describe("Total matching idea count."),
});
const ieI = o({
  runId: id.describe("Run identifier whose Ideas Queue will receive this idea."),
  ideaId: id.optional().describe("Optional client-supplied unique idea ID."),
  title: s.trim().min(1).max(200).describe("Concise one-line title of the work idea."),
  body: s
    .max(8_000)
    .optional()
    .describe("Optional detailed rationale, plan, or implementation notes."),
  priority: IdeaPrioritySchema.default("normal").describe(
    "Queue priority tier (urgent, high, normal, or low; default normal).",
  ),
  score: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe("Optional numeric tie-break score (0–1000) within the same priority tier."),
  laneId: id.optional().describe("Optional worker lane ID pinned to claim this idea."),
  payload: IdeaPayloadSchema.optional().describe(
    "Optional explicit mode-discriminated idea payload (otherwise derived from shorthand fields).",
  ),
  targetGoalIds: arr(id)
    .max(64)
    .optional()
    .describe("Shorthand: Goal IDs targeted by this idea (Goal mode)."),
  baseAttemptId: id
    .optional()
    .describe("Shorthand: attempt ID to branch from instead of current champion/frontier."),
  forceBase: ob.describe(
    "Shorthand: require branching from baseAttemptId even if a newer frontier exists.",
  ),
  filesHint: arr(id).max(64).optional().describe("Shorthand: suggested repo-relative file paths."),
  strategyTag: opt.describe("Shorthand: short strategy label (Goal mode)."),
  hypothesis: s
    .max(2_000)
    .optional()
    .describe("Shorthand: optimization hypothesis (Hill-climb mode)."),
  expectedDirection: MetricDir.optional().describe(
    "Shorthand: expected primary metric direction (min or max).",
  ),
  questionId: opt.describe("Shorthand: target research question ID (Research mode)."),
  hypothesisId: opt.describe("Shorthand: target research hypothesis ID (Research mode)."),
  researchPath: s
    .max(2_000)
    .optional()
    .describe("Shorthand: specific research angle (Research mode)."),
  seedUrls: arr(id)
    .max(32)
    .optional()
    .describe("Shorthand: up to 32 primary-source URLs (Research mode)."),
  stance: IdeaResearchStanceSchema.optional().describe(
    "Shorthand: research stance (support, refute, explore, or verify).",
  ),
  producerKind: IdeaProducerKindSchema.optional().describe(
    "Originating producer classification (defaults to caller role).",
  ),
  novel: ob.describe("Flag marking this idea as a novel exploratory direction."),
});
const ieO = o({
  idea: IdeaItemSchema.describe("Enqueued or deduplicated idea record."),
  deduplicated: b.describe(
    "True when an equivalent queued idea was endorsed instead of creating a duplicate.",
  ),
});
const iuI = o({
  runId: id.describe("Run identifier owning the idea."),
  ideaId: id.describe("Queued idea identifier to update."),
  title: s.trim().min(1).max(200).optional().describe("Updated concise idea title."),
  body: s.max(8_000).nullable().optional().describe("Updated detailed notes, or null to clear."),
  priority: IdeaPrioritySchema.optional().describe(
    "Updated priority tier (urgent, high, normal, or low).",
  ),
  score: z
    .number()
    .min(0)
    .max(1000)
    .nullable()
    .optional()
    .describe("Updated numeric tie-break score (0–1000), or null to clear."),
  laneId: id.nullable().optional().describe("Pin to a worker lane ID, or pass null to unpin."),
  targetGoalIds: arr(id).max(64).optional().describe("Updated target goal IDs (Goal mode)."),
  filesHint: arr(id).max(64).optional().describe("Updated suggested repo-relative file paths."),
  payload: IdeaPayloadSchema.optional().describe("Replacement mode-specific structured payload."),
});
const iuO = o({ idea: IdeaItemSchema.describe("Updated idea record.") });
const idI = o({
  runId: id.describe("Run identifier owning the idea."),
  ideaId: id.describe("Idea identifier to dismiss or supersede."),
  reason: s
    .trim()
    .min(1)
    .max(500)
    .default("dismissed")
    .describe('Reason recorded for dismissing the idea (default "dismissed").'),
  supersededByIdeaId: id
    .optional()
    .describe("Optional replacement idea ID that supersedes this one."),
});
const idO = o({ idea: IdeaItemSchema.describe("Dismissed or superseded idea record.") });
const setI = o({
  section: opt.describe(
    "Optional settings section key (for example observability, registries, theme).",
  ),
});
const upI = o({
  patch: z
    .looseObject({
      observability: ObservabilitySettingsPatchSchema.optional().describe(
        "Partial update to log retention and LLM telemetry capture settings.",
      ),
      registries: SystemRegistriesSettingsPatchSchema.optional().describe(
        "Partial update to system template/plugin/update registry URLs and offlineMode.",
      ),
    })
    .describe(
      "Partial settings object merged into workspace settings (supports section keys such as theme, observability, registries).",
    ),
});
const setO = o({ settings: rec.describe("Effective workspace settings key/value map.") });
const tlI = o({
  includeRevoked: ob.describe("Include previously revoked PolicyGrant records when true."),
});
const tlO = o({
  grants: arr(Grant).describe("Workspace PolicyGrant token records (secrets never returned)."),
});
const tOpt = {
  profile: Prof.optional().describe(
    "Named preset capability profile (viewer, operator, autonomous_delegate, or owner).",
  ),
  capabilities: arr(id)
    .optional()
    .describe("Explicit PolicyGrant capability strings (combined with or overriding profile)."),
  scope: oScope.describe(
    "Optional campaignIds, runIds, and collectionIds allowlist scoping this token.",
  ),
};
const tnI = o({
  label: id.describe(
    "Human-readable label identifying the client, user, or CI pipeline using this token.",
  ),
  principalKind: Prin.describe(
    "Token principal kind (owner_session, delegated_agent, operator_token, or ci_token).",
  ),
  ...tOpt,
  expiresAt: opt.describe("Optional ISO-8601 expiration timestamp; omit for non-expiring token."),
});
const tnO = o({
  grant: Grant.describe("Persisted PolicyGrant metadata record."),
  token: s.describe("Raw Bearer secret token (thm_tok_...); shown only once at creation time."),
});
const trI = o({ grantId: id.describe("PolicyGrant identifier to revoke immediately.") });
const trO = o({
  grantId: s.describe("Revoked PolicyGrant identifier."),
  revoked: lit(true).describe("Confirmation flag (always true)."),
});
const plI = o({
  refresh: ob.describe(
    "Bypass cached plugin registry metadata and fetch fresh update info when online.",
  ),
});
const plO = o({
  plugins: arr(Plug).describe(
    "Installed bundled and optional plugins with enablement and update state.",
  ),
  available: arr(PluginCatalogItem)
    .optional()
    .describe("Catalog plugins available to install or inspect."),
  offlineMode: ob.describe("True when Control is running in strict offline registry mode."),
  registrySource: RegistrySourceSchema.optional().describe(
    "Origin of the plugin catalog metadata.",
  ),
  checkedAt: opt.describe("ISO-8601 timestamp of the last registry check."),
  stale: ob.describe("True when cached registry metadata is past its freshness TTL."),
  warning: opt.describe("Optional non-fatal warning from registry refresh."),
});
const paI = o({
  source: s
    .min(1)
    .max(2048)
    .describe(
      "Plugin registry slug (for example knowledge-semantic), Git URL, or local package path.",
    ),
  ref: s
    .min(1)
    .max(256)
    .optional()
    .describe("Optional Git branch, tag, or commit SHA when installing from Git."),
  gitCredentialId: id
    .optional()
    .describe("Optional saved Git credential ID for private plugin repositories."),
  settings: z
    .record(s, s)
    .optional()
    .describe(
      "Optional initial string settings map (manifest secret:true keys are sealed in encrypted storage).",
    ),
});
const paO = o({
  name: s.describe("Installed plugin slug."),
  version: s.describe("Installed plugin semantic version."),
  installed: lit(true).describe("Confirmation flag (always true)."),
  commitSha: opt.describe("Resolved Git commit SHA when installed from a repository."),
  reloadedLive: ob.describe(
    "True when the plugin activated immediately without restarting Control.",
  ),
  restartRecommended: ob.describe("True when restarting Control is recommended to finish loading."),
  note: opt.describe("Optional installation or reload notice."),
});
const pseI = o({
  name: id.describe("Installed plugin slug."),
  enabled: b.describe("Desired enabled state (true to enable, false to disable)."),
});
const pseO = o({
  name: s.describe("Plugin slug."),
  enabled: b.describe("Resulting enabled state."),
});
const pluginSlug = s.regex(PLUGIN_NAME_RE, "Expected lowercase plugin slug");
const plugUpI = o({
  name: pluginSlug.describe("Installed plugin slug to upgrade."),
  version: s
    .regex(SEMVER_RE, "Expected semantic version")
    .optional()
    .describe("Optional target semantic version; omit to upgrade to latest compatible."),
  source: e(["auto", "remote", "bundled", "local"])
    .optional()
    .describe("Preferred package source (auto, remote, bundled, or local)."),
});
export const PluginUpdateOutputSchema = o({
  name: s.describe("Updated plugin slug."),
  previousVersion: opt.describe("Version installed prior to the update."),
  version: s.describe("Resulting installed semantic version."),
  updated: b.describe("True if the plugin version changed."),
  source: PluginUpdateSourceSchema.optional().describe("Source used for the update."),
  reloadedLive: b.describe("True if the updated plugin reloaded in-process."),
  restartRecommended: b.describe("True if a Control restart is recommended."),
  note: opt.describe("Optional upgrade note."),
  uiEntry: opt.describe("Updated plugin UI bundle URL, if any."),
  cssEntry: opt.describe("Updated plugin CSS entry URL, if any."),
  sha256: opt.describe("Verified SHA-256 digest of the installed package."),
});
export type PluginUpdateOutput = z.output<typeof PluginUpdateOutputSchema>;
const pdI = o({ pluginName: id.describe("Installed plugin slug to uninstall.") });
const pdO = o({
  name: s.describe("Uninstalled plugin slug."),
  uninstalled: lit(true).describe("Confirmation flag (always true)."),
});
const tmI = o({
  runId: id.describe("Active run identifier receiving terminal input."),
  laneId: opt.describe("Optional specific worker lane ID."),
  data: id.describe(
    "Raw UTF-8 terminal input text to deliver (include trailing newline if executing a command).",
  ),
});
const tmO = o({
  runId: s.describe("Target run identifier."),
  accepted: lit(true).describe("Confirmation flag (always true)."),
  delivery: e(["live", "queued"])
    .optional()
    .describe("Whether input delivered immediately or was queued."),
});
const pvLO = o({
  providers: arr(ProviderSummarySchema).describe("Connected workspace model providers."),
});
const pvMI = o({
  providerId: id.describe("Connected model provider ID."),
  refresh: ob.describe("Bypass cached model list and query the provider API live."),
});
const pvM1 = {
  providerId: s.describe("Provider identifier."),
  models: arr(ProviderModelOptionSchema).describe("Available model entries for this provider."),
  source: ModelCatalogSourceSchema.describe(
    "Origin of the returned model list (live, cache, stale, or static).",
  ),
};
const pvMO = o({
  ...pvM1,
  cachedAt: opt.describe("ISO-8601 timestamp when the model list was cached."),
  stale: ob.describe("True when returning stale cached model metadata."),
  warning: opt.describe("Optional non-fatal warning from provider model discovery."),
  authStatus: ProviderAuthStatusSchema.optional().describe(
    "Current credential authentication status.",
  ),
});
const cwNull = z.number().int().positive().nullable().optional();
const pu1 = {
  providerId: id.describe("Connected model provider ID to update."),
  name: s.trim().min(1).max(200).optional().describe("Updated display name for the provider."),
  enabled: ob.describe("Enable or disable this provider for new runs."),
};
const pu2 = {
  defaultModel: mN.describe("Default model ID for this provider, or null to clear."),
  defaultEffort: efN.describe("Default reasoning effort for this provider, or null to clear."),
  modelIds: arr(mIdStr)
    .max(200)
    .optional()
    .describe("Explicit custom allowlist of up to 200 model IDs for this provider."),
};
const pvUI = o({
  ...pu1,
  ...pu2,
  contextWindow: cwNull.describe(
    "Override context window size in tokens, or null for model default.",
  ),
  temperature: tempN.describe("Default sampling temperature (0–2), or null for provider default."),
  topP: topPN.describe("Default nucleus sampling top-p (0 < topP <= 1), or null for default."),
  setAsWorkspaceDefault: ob.describe(
    "Set this provider as the workspace default provider when true.",
  ),
}).strict();
const pvUO = o({ provider: ProviderSummarySchema.describe("Updated model provider summary.") });
const CampItem = o({
  campaignId: s.describe("Unique campaign identifier."),
  name: s.describe("Campaign display name."),
  mode: s.describe("Campaign mode (hill_climb, goal, or research)."),
  repoUrl: s.nullable().describe("Configured Git repository URL, or null."),
  yaml: s.describe("Stored campaign YAML definition."),
  createdAt: s.describe("ISO-8601 creation timestamp."),
});
const clO = o({ campaigns: arr(CampItem).describe("Saved campaign definitions.") });
const evI = o({
  runId: opt.describe("Restrict events to a specific run ID."),
  type: opt.describe("Filter by domain event type (for example run.created, attempt.judged)."),
  sinceSeq: uInt.describe(
    "Return only events with sequence number strictly greater than sinceSeq.",
  ),
  limit: z.number().finite().optional().describe("Maximum number of events to return."),
});
const EvItem = o({
  seq: z.number().describe("Monotonic global event sequence number."),
  at: z.number().describe("Event timestamp in Unix epoch milliseconds."),
  type: s.describe("Domain event type identifier."),
  runId: s.nullable().describe("Associated run ID, or null."),
  machineId: s.nullable().describe("Associated compute machine ID, or null."),
  payload: rec.describe("Structured event payload."),
});
const evO = o({ events: arr(EvItem).describe("Matching Control domain events.") });
const logsQueryI = LogsFilterBase.extend({
  order: e(["desc", "asc"]).default("desc").describe("Sort direction (desc or asc, default desc)."),
  sort: LogSortSchema.optional().describe("Sort key (time or duration)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(100)
    .describe("Maximum entries per page (1–500, default 100)."),
  cursor: s.max(256).optional().describe("Opaque pagination cursor returned by the previous page."),
  includeHistogram: b
    .default(false)
    .describe("Include bucketed log volume histogram in the response."),
  buckets: z
    .number()
    .int()
    .min(6)
    .max(60)
    .default(24)
    .describe(
      "Number of time-series histogram buckets when includeHistogram is true (6–60, default 24).",
    ),
  includeContentPreview: ob.describe("Include bounded message preview snippets for each entry."),
});
const logsQueryO = o({
  entries: arr(LogEntrySchema).describe("Matching unified log and telemetry entries."),
  nextCursor: s
    .nullable()
    .describe("Opaque cursor for fetching the next page, or null if no more rows."),
  totalMatched: nnInt.optional().describe("Optional total count of matching entries."),
  truncatedStreams: arr(
    o({
      streamId: s.describe("Truncated log stream identifier."),
      jobId: s.nullable().describe("Associated job ID, or null."),
      keptBytes: nnInt.describe("Retained bytes stored for the stream."),
      droppedBytes: nnInt.describe("Bytes dropped due to stream retention caps."),
      retainedUntilMs: z
        .number()
        .int()
        .describe("Retention expiry timestamp in Unix epoch milliseconds."),
    }),
  )
    .optional()
    .describe("Metadata for any matched job log streams that exceeded byte caps."),
  histogram: arr(HistogramBucketSchema)
    .optional()
    .describe("Time-bucketed severity counts when includeHistogram is true."),
  retentionDays: z
    .number()
    .int()
    .positive()
    .describe("Active workspace log retention period in days."),
  maxJobLogBytes: z.number().int().positive().describe("Active per-job log byte ceiling."),
  backend: e(["pg", "external"]).describe("Storage backend that served the query."),
});
const logsFacetsI = LogsFilterBase.extend({
  buckets: z
    .number()
    .int()
    .min(6)
    .max(60)
    .default(24)
    .describe("Number of time-series histogram buckets to compute (6–60, default 24)."),
  topN: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(12)
    .describe("Maximum top values returned per facet dimension (1–50, default 12)."),
});
const logsFacetsO = o({
  totalMatched: nnInt.describe("Total entries matching the filter."),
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
  }).describe("Top value counts grouped by each telemetry dimension."),
  histogram: arr(HistogramBucketSchema).describe(
    "Time-bucketed severity histogram across the window.",
  ),
});
const logsContextI = o({
  entryId: s.min(1).max(128).describe("Target log entry ID to fetch surrounding lines around."),
  before: z
    .number()
    .int()
    .min(0)
    .max(200)
    .default(20)
    .describe("Number of preceding lines to include (0–200, default 20)."),
  after: z
    .number()
    .int()
    .min(0)
    .max(200)
    .default(20)
    .describe("Number of following lines to include (0–200, default 20)."),
});
const logsContextO = o({
  targetId: s.describe("Requested target log entry ID."),
  streamId: s.nullable().describe("Owning log stream ID, or null."),
  truncated: b.describe("True if the underlying log stream was truncated."),
  droppedBytes: nnInt.describe("Bytes dropped from the underlying stream."),
  retainedUntilMs: z
    .number()
    .int()
    .nullable()
    .describe("Stream retention expiry in Unix epoch milliseconds."),
  lines: arr(
    LogEntrySchema.extend({ isTarget: b.describe("True for the requested target entry.") }),
  ).describe("Ordered context lines surrounding the target entry."),
});
const attLogsI = o({
  runId: id.describe("Run identifier owning the attempt."),
  attemptId: id.describe("Attempt identifier whose logs to inspect."),
  jobId: id.optional().describe("Restrict logs to a specific runner job ID."),
  stepId: id.optional().describe("Restrict logs to a specific build, check, or goal step ID."),
  stream: e(["stdout", "stderr"])
    .optional()
    .describe("Filter by output stream (stdout or stderr)."),
  includeAgentTrace: b
    .default(false)
    .describe("Include worker agent reasoning/tool trace lines alongside runner output."),
  tailLines: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Return only the trailing N lines (1–1000)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(200)
    .describe("Maximum log entries per page (1–500, default 200)."),
  cursor: s.max(256).optional().describe("Opaque pagination cursor returned by the previous page."),
});
const attLogsO = o({
  runId: s.describe("Run identifier."),
  attemptId: s.describe("Attempt identifier."),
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
  ).describe("Log stream summaries captured for this attempt."),
  entries: arr(LogEntrySchema).describe("Matching log lines for the attempt."),
  nextCursor: s.nullable().describe("Opaque cursor for the next page, or null."),
  retentionDays: z
    .number()
    .int()
    .positive()
    .describe("Active workspace log retention period in days."),
  maxJobLogBytes: z.number().int().positive().describe("Active per-job log byte ceiling."),
});
export const AttemptArtifactSummarySchema = o({
  name: s.describe("Artifact filename captured by the judge."),
  sha256: s.describe("Hex SHA-256 digest of the artifact bytes."),
  bytes: nnInt.describe("Artifact size in bytes."),
  mime: s.describe("Detected MIME content type."),
  createdAt: s.describe("ISO-8601 capture timestamp."),
});
export type AttemptArtifactSummary = z.output<typeof AttemptArtifactSummarySchema>;
const attArtsI = o({
  runId: id.describe("Run identifier owning the attempt."),
  attemptId: id.describe("Attempt identifier whose judge artifacts to list."),
});
const attArtsO = o({
  artifacts: arr(AttemptArtifactSummarySchema).describe("Judge-captured attempt artifacts."),
});
const attArtGetI = o({
  runId: id.describe("Run identifier owning the attempt."),
  attemptId: id.describe("Attempt identifier owning the artifact."),
  name: s
    .refine(isValidAttemptArtifactName, "Invalid attempt artifact filename.")
    .describe("Exact filename of the judge-captured artifact to download."),
});
const attArtGetO = o({
  runId: s.describe("Run identifier."),
  attemptId: s.describe("Attempt identifier."),
  name: s.describe("Artifact filename."),
  sha256: s.describe("Hex SHA-256 digest of the artifact bytes."),
  bytes: nnInt.describe("Artifact size in bytes."),
  mime: s.describe("Detected MIME content type."),
  encoding: lit("base64").describe('Payload encoding for JSON responses ("base64").'),
  contentBase64: s.describe("Base64-encoded artifact bytes."),
  createdAt: s.describe("ISO-8601 capture timestamp."),
});
const llmReqListI = o({
  runId: s.min(1).max(128).optional().describe("Filter exchanges to a specific run ID."),
  campaignId: s.min(1).max(128).optional().describe("Filter exchanges to a specific campaign ID."),
  attemptId: s.min(1).max(128).optional().describe("Filter exchanges to a specific attempt ID."),
  laneId: s.min(1).max(128).optional().describe("Filter exchanges to a specific worker lane ID."),
  role: s
    .min(1)
    .max(32)
    .optional()
    .describe("Filter by agent role (for example worker, teacher, auditor, reviewer)."),
  providerId: s.min(1).max(128).optional().describe("Filter by configured model provider ID."),
  modelId: s.min(1).max(128).optional().describe("Filter by resolved model identifier."),
  httpStatus: z
    .number()
    .int()
    .min(100)
    .max(599)
    .optional()
    .describe("Filter by exact HTTP status code returned by the provider (100–599)."),
  errorsOnly: b
    .default(false)
    .describe("Return only failed LLM requests when true (default false)."),
  fromMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Inclusive start timestamp in Unix epoch milliseconds."),
  toMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Inclusive end timestamp in Unix epoch milliseconds."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Maximum records per page (1–200, default 50)."),
  cursor: s.max(256).optional().describe("Opaque pagination cursor returned by the previous page."),
});
const llmReqListO = o({
  requests: arr(LlmRequestSummarySchema).describe(
    "Captured LLM request/response metadata records.",
  ),
  nextCursor: s.nullable().describe("Opaque pagination cursor for the next page, or null."),
  captureLlmPayloads: LlmPayloadCaptureModeSchema.describe(
    "Active workspace LLM payload capture mode.",
  ),
  maxLlmPayloadBytes: z.number().int().positive().describe("Active per-payload capture byte cap."),
});
const llmReqGetI = o({
  requestId: s.min(1).max(128).describe("Captured LLM request identifier."),
});
const llmReqGetO = LlmRequestSummarySchema.extend({
  requestBody: rec.nullable().describe("Scrubbed request payload JSON, or null if metadata_only."),
  responseBody: rec
    .nullable()
    .describe("Scrubbed response payload JSON, or null if metadata_only."),
  retainedUntilMs: z
    .number()
    .int()
    .describe("Payload retention expiry timestamp in Unix epoch milliseconds."),
});
const expViewsListI = o({
  runId: s
    .min(1)
    .max(128)
    .optional()
    .describe("Filter saved views applicable to a specific run ID."),
  campaignId: s
    .min(1)
    .max(128)
    .optional()
    .describe("Filter saved views applicable to a specific campaign ID."),
});
const expViewsListO = o({
  views: arr(ExplorerViewSchema).describe("Built-in and user-saved Explorer views."),
});
const expViewsSaveI = ExplorerViewSaveInputSchema;
const expViewsSaveO = o({
  view: ExplorerViewSchema.describe("Created or updated Explorer saved view."),
});
const expViewsDeleteI = o({
  viewId: s.regex(EXPLORER_VIEW_ID_RE).describe("Saved Explorer view identifier to delete."),
});
const expViewsDeleteO = o({
  viewId: s.describe("Deleted Explorer view identifier."),
  deleted: lit(true).describe("Confirmation flag (always true)."),
});
const adI = o({
  runId: id.describe("Run identifier owning the attempt."),
  attemptId: id.describe("Attempt identifier whose unified Git diff to inspect."),
  compareTo: e(["parent", "epoch_base"])
    .optional()
    .describe("Diff base commit: immediate parent attempt (default) or current judge epoch_base."),
});
const adO = o({
  attemptId: s.describe("Inspected attempt identifier."),
  runId: s.describe("Run identifier."),
  commitRef: s.describe("Git commit ref of the attempt."),
  parentRef: s.nullable().describe("Git commit ref compared against, or null."),
  parentCommitRef: s
    .nullable()
    .optional()
    .describe("Resolved full SHA of the comparison base commit."),
  files: ss.describe("List of changed repo-relative file paths."),
  diffText: s.describe("Unified Git diff text."),
});
const DirAct = e(["add", "remove"]);
const DirKind = e(["avoid", "focus", "constraint"]);
const dmI = o({
  runId: id.describe("Run identifier whose steering directives to mutate."),
  action: DirAct.describe('Mutation action: "add" a new directive or "remove" an existing one.'),
  kind: DirKind.optional().describe(
    'Directive type ("avoid", "focus", or "constraint"); required when action is "add".',
  ),
  instruction: s
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe('Natural-language steering rule (1–2000 chars); required when action is "add".'),
  laneId: s
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional worker lane ID to scope the directive to."),
  pathPattern: s
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe("Optional repo-relative glob pattern the directive applies to."),
  condition: s
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe("Optional situational condition describing when the directive triggers."),
  directiveId: s
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Existing directive ID to dismiss; required when action is "remove".'),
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
const dmO = o({
  runId: s.describe("Run identifier."),
  directives: arr(RunDirective).describe("Active steering directives remaining on the run."),
});
export const LaneResetModeSchema = e(["fresh_session", "discard_wip", "pause", "resume"]);
const LaneStatusOutSchema = e(["active", "paused"]);
const rrlI = o({
  runId: id.describe("Target Goal or Hill-Climb run ID."),
  laneId: id.describe('Worker lane ID ("lane-1") or "all".'),
  mode: LaneResetModeSchema.optional().describe("Reset mode (default: fresh_session)."),
  note: s.trim().min(1).max(2_000).optional().describe("1-turn note for next session (no pause)."),
  reason: s.trim().max(500).optional().describe("Operator reason for audit trail."),
  idempotencyKey: s.trim().min(1).max(128).optional().describe("Idempotency key for safe retries."),
}).superRefine((v, ctx) => {
  if (v.mode === "pause" && v.note !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["note"],
      message: 'Cannot provide "note" when mode is "pause".',
    });
  }
});
const rrlLaneO = o({
  laneId: s.describe("Target worker lane ID."),
  status: LaneStatusOutSchema.describe("Lane status after reset (active or paused)."),
  pauseReason: s.nullable().optional().describe("Active pause reason if paused, or null."),
  previousSessionGen: nnInt.describe("Worker session generation prior to reset."),
  sessionGen: nnInt.describe("Worker session generation after reset."),
  abortedInFlightTurn: b.describe("True when an in-flight worker turn was aborted."),
  discardedWip: b.describe("True when WIP edits were shelved and cleared."),
  queuedNote: b.describe("True when a steering note was queued for the next turn."),
  skippedReason: s
    .nullable()
    .optional()
    .describe("Skip reason when targeting all lanes (for example need_paused)."),
});
const rrlO = o({
  runId: s.describe("Target run identifier."),
  mode: LaneResetModeSchema.describe("Applied lane reset mode."),
  lanes: arr(rrlLaneO).describe("Per-lane reset outcomes."),
});
const rttI = o({
  runId: id.describe("Running campaign run ID to trigger a Teacher round on."),
  topic: s
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Optional specific question or focus topic for the Teacher review."),
  laneId: s
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional specific worker lane ID to focus the Teacher on."),
});
const rttO = o({
  triggered: b.describe("True when a Teacher round was queued or started."),
  runId: s.describe("Target run identifier."),
  reason: opt.describe("Explanation if a Teacher round was skipped or coalesced."),
  token: opt.describe("Lease token for the active Teacher round."),
});
const blO = o({
  runId: s.describe("Bootstrapping run identifier."),
  entries: arr(rec).describe("Buffered live Teacher bootstrap progress entries."),
});
const rvO = o({
  queued: lit(true).describe("Confirmation flag (always true)."),
  machineId: s.describe("Machine queued for wall self-test reverification."),
});
const prcI = o({
  machineId: id.describe("Enrolled compute machine ID whose runtime cache to prune."),
  maxCacheGb: z
    .number()
    .nonnegative()
    .max(10_000)
    .optional()
    .describe("Target maximum retained cache size in GiB."),
  all: ob.describe("Prune all unused cached images, artifacts, or build caches when true."),
  scope: RuntimeCachePruneScopeSchema.optional().describe(
    "Cache subsystem to prune (images, artifacts, build_cache, or all).",
  ),
});
const prcO = o({
  queued: lit(true).describe("Confirmation flag (always true)."),
  machineId: s.describe("Target machine identifier."),
  jobId: opt.describe("Queued runner maintenance job ID."),
});
const masI = o({
  machineId: id.describe("Enrolled compute machine ID to configure."),
  artifactStorage: ArtifactStorageTargetSchema.describe(
    "Target artifact storage backend (container_volume or runner_host).",
  ),
});
const masO = o({
  machineId: s.describe("Configured machine identifier."),
  artifactStorage: ArtifactStorageTargetSchema.describe("Active artifact storage target."),
  previousStorage: ArtifactStorageTargetSchema.optional().describe(
    "Prior artifact storage target.",
  ),
  updatedAt: s.describe("ISO-8601 update timestamp."),
});
const mapI = o({
  machineId: id.describe("Enrolled compute machine ID to configure."),
  artifactPlugins: arr(s.regex(PLUGIN_NAME_RE, "Invalid artifact plugin slug."))
    .max(16)
    .describe("Artifact provider plugin slugs to enable on the runner (replaces active list)."),
});
const mapO = o({
  machineId: s.describe("Configured machine identifier."),
  artifactPlugins: ss.describe("Active runner-side artifact provider plugin slugs."),
  previousArtifactPlugins: oss.describe(
    "Prior enabled runner-side artifact provider plugin slugs.",
  ),
  availableArtifactProviders: oss.describe(
    "Runner-installed artifact provider plugin slugs available on disk.",
  ),
  updatedAt: s.describe("ISO-8601 update timestamp."),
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
const pvCatO = o({
  providers: arr(ProvCatEntry).describe("Bundled model provider catalog definitions."),
});
const LocalHostWallModeS = e(["host", "container"]);
const LocalHostContainerEngineS = e(["docker", "podman"]);
const LocalHostInfoS = o({
  hostname: s.describe("Detected local host hostname."),
  platform: s.describe("Detected local host operating system platform."),
  arch: s.describe("Detected local host CPU architecture."),
  wallMode: LocalHostWallModeS.describe("Default execution wall mode for this local host."),
  containerEngine: LocalHostContainerEngineS.nullable()
    .optional()
    .describe("Detected local container engine (docker or podman), or null when unavailable."),
  machineId: s
    .max(128)
    .optional()
    .describe("Enrolled local runner machine ID recorded in local-host metadata, if any."),
  detectedAt: opt.describe("ISO-8601 timestamp when host hardware was detected."),
  devices: devs.describe("Detected local host compute devices."),
});
const LocalHostMachS = o({
  ...mBase,
  transport: s.max(64).optional(),
  runnerVersion: s.max(64).optional(),
});
const lhGetO = o({
  available: b.describe(
    "True when local host runner management is available on this Control node.",
  ),
  canConfigure: b.describe("True when the caller can configure or enroll the local host runner."),
  host: LocalHostInfoS.optional().describe(
    "Detected local host OS, architecture, wall mode, and devices.",
  ),
  machine: LocalHostMachS.nullable().describe("Currently enrolled local machine record, or null."),
  allowedDevices: ss
    .nullable()
    .describe("Explicit allowed device IDs on the local host, or null for all."),
});
const LH_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LH_DEV_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const lhCfgI = o({
  name: s
    .regex(LH_NAME_RE)
    .optional()
    .describe("Optional machine display name for the local host runner (1–64 chars)."),
  devices: arr(s.regex(LH_DEV_RE))
    .nullable()
    .optional()
    .describe("Explicit list of allowed local device IDs, or null to allow all detected devices."),
  wall: LocalHostWallModeS.optional().describe(
    "Execution wall mode for the local runner (host or container).",
  ),
});
const lhCfgO = o({
  queued: lit(true).describe("Confirmation flag (always true)."),
  requestId: s.describe("Queued local runner configuration request ID."),
  devices: ss.nullable().describe("Requested allowed device ID list, or null for all."),
});
const smO = o({
  name: s.describe("Sample campaign name."),
  yaml: s.describe("Bundled starter campaign YAML document."),
});
export const TemplateSourceSchema = e(["remote", "cache", "bundled"]);
export type TemplateSource = z.output<typeof TemplateSourceSchema>;
const tplId = s.regex(TEMPLATE_ID_RE, "Expected lowercase template slug");
const tplSha256 = s.regex(SHA256_HEX_RE, "Expected 64-character lowercase hex SHA-256 digest");
export const TemplateSummarySchema = o({
  id: tplId.describe("Unique lowercase kebab-case template slug."),
  name: id.describe("Human-readable template title."),
  mode: Mode.describe("Campaign execution mode (hill_climb, goal, or research)."),
  categories: arr(id).describe("Template directory categories."),
  tags: arr(id).describe("Searchable technology and domain tags."),
  summary: id.describe("Short plain-English description of the template."),
  yamlUrl: id.describe("Canonical URL to the template thermite.yaml."),
  sha256: tplSha256.describe("Verified 64-char hex SHA-256 digest of the template YAML."),
  device: opt.describe("Target hardware device kind (for example cpu, cuda)."),
});
export type TemplateSummary = z.output<typeof TemplateSummarySchema>;
export const TemplateDetailSchema = TemplateSummarySchema.extend({
  yaml: id.describe("Full verified starter campaign YAML content."),
  source: TemplateSourceSchema.describe("Origin of the returned YAML (remote, cache, or bundled)."),
  offlineMode: b.describe("True when Control is running in offline registry mode."),
  stale: ob.describe("True when cached template metadata is past its TTL."),
  cachedAt: opt.describe("ISO-8601 timestamp when the template was cached."),
  warning: opt.describe("Optional non-fatal warning from template fetch."),
});
export type TemplateDetail = z.output<typeof TemplateDetailSchema>;
const tplListI = o({
  category: s.trim().max(64).optional().describe("Filter templates by category slug."),
  mode: Mode.optional().describe(
    "Filter templates by campaign mode (hill_climb, goal, or research).",
  ),
  q: s
    .trim()
    .max(200)
    .optional()
    .describe("Case-insensitive search substring matched against title, summary, and tags."),
  refresh: ob.describe("Bypass cached template registry and fetch fresh entries when online."),
});
const tplListO = o({
  templates: arr(TemplateSummarySchema).describe("Matching curated starter campaign templates."),
  categories: ss.describe("Available template category slugs."),
  source: TemplateSourceSchema.describe("Origin of the returned template catalog."),
  offlineMode: b.describe("True when Control is operating in offline registry mode."),
  stale: ob.describe("True when cached catalog metadata is stale."),
  cachedAt: opt.describe("ISO-8601 timestamp of last catalog cache write."),
  warning: opt.describe("Optional non-fatal warning from registry refresh."),
});
const tplGetI = o({
  templateId: tplId.describe("Lowercase template slug to fetch (for example matmul-cpu)."),
  refresh: ob.describe("Bypass cached template YAML and fetch fresh content when online."),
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
  refresh: ob.describe(
    "Bypass cached release and plugin feeds and check upstream registries live.",
  ),
});
export const SystemUpdatesOutputSchema = o({
  offlineMode: b.describe("True when Control is operating in offline registry mode."),
  control: SystemControlUpdateSchema.describe("Control release version and upgrade availability."),
  runners: arr(SystemRunnerUpdateSchema).describe(
    "Per-machine runner daemon version drift status.",
  ),
  plugins: z
    .record(s, SystemPluginUpdateEntrySchema)
    .describe("Per-plugin update availability keyed by plugin slug."),
  upgradeCommand: s.describe("Recommended shell command for upgrading hardware runners."),
  controlUpgradeCommand: opt.describe(
    "Recommended shell command for upgrading host-installed Control.",
  ),
  offlineUpgradeHint: opt.describe("Guidance for upgrading when offlineMode is enabled."),
  checkedAt: opt.describe("ISO-8601 timestamp of the latest update check."),
  stale: ob.describe("True when cached update metadata is past its freshness TTL."),
  warning: opt.describe("Optional non-fatal warning from upstream registry check."),
});
export type SystemUpdatesOutput = z.output<typeof SystemUpdatesOutputSchema>;

type Cap = Exclude<CoreCapability, "*">;
type Spec = `${HttpMethod} /${string}|${Cap}|${string}`;
type HttpExtra = Partial<Pick<ActionDef["http"], "status" | "cacheControl" | "maxBodyBytes">>;
type Extra = Pick<
  ActionDef,
  "description" | "idempotent" | "mcp" | "cli" | "deferScopeToHandler" | "extractScope"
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
    description?: string,
  ): ActionDef<N, I, O> => {
    const [route, capability, summary] = spec.split("|") as [string, Cap, string];
    const sp = route.indexOf(" ");
    const { http: httpExtra, description: extraDesc, ...restExtra } = extra ?? {};
    const http = {
      method: route.slice(0, sp) as HttpMethod,
      path: `/v1${route.slice(sp + 1)}`,
      ...httpExtra,
    };
    const resolvedDesc = description ?? extraDesc;
    const base = {
      name,
      summary,
      ...(resolvedDesc ? { description: resolvedDesc } : {}),
      capability,
      http,
      input,
      output,
      extractScope: autoScope,
    };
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
  roScoped(
    "campaigns.list",
    "GET /campaigns|runs:read|List stored campaigns.",
    o({
      includeYaml: ob.describe(
        "Include stored campaign YAML definitions when true (default true); pass false for lightweight metadata listings.",
      ),
    }),
    clO,
  ),
  ro(
    "campaigns.validate",
    "POST /campaigns/validate|runs:read|Validate campaign yaml.",
    vI,
    vO,
    "Parses and validates a campaign YAML string without saving it or touching runners, returning structural errors, warnings, and mode runtime requirements.",
  ),
  ro(
    "campaigns.dry_run",
    "POST /campaigns/dry-run|runs:read|Dry-run campaign plan.",
    dI,
    dO,
    "Simulates scheduling a campaign YAML against enrolled machines, model defaults, Git credentials, and runtime artifacts without creating a campaign or launching a run.",
  ),
  ro(
    "campaigns.inspect_repo",
    "POST /campaigns/inspect-repo|runs:read|Inspect repository file tree and text snippets read-only.",
    CampaignInspectRepoInputSchema,
    CampaignInspectRepoOutputSchema,
    "Reads a Git repository tree and bounded text snippets read-only using an optional saved Git credential.",
  ),
  act(
    "campaigns.create",
    "POST /campaigns|runs:write|Create a campaign.",
    cI,
    cO,
    "Saves a named campaign YAML definition with optional repository and Knowledge Base bindings. Does not start execution; call runs.start with the returned campaignId to launch a run.",
  ),
  roNoStore(
    "campaigns.drafts_list",
    "GET /campaigns/drafts|runs:read|List saved Campaign Studio drafts.",
    campDraftListI,
    campDraftListO,
    "Lists persisted Campaign Studio drafts owned by the caller principal, ordered newest-first. Previously launched drafts are omitted unless includeLaunched is true.",
  ),
  roNoStore(
    "campaigns.drafts_get",
    "GET /campaigns/drafts/:draftId|runs:read|Get a saved Campaign Studio draft.",
    campDraftGetI,
    campDraftGetO,
    "Loads a single caller-owned Campaign Studio draft by draftId, including full YAML, non-secret structured UI state, linked guided session IDs, and launchedRunId if already launched.",
  ),
  idemNoStore(
    "campaigns.drafts_save",
    "POST /campaigns/drafts|runs:write|Create or update a Campaign Studio draft.",
    CampaignDraftSaveInputSchema,
    campDraftSaveO,
    "Creates or updates a caller-owned Campaign Studio draft (up to 50 active drafts per principal and 256 KiB YAML), supporting optimistic concurrency via expectedUpdatedAt without storing raw secrets.",
  ),
  mk({
    idempotent: true,
    mcp: { destructive: true },
    http: { cacheControl: "no-store" },
  })(
    "campaigns.drafts_delete",
    "DELETE /campaigns/drafts/:draftId|runs:write|Delete a saved Campaign Studio draft.",
    campDraftDelI,
    campDraftDelO,
    "Deletes a caller-owned Campaign Studio draft without deleting any linked assistant chat history.",
  ),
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
    "Queries persisted telemetry across attempt logs, LLM exchanges, agent traces, prepare logs, domain events, and system logs with structured filters, Explorer syntax, optional histograms, and cursor pagination.",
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
  roScoped(
    "runs.list",
    "GET /runs|runs:read|List campaign runs.",
    rlI,
    o({ runs: arr(Run).describe("Matching campaign runs.") }),
  ),
  roScoped(
    "runs.get",
    "GET /runs/:runId|runs:read|Get run details and config.",
    o({
      runId: id.describe("Unique run identifier."),
      view: e(["summary", "full"])
        .optional()
        .describe(
          "Response detail level: full (default) or summary (omits heavy briefing and inline Dockerfile blobs).",
        ),
    }),
    rO,
  ),
  act(
    "runs.start",
    `POST ${CP}/runs|runs:write|Start a campaign run.`,
    stI,
    stO,
    "Launches a new run from a saved campaignId with optional overrides for compute resources, worker/judge parallelism, model routing, and briefing context. Bootstrap-enabled runs pause in awaiting_confirmation until confirmed via runs.confirm_bootstrap.",
  ),
  idem(
    "runs.pause",
    "POST /runs/:runId/pause|runs:write|Pause an active run.",
    rWhy,
    rSt,
    "Pauses dispatching new worker turns and jobs while preserving state, frontier, and queued ideas. Call runs.resume to continue.",
  ),
  idem(
    "runs.resume",
    "POST /runs/:runId/resume|runs:write|Resume a paused run.",
    rWhy,
    rSt,
    "Resumes a paused run so worker lanes and judges continue from the last persisted state and frontier.",
  ),
  idem(
    "runs.wrap_up",
    "POST /runs/:runId/wrap-up|runs:write|Wrap up a Research run and synthesize.",
    rWrapI,
    rWrapO,
    "Stops new rounds on an active or paused Research run and runs final synthesis (drain or immediate).",
  ),
  ds(
    "runs.close",
    "POST /runs/:runId/close|runs:close|Permanently close a run.",
    rWhy,
    rCl,
    "Permanently terminates a run, cancels active jobs, and blocks future turns or resumes while keeping recorded attempts, diffs, logs, and knowledge items readable.",
  ),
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
  idem(
    "runs.update_config",
    "PATCH /runs/:runId/config|runs:write|Patch run config.",
    cfI,
    cfO,
    "Applies a live runtime patch to models, compute resources, resource pools, parallelism, or WIP repair limits without bumping judgeEpoch. Use applyMode to apply model changes on the next attempt or immediately.",
  ),
  roNoStoreScoped(
    "runs.get_campaign",
    "GET /runs/:runId/campaign|runs:read|Inspect run campaign manifest, mutability, and history.",
    rgcI,
    rgcO,
    "Returns the active campaign YAML snapshot, parsed manifest, tiered mutability flags (runtime, scope, judge, immutable), current judge epoch baseline, and optional revision history.",
  ),
  idem(
    "runs.update_campaign",
    "PATCH /runs/:runId/campaign|runs:write|Edit a run campaign manifest in place with tiered mutability.",
    rucI,
    rucO,
    "Updates a run's campaign manifest using either a full YAML document or a structured patch (mutually exclusive). Judge-tier edits bump judgeEpoch and require confirmComparabilityBreak=true once attempts exist in the current epoch; set dryRun=true to preview tier classification and unified diff.",
  ),
  act(
    "runs.directives_mutate",
    "POST /runs/:runId/directives|runs:write|Add or dismiss scoped steering directives on a run.",
    dmI,
    dmO,
    "Adds a steering directive (avoid, focus, or constraint) scoped to the run, a lane, or a path pattern, or removes an existing directive by directiveId.",
  ),
  idem(
    "runs.set_frontier",
    "POST /runs/:runId/frontier|runs:write|Pin, advance, or revert the Goal working base without terminating the run.",
    sfI,
    sfO,
    "Pins the Goal-mode working base commit to a specific attemptId (or clears the pin with null) across all lanes or a single laneId without discarding recorded history.",
  ),
  idem(
    "runs.trigger_teacher",
    "POST /runs/:runId/trigger-teacher|runs:write|Trigger an on-demand Teacher research and review round on a run.",
    rttI,
    rttO,
    "Queues an immediate out-of-band Teacher review round on an active run, optionally focused on a specific topic or laneId.",
  ),
  idem(
    "runs.reset_lane",
    "POST /runs/:runId/lanes/:laneId/reset|runs:write|Reset, discard WIP, pause, or resume a worker lane.",
    rrlI,
    rrlO,
    "Rotates sessionGen (preserving or shelving WIP) or pauses/resumes a Goal or Hill-Climb lane (or all). Never bypasses open Needs or interrupts Judge jobs.",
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
    "Adds a prioritized work item to the run's Ideas Queue, deduplicating equivalent pending ideas and optionally pinning a lane, base attempt, or target goals.",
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
    "Approves the Teacher-proposed campaign YAML and resolved runtime (with optional edits) to move a run from awaiting_confirmation to running. Runtime bootstrap must be resolved.",
  ),
  act(
    "runs.retry_bootstrap",
    "POST /runs/:runId/bootstrap/retry|runs:write|Ask Teacher to revise the bootstrap config.",
    rbI,
    rbO,
    "Returns an awaiting_confirmation run to bootstrapping so the Teacher revises its proposed YAML using optional operator feedback and model overrides.",
  ),
  roNoStore(
    "runs.bootstrap_log",
    "GET /runs/:runId/bootstrap/log|runs:read|Fetch buffered Teacher bootstrap live log entries.",
    o({ runId: id.describe("Unique run identifier.") }),
    blO,
  ),
  roScoped("attempts.list", "GET /runs/:runId/attempts|runs:read|List run attempts.", alI, alO),
  roScoped(
    "attempts.diff",
    `GET ${AP}/diff|runs:read|Inspect unified git diff for an attempt.`,
    adI,
    adO,
    "Returns the unified Git diff and changed file list for an attempt compared against its parent commit (default) or the current judge epoch baseline.",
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
    "Reads durable runner stdout, stderr, and optional agent-trace lines for an attempt, filterable by jobId, stepId, or stream with cursor pagination.",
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
  act(
    "attempts.rejudge",
    `POST ${AP}/rejudge|attempts:rejudge|Rejudge an attempt.`,
    aW,
    rjO,
    "Queues a fresh independent judge measurement job for an existing attempt commit without re-running the worker, recording the operator reason in audit and attempt history.",
  ),
  ds(
    "attempts.invalidate",
    `POST ${AP}/invalidate|attempts:invalidate|Invalidate verdict.`,
    aW,
    iv,
    "Marks an attempt's verdict invalid (for example after detecting corrupted measurements or hardware faults) and propagates invalidation downstream without deleting the commit or logs.",
  ),
  act(
    "promotions.approve",
    `POST ${AP}/promote|promotions:approve|Approve promotion.`,
    pmI,
    pmO,
    'Promotes a judged candidate attempt (status "judged" with no open blocking Need or pending audit) to run champion and triggers configured champion delivery (such as Git push, pull request, or tag). For held attempts (such as audit_hold, audit_timeout, or approval), call needs.resolve with resolution "approve" or "override" (needs:resolve) first to move held -> judged, then call promotions.approve (promotions:approve).',
  ),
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
    'Resolves an open operator Need (such as audit_hold, audit_timeout, approval, build_loop, worker_blocked, or research_question_proposal). For attempt holds (audit_hold, audit_timeout, approval), "approve" and "override" clear the hold and move the attempt from held -> judged (ready for a subsequent promotions.approve call), whereas "decline" and "dismiss" uphold the hold and move the attempt to declined.',
  ),
  roScoped("machines.list", "GET /machines|compute:read|List enrolled machines.", mlI, mlO),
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
  roScoped("machines.get", `GET ${MP}|compute:read|Get machine details.`, mId, Mach),
  tok(
    "machines.token_create",
    "POST /machines/tokens|compute:manage|Mint join token.",
    mtI,
    mtO,
    "Mints a short-lived single-use runner join token (TTL 60–86400s) and returns resolved setup.sh/join.sh URLs for enrolling a remote hardware runner.",
  ),
  act(
    "machines.enroll",
    "POST /machines/enroll|compute:manage|Enroll machine runner.",
    enI,
    enO,
    "Exchanges a single-use join token and runner Ed25519 NKey public key for a registered machineId, NATS JetStream URL, optional WSS fallback URL, and bus CA certificate.",
  ),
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
  mk({
    idempotent: true,
    http: { cacheControl: "no-store" },
    cli: { path: "thermite machines set-artifact-plugins" },
  })(
    "machines.set_artifact_plugins",
    `PATCH ${MP}/artifact-plugins|compute:manage|Configure enabled runner-side artifact provider plugins on a machine.`,
    mapI,
    mapO,
    "Replaces the enabled runner-side artifact provider plugins live over NATS without restarting thermite-runner. Loads strictly from plugins already installed on the runner disk and persists to runner.json.",
  ),
  idem(
    "machines.drain",
    `POST ${MP}/drain|compute:manage|Drain compute machine.`,
    mWhy,
    drO,
    "Marks an enrolled machine as draining so no new jobs are dispatched to it while in-flight jobs finish.",
  ),
  idem(
    "machines.undrain",
    `POST ${MP}/undrain|compute:manage|Restore a draining compute machine to online or offline without clearing degraded state.`,
    mWhy,
    udO,
  ),
  ds(
    "machines.retire",
    `POST ${MP}/retire|compute:manage|Retire compute machine.`,
    mWhy,
    rtO,
    "Permanently retires a machine from the compute pool and revokes its NATS runner credentials.",
  ),
  mk({ mcp: { destructive: true } })(
    "machines.delete",
    `DELETE ${MP}|compute:manage|Permanently delete a retired compute machine.`,
    mWhy,
    mdO,
    "Permanently removes a retired machine record from the compute pool while preserving historical runs, attempts, events, logs, and telemetry.",
  ),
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
  kbRo(
    "kb.search",
    "POST /kb/search|kb:read|Search knowledge collections.",
    ksI,
    ksO,
    "Runs PostgreSQL full-text search (plus any enabled semantic search plugins) across accessible Knowledge Base collections; raw transcripts stay excluded unless include_transcripts=true.",
  ),
  kbIdem(
    "kb.item_write",
    `POST ${KP}/items|kb:write|Write knowledge item.`,
    kiI,
    kiO,
    "Creates a Knowledge Base item or appends a new version in the target collection, supporting optimistic concurrency via expectedVersion.",
  ),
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
    "Uploads a base64-encoded binary or text document (such as Markdown, text, or PDF when an ingest plugin is enabled) into a Knowledge Base collection up to the 14 MiB body cap.",
  ),
  kbRo("kb.grants_list", "GET /kb/grants|kb:read|List knowledge collection grants.", kglI, kglO),
  kbIdem("kb.grant_create", "POST /kb/grants|kb:write|Grant collection read access.", kgcI, kgcO),
  kbDs("kb.grant_revoke", "DELETE /kb/grants|kb:write|Revoke collection read access.", kgrI, kgrO),
  ro("settings.get", "GET /settings|settings:read|Read control settings.", setI, setO),
  idem(
    "settings.update",
    "PATCH /settings|settings:write|Update control settings.",
    upI,
    setO,
    "Applies a partial patch to workspace settings such as observability retention limits, system registry URLs and offlineMode, or theme preferences.",
  ),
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
    "Updates non-secret settings for a connected model provider (name, enabled state, default model/effort, sampling defaults, or workspace default). Secret API keys and OAuth sign-in require an owner browser session.",
  ),
  ro("tokens.list", "GET /tokens|tokens:manage|List policy grants.", tlI, tlO),
  act(
    "tokens.create",
    "POST /tokens|tokens:manage|Mint policy grant token.",
    tnI,
    tnO,
    "Mints a scoped Bearer PolicyGrant token for CLI, CI, or external MCP clients from a preset profile (viewer, operator, autonomous_delegate, owner) or explicit capabilities and optional scope. The raw secret token is returned only once.",
  ),
  ds(
    "tokens.revoke",
    "DELETE /tokens/:grantId|tokens:manage|Revoke policy grant.",
    trI,
    trO,
    "Immediately revokes a PolicyGrant token by grantId so future REST, CLI, and MCP calls using that token fail with 401.",
  ),
  roNoStore("plugins.list", "GET /plugins|settings:read|List installed plugins.", plI, plO),
  act(
    "plugins.install",
    "POST /plugins/install|plugins:manage|Install plugin package from slug or Git URL.",
    paI,
    paO,
    "Installs an optional plugin from a registry slug, Git URL, or local source with optional initial settings; manifest settings marked secret are sealed in encrypted storage. Git URL installs require an interactive owner browser session cookie (Bearer tokens and web pairing receive 403).",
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
    "Upgrades an installed plugin package to the requested or latest compatible semantic version from remote, bundled, or local sources. Requires an interactive owner browser session cookie (Bearer tokens, CLI tokens, MCP calls, and web pairing receive 403).",
  ),
  ds("plugins.uninstall", `DELETE ${PP}|plugins:manage|Uninstall plugin package.`, pdI, pdO),
  act(
    "terminal.input",
    "POST /runs/:runId/terminal|terminal:input|Send terminal input.",
    tmI,
    tmO,
    "Delivers raw UTF-8 terminal input to an active run session or lane, returning whether input delivered live or was queued.",
  ),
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
    "Executes a parameterized, allowlisted aggregation query over llm_requests, logs, attempts, events, or machines with optional time bucketing (auto-widened above 240 buckets) and up to a 90-day span.",
  ),
] as const;

export type CoreActionDef = (typeof CORE_ACTIONS)[number];
export type CoreActionName = CoreActionDef["name"];
export const CORE_READ_ACTION_NAMES = [
  "campaigns.list",
  "campaigns.validate",
  "campaigns.dry_run",
  "campaigns.inspect_repo",
  "campaigns.drafts_list",
  "campaigns.drafts_get",
  "events.list",
  "logs.query",
  "logs.facets",
  "logs.context",
  "llm_requests.list",
  "llm_requests.get",
  "runs.list",
  "runs.get",
  "runs.get_campaign",
  "ideas.list",
  "runs.bootstrap_log",
  "attempts.list",
  "attempts.diff",
  "attempts.logs",
  "attempts.artifacts",
  "attempts.artifact_get",
  "needs.list",
  "machines.list",
  "machines.local_host_get",
  "machines.get",
  "kb.collections_list",
  "kb.tree",
  "kb.search",
  "kb.item_get",
  "kb.grants_list",
  "settings.get",
  "providers.list",
  "providers.catalog",
  "providers.models",
  "plugins.list",
  "samples.matmul_cpu",
  "templates.list",
  "templates.get",
  "system.updates",
  "explorer.views_list",
  "analytics.query",
] as const satisfies readonly CoreActionName[];
export type CoreReadActionName = (typeof CORE_READ_ACTION_NAMES)[number];
export const CORE_READ_ACTION_NAME_SET: ReadonlySet<string> = new Set(CORE_READ_ACTION_NAMES);
export function isCoreReadActionName(name: string): name is CoreReadActionName {
  return CORE_READ_ACTION_NAME_SET.has(name);
}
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
