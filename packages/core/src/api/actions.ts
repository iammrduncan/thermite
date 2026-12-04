import { z } from "zod";
import { CAMPAIGN_MODE_RE, type ThemeMeta, ThemeMetaSchema } from "../plugin/manifest.ts";
import type { CoreCapability } from "../policy/index.ts";
import { type ActionDef, type ActionScope, defineAction, type HttpMethod } from "./types.ts";

export type { ThemeMeta };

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
const KbKind = e(["campaign", "shared"]);
const NeedSt = e(["open", "resolved"]);
const ItemKind = e([
  "note",
  "finding",
  "decision",
  "experiment",
  "attempt",
  "verdict",
  "doc",
  "source",
  "transcript",
]).default("note");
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
  o({ worker: v, planner: v, advisor: v, research: v }).strict();
export const ReasoningEffortSchema = e(["default", "off", "low", "medium", "high", "xhigh"]);
export const ModelRoleSchema = e(["worker", "planner", "advisor", "research"]);
export const ModelApplyModeSchema = e(["next_attempt", "apply_now"]);
const [efO, pO, mO] = [ReasoningEffortSchema.optional(), pIdStr.optional(), mIdStr.optional()];
const efN = ReasoningEffortSchema.nullable().optional();
const [pN, mN] = [pIdStr.nullable().optional(), mIdStr.nullable().optional()];
const msS = o({ providerId: pO, providerKind: pO, modelId: mO, effort: efO }).strict();
const msP = o({ providerId: pN, providerKind: pN, modelId: mN, effort: efN }).strict();
export const [ModelSpecSchema, ModelSpecPatchSchema] = [msS, msP];
const [mOpt, mPOpt] = [msS.optional(), msP.nullable().optional()];
const [rS, rP] = [rolesOf(mOpt).optional(), rolesOf(mPOpt).nullable().optional()];
const [lS, lP] = [z.record(id, msS).optional(), z.record(id, msP.nullable()).nullable().optional()];
export const AdvisorModelsConfigSchema = o({
  teachers: arr(msS).max(5).readonly().optional(),
  combiner: mOpt,
  combinerEnabled: ob,
  auditor: mOpt,
  strategist: mOpt,
  reviewer: mOpt,
}).strict();
export const AdvisorModelsConfigPatchSchema = o({
  teachers: arr(msS).max(5).readonly().nullable().optional(),
  combiner: mPOpt,
  combinerEnabled: b.nullable().optional(),
  auditor: mPOpt,
  strategist: mPOpt,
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
const pv3 = { modelIds: oss, contextWindow: pInt, createdAt: s, updatedAt: s };
export const ProviderSummarySchema = o({ ...pv1, ...pv2, ...pv3 });
const pm1 = { id: s, name: opt, contextWindow: pInt, supportsToolUse: ob, supportsVision: ob };
const pm2 = { supportsReasoning: ob, supportedEfforts: arr(ReasoningEffortSchema).optional() };
export const ProviderModelOptionSchema = o({ ...pm1, ...pm2 });
const mc1 = { ok: b, source: e(["yaml", "workspace_default", "none"]), ...pvMeta };
const ModelCheck = o({ ...mc1, modelId: opt, effort: efO, summary: s });
export const GitCredentialKindSchema = e(["https_pat", "ssh_key"]);
export const GitCheckSchema = o({
  ok: b,
  repoUrl: opt,
  scheme: e(["https", "ssh", "local"]).optional(),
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
});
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
const BootstrapGoalSpecS = o({
  id,
  run: id,
  metric: opt,
  op: GuardOpS.optional(),
  value: z.number().finite().optional(),
  review: ob,
});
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
  "pending_validation",
  "unmeasured",
]);
const gRev = {
  reviewRequired: ob,
  reviewStatus: e(["passed", "failed", "pending"]).optional(),
  lastAttemptId: opt,
};
export const GoalProgressSchema = o({
  id: s,
  status: GoalProgressStatusSchema,
  ...gShared,
  ...gRev,
});
export const GoalCheckSummarySchema = o({ goalId: s, passed: b, ...gShared });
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
});
const RunLane = o({
  laneId: s,
  status: s,
  activeJobId: opt,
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
  extraMetrics: capRec(z.number().finite(), 32, "extra metrics").optional(),
  goalChecks: arr(GoalCheckSummarySchema).max(50).optional(),
});
const Need = o({ needId: s, runId: s, kind: s, summary: s, status: NeedSt });
const Dev = o({
  id,
  kind: id,
  name: id,
  cpuCores: pNum,
  memoryBytes: uInt,
  capabilities: oss,
});
const DevTelemetry = o({
  id: s,
  utilizationPct: z.number().optional(),
  memoryUsedBytes: uInt,
  temperatureC: z.number().optional(),
  drained: ob,
});
const devs = arr(Dev);
const mBase = { machineId: s, name: s, status: MachSt, ...wall, wallPassed: b, devices: devs };
const Mach = o({
  ...mBase,
  transport: s.max(64).optional(),
  wallDetail: opt,
  wallProofDigest: opt,
  lastHeartbeatAt: opt,
  activeJobs: oss,
  telemetry: arr(DevTelemetry).optional(),
});
const KbCol = o({
  collectionId: s,
  name: s,
  kind: KbKind,
  campaignId: opt,
  description: opt,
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
  runId: s.nullable().optional(),
  slot: opt,
  outcome: s.nullable().optional(),
  authority: z.number().optional(),
});
const KbVersion = o({
  version: z.number().int().positive(),
  title: s,
  body: s,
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
  ref: opt,
  version: z.number().int().positive(),
  title: s,
  content: s,
  outcome: s.nullable().optional(),
  authority: z.number(),
  meta: rec.optional(),
  updatedAt: s,
  versions: arr(KbVersion).optional(),
});
const KbGrant = o({
  granteeCollection: s,
  targetCollection: s,
  grantedBy: s,
  grantedAt: s,
});
const Scope = o({ campaignIds: oss, runIds: oss });
const oScope = Scope.optional();
const gBase = { id: s, label: s, principalKind: Prin, capabilities: ss };
const Grant = o({ ...gBase, scope: oScope, grantedBy: s, expiresAt: opt, revoked: ob });
const Plug = o({
  name: s,
  version: s,
  description: s,
  enabled: b,
  uiEntry: opt,
  cssEntry: opt,
  theme: ThemeMetaSchema.optional(),
  seededByDefault: ob,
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
});
const vI = o({ yaml: id, repoUrl: opt });
const vO = o({ valid: b, errors: ss, warnings: ss });
const dI = o({ yaml: id, machineIds: oss, repoUrl: opt, gitCredentialId: opt });
const d1 = { valid: b, mode: Mode, planSummary: s, matchedMachines: ss, warnings: ss };
const dO = o({
  ...d1,
  errors: oss,
  modelCheck: ModelCheck.optional(),
  gitCheck: GitCheckSchema.optional(),
});
const cI = o({
  name: id,
  yaml: id,
  repoUrl: opt,
  gitCredentialId: opt,
  readableCollectionIds: arr(id).optional(),
});
const cO = o({ campaignId: s, name: s, mode: Mode, createdAt: s, collectionId: opt });
const rlI = o({ campaignId: opt, status: RunSt.optional(), limit: lim });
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
  research: ResearchProgressSchema.optional(),
  campaignProgress: CampaignProgressOutSchema.optional(),
});
const stI = o({
  campaignId: id,
  live: ob,
  resources: ResAlloc.optional(),
  models: RunModelConfigSchema.optional(),
  configOverrides: rec.optional(),
  readableCollectionIds: arr(id).optional(),
  briefingItemIds: arr(z.number().int().positive()).max(50).optional(),
  briefingText: s.max(16_000).optional(),
  ownRunOnly: ob,
});
const stO = o({ runId: s, campaignId: s, status: RunSt });
const cbI = o({
  runId: id,
  yaml: opt,
  patch: z.looseObject({ models: RunModelConfigPatchSchema.nullable().optional() }).optional(),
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
const cfI = o({
  runId: id,
  patch: z.looseObject({ models: RunModelConfigPatchSchema.nullable().optional() }),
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
  objective: s.max(16_000).nullable().optional(),
  editable_paths: arr(id).max(200).nullable().optional(),
  build: s.max(8_000).nullable().optional(),
  run: s.max(8_000).nullable().optional(),
  check: s.max(8_000).nullable().optional(),
  score: o({
    metric: s.trim().min(1).max(128).optional(),
    direction: MetricDir.optional(),
    minEffect: z.number().nonnegative().optional(),
    equivalenceBand: z.number().nonnegative().nullable().optional(),
  })
    .strict()
    .optional(),
  goals: arr(BootstrapGoalSpecS).max(64).nullable().optional(),
  reviewPanel: b.nullable().optional(),
  guards: arr(GuardMetricS).max(64).nullable().optional(),
  secondaryMetrics: arr(MetricSpecS).max(64).nullable().optional(),
  tertiaryMetrics: arr(MetricSpecS).max(64).nullable().optional(),
  cases: z
    .record(id, z.looseObject({ hidden: ob }))
    .nullable()
    .optional(),
  topic: s.max(2_000).nullable().optional(),
  questions: arr(id).max(64).nullable().optional(),
  seeds: arr(id).max(64).nullable().optional(),
  maxRounds: z.number().int().positive().nullable().optional(),
  limits: o({
    memoryMb: z.number().positive().nullable().optional(),
    timeoutMs: z.number().positive().nullable().optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    maxAttempts: z.number().int().positive().nullable().optional(),
    maxDurationMs: z.number().positive().nullable().optional(),
    maxSpendUsd: z.number().positive().nullable().optional(),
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
  live: ob,
  resources: ResAlloc.nullable().optional(),
  models: RunModelConfigPatchSchema.nullable().optional(),
  knowledge: o({
    readableCollections: arr(id).max(64).nullable().optional(),
    ownRunOnly: ob,
    briefingItemIds: arr(z.number().int().positive()).max(50).optional(),
    briefingText: s.max(16_000).nullable().optional(),
  })
    .strict()
    .optional(),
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
});
const alI = o({ runId: id, limit: lim });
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
const enI = o({ token: id, publicKey: id, name: id, ...wall, devices: devs });
const enO = o({
  machineId: s,
  natsUrl: s,
  status: MachSt.default("online"),
  wsFallbackUrl: opt,
  busCaPem: opt,
});
const drO = o({ machineId: s, status: lit("draining") });
const rtO = o({ machineId: s, status: lit("retired") });
const kcI = o({ kind: KbKind.optional(), campaignId: opt });
const kcO = o({ collections: arr(KbCol) });
const knI = KbCol.omit({ collectionId: true, itemCount: true, updatedAt: true }).extend({
  name: id,
});
const kbMeta = { collectionIds: oss, campaignId: opt, runId: opt };
const ksI = o({
  query: s.default(""),
  ...kbMeta,
  include_transcripts: b.default(false),
  limit: kbLim,
});
const ksO = o({ hits: arr(KbHit) });
const itemMeta = { kind: ItemKind, campaignId: opt, tags: oss };
const kiI = o({ collectionId: id, title: id, content: s, ...itemMeta });
const kiO = o({ itemId: s, versionId: s, collectionId: s });
const kgI = o({ itemId: id });
const kgO = o({ item: KbItemDetail });
const kglI = o({ granteeCollection: opt, targetCollection: opt });
const kglO = o({ grants: arr(KbGrant) });
const kgcI = o({ granteeCollection: id, targetCollection: id });
const kgcO = o({ grant: KbGrant });
const kgrI = o({ granteeCollection: id, targetCollection: id });
const kgrO = o({ granteeCollection: s, targetCollection: s, revoked: lit(true) });
const setI = o({ section: opt });
const upI = o({ patch: rec });
const setO = o({ settings: rec });
const tlI = o({ includeRevoked: ob });
const tlO = o({ grants: arr(Grant) });
const tOpt = { profile: Prof.optional(), capabilities: arr(id).optional(), scope: oScope };
const tnI = o({ label: id, principalKind: Prin, ...tOpt, expiresAt: opt });
const tnO = o({ grant: Grant, token: s });
const trI = o({ grantId: id });
const trO = o({ grantId: s, revoked: lit(true) });
const plO = o({ plugins: arr(Plug), available: arr(PluginCatalogItem).optional() });
const paI = o({ source: id, settings: z.record(s, s).optional() });
const paO = o({ name: s, version: s, installed: lit(true) });
const pseI = o({ name: id, enabled: b });
const pseO = o({ name: s, enabled: b });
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
const pvMO = o({ ...pvM1, cachedAt: opt, stale: ob, warning: opt });
const cwNull = z.number().int().positive().nullable().optional();
const pu1 = { providerId: id, name: s.trim().min(1).max(200).optional(), enabled: ob };
const pu2 = { defaultModel: mN, defaultEffort: efN, modelIds: arr(mIdStr).max(200).optional() };
const pvUI = o({ ...pu1, ...pu2, contextWindow: cwNull, setAsWorkspaceDefault: ob }).strict();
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
const adI = o({ runId: id, attemptId: id });
const adO = o({
  attemptId: s,
  runId: s,
  commitRef: s,
  parentRef: s.nullable(),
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
const blO = o({ runId: s, entries: arr(rec) });
const rvO = o({ queued: lit(true), machineId: s });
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
const LocalHostMachS = o({ ...mBase, transport: s.max(64).optional() });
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

type Cap = Exclude<CoreCapability, "*">;
type Spec = `${HttpMethod} /${string}|${Cap}|${string}`;
type HttpExtra = Partial<Pick<ActionDef["http"], "status" | "cacheControl">>;
type Extra = Pick<ActionDef, "idempotent" | "mcp" | "cli"> & { readonly http?: HttpExtra };

function autoScope(input: unknown): ActionScope {
  if (!input || typeof input !== "object") return {};
  const { campaignId: c, runId: r } = input as { campaignId?: unknown; runId?: unknown };
  return {
    ...(typeof c === "string" && c ? { campaignId: c } : {}),
    ...(typeof r === "string" && r ? { runId: r } : {}),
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
const roNoStore = mk({
  idempotent: true,
  mcp: { readOnly: true },
  http: { cacheControl: "no-store" },
});
const idem = mk({ idempotent: true });
const idem202 = mk({ idempotent: true, http: { status: 202, cacheControl: "no-store" } });
const acc202 = mk({ http: { status: 202, cacheControl: "no-store" } });
const ds = mk({ idempotent: true, mcp: { destructive: true } });
const tok = mk({ cli: { path: "thermite machine token" } });
const CP = "/campaigns/:campaignId" as const;
const AP = "/runs/:runId/attempts/:attemptId" as const;
const MP = "/machines/:machineId" as const;
const KP = "/kb/collections/:collectionId" as const;
const PP = "/plugins/:pluginName" as const;
const PR = "/providers/:providerId" as const;

export const CORE_ACTIONS = [
  ro("campaigns.list", "GET /campaigns|runs:read|List stored campaigns.", o({}), clO),
  ro("campaigns.validate", "POST /campaigns/validate|runs:read|Validate campaign yaml.", vI, vO),
  ro("campaigns.dry_run", "POST /campaigns/dry-run|runs:read|Dry-run campaign plan.", dI, dO),
  act("campaigns.create", "POST /campaigns|runs:write|Create a campaign.", cI, cO),
  ro("events.list", "GET /events|runs:read|Query persisted control domain events.", evI, evO),
  ro("runs.list", "GET /runs|runs:read|List campaign runs.", rlI, o({ runs: arr(Run) })),
  ro("runs.get", "GET /runs/:runId|runs:read|Get run details and config.", o({ runId: id }), rO),
  act("runs.start", `POST ${CP}/runs|runs:write|Start a campaign run.`, stI, stO),
  idem("runs.pause", "POST /runs/:runId/pause|runs:write|Pause an active run.", rWhy, rSt),
  idem("runs.resume", "POST /runs/:runId/resume|runs:write|Resume a paused run.", rWhy, rSt),
  ds("runs.close", "POST /runs/:runId/close|runs:close|Permanently close a run.", rWhy, rCl),
  idem("runs.update_config", "PATCH /runs/:runId/config|runs:write|Patch run config.", cfI, cfO),
  roNoStore(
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
  ro("attempts.list", "GET /runs/:runId/attempts|runs:read|List run attempts.", alI, alO),
  ro(
    "attempts.diff",
    `GET ${AP}/diff|runs:read|Inspect unified git diff for an attempt.`,
    adI,
    adO,
  ),
  act("attempts.rejudge", `POST ${AP}/rejudge|attempts:rejudge|Rejudge an attempt.`, aW, rjO),
  ds(
    "attempts.invalidate",
    `POST ${AP}/invalidate|attempts:invalidate|Invalidate verdict.`,
    aW,
    iv,
  ),
  act("promotions.approve", `POST ${AP}/promote|promotions:approve|Approve promotion.`, pmI, pmO),
  ro("needs.list", "GET /needs|runs:read|List open or resolved needs.", nlI, nlO),
  idem("needs.resolve", "POST /needs/:needId/resolve|needs:resolve|Resolve open need.", nrI, nrO),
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
  idem("machines.drain", `POST ${MP}/drain|compute:manage|Drain compute machine.`, mWhy, drO),
  ds("machines.retire", `DELETE ${MP}|compute:manage|Retire compute machine.`, mWhy, rtO),
  ro("kb.collections_list", "GET /kb/collections|runs:read|List KB collections.", kcI, kcO),
  act("kb.collection_create", "POST /kb/collections|runs:write|Create KB collection.", knI, KbCol),
  ro("kb.search", "POST /kb/search|runs:read|Search knowledge collections.", ksI, ksO),
  act("kb.item_write", `POST ${KP}/items|runs:write|Write knowledge item.`, kiI, kiO),
  ro("kb.item_get", "GET /kb/items/:itemId|runs:read|Get knowledge item details.", kgI, kgO),
  ro("kb.grants_list", "GET /kb/grants|runs:read|List knowledge collection grants.", kglI, kglO),
  idem("kb.grant_create", "POST /kb/grants|runs:write|Grant collection read access.", kgcI, kgcO),
  ds("kb.grant_revoke", "DELETE /kb/grants|runs:write|Revoke collection read access.", kgrI, kgrO),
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
  ro("plugins.list", "GET /plugins|settings:read|List installed plugins.", o({}), plO),
  act("plugins.install", "POST /plugins/install|plugins:manage|Install plugin package.", paI, paO),
  idem(
    "plugins.set_enabled",
    "PATCH /plugins/:name|settings:write|Enable or disable an installed plugin.",
    pseI,
    pseO,
  ),
  ds("plugins.uninstall", `DELETE ${PP}|plugins:manage|Uninstall plugin package.`, pdI, pdO),
  act("terminal.input", "POST /runs/:runId/terminal|terminal:input|Send terminal input.", tmI, tmO),
  ro(
    "samples.matmul_cpu",
    "GET /samples/matmul-cpu|runs:read|Fetch bundled matmul-cpu starter campaign YAML.",
    o({}),
    smO,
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
