import {
  normalizeCampaignRuntime,
  parseCampaignYaml,
  parseSimpleYaml,
} from "@thermite/core/campaign";
import * as Api from "./api.ts";
import {
  countRoleOverrides,
  defaultModelFor,
  defaultProviderFor,
  formatEffort,
  hasModelSpecOverride,
} from "./model-helpers.ts";
import type { GuidedCampaignDraftPatch } from "./plugin-bridge.ts";

export type CampaignMode = "hill_climb" | "goal" | "research";
export type GitSyncMode = "push" | "pr" | "tag" | "none";
export type GoalDirection = Api.MetricDirection;
export type HillClimbMaxBlocks = 4 | 6 | 8;
export type RuntimeMode = "default" | "oci" | "dockerfile" | "inline";

export type RuntimeMountDraft = {
  key: string;
  artifact: string;
  target: string;
  env: string;
  optional?: boolean;
  provider?: string;
  source?: string;
  revision?: string;
  files?: string[];
  digest?: string;
};

export type RuntimeEnvDraft = {
  key: string;
  name: string;
  value: string;
};

export type RuntimeDraft = {
  bootstrap: boolean;
  guidance: string;
  mode: RuntimeMode;
  image: string;
  dockerfile: string;
  context: string;
  dockerfileInline: string;
  tmpfsMb: string;
  tmpfsExec: boolean;
  maxProcs: string;
  mounts: RuntimeMountDraft[];
  env: RuntimeEnvDraft[];
};

export type MetricDraft = {
  key: string;
  metric: string;
  direction: GoalDirection;
  unit: string;
  label: string;
};

export type GuardDraft = {
  key: string;
  metric: string;
  op: Api.GuardOp;
  value: string;
  label: string;
};

export type GoalRowDraft = {
  key: string;
  id: string;
  run: string;
  metric: string;
  op: "" | Api.GuardOp;
  value: string;
  review: boolean;
  kind?: Api.GoalKind;
  hidden?: boolean;
  watchPaths?: string;
  rubric?: string;
  judgeId?: string;
  timeoutMs?: string;
  continueOnFail?: boolean;
};

export type ResearchQuestionDraft = {
  key: string;
  id: string;
  text: string;
  kind?: Api.ResearchQuestionKind;
  targetGrade?: Api.AnswerGrade;
};

export type ResearchPacingDraft = {
  minDurationMs: number | undefined;
  noProgressCooldownMs: number | undefined;
  targetGrade?: Api.AnswerGrade;
  allowAgentProposedQuestions?: boolean;
};

export type System1ModeDraft = "off" | "prejudge" | "replace";
export type System1TargetDraft = "reviewer" | "auditor" | "both";

export type System1JudgeDraft = {
  mode: System1ModeDraft;
  target: System1TargetDraft;
  judgeId: string;
  passThreshold: string;
  failThreshold: string;
};

export const ANSWER_GRADE_OPTIONS: readonly { value: Api.AnswerGrade; label: string }[] = [
  { value: "unanswered", label: "Unanswered" },
  { value: "minimal", label: "Minimal" },
  { value: "solid", label: "Solid" },
  { value: "thorough", label: "Thorough" },
  { value: "verified", label: "Verified" },
];

export const RESEARCH_QUESTION_KINDS: readonly {
  value: Api.ResearchQuestionKind;
  label: string;
}[] = [
  { value: "question", label: "Question" },
  { value: "hypothesis", label: "Hypothesis" },
  { value: "claim", label: "Claim" },
];

export const INITIAL_RESEARCH_PACING: ResearchPacingDraft = {
  minDurationMs: undefined,
  noProgressCooldownMs: undefined,
  targetGrade: undefined,
  allowAgentProposedQuestions: undefined,
};

export const INITIAL_SYSTEM1_DRAFT: System1JudgeDraft = {
  mode: "off",
  target: "both",
  judgeId: "",
  passThreshold: "0.9",
  failThreshold: "0.1",
};

const VALID_ANSWER_GRADES = new Set<Api.AnswerGrade>([
  "unanswered",
  "minimal",
  "solid",
  "thorough",
  "verified",
]);
const VALID_RESEARCH_KINDS = new Set<Api.ResearchQuestionKind>(["question", "hypothesis", "claim"]);

export function isValidAnswerGrade(v: unknown): v is Api.AnswerGrade {
  return typeof v === "string" && VALID_ANSWER_GRADES.has(v as Api.AnswerGrade);
}

export function isValidResearchQuestionKind(v: unknown): v is Api.ResearchQuestionKind {
  return typeof v === "string" && VALID_RESEARCH_KINDS.has(v as Api.ResearchQuestionKind);
}

export function parseSystem1Threshold(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 1) return undefined;
  return n;
}

export function validateSystem1Draft(s1: System1JudgeDraft): string | null {
  if (s1.mode === "off") return null;
  const passRaw = s1.passThreshold.trim();
  const failRaw = s1.failThreshold.trim();
  const pass = passRaw ? parseSystem1Threshold(passRaw) : undefined;
  const fail = failRaw ? parseSystem1Threshold(failRaw) : undefined;
  if (passRaw && pass === undefined) return "passThreshold must be a number between 0 and 1.";
  if (failRaw && fail === undefined) return "failThreshold must be a number between 0 and 1.";
  if (pass !== undefined && fail !== undefined && fail > pass) {
    return "failThreshold cannot exceed passThreshold.";
  }
  return null;
}

export function parseWatchPathsInput(raw?: string): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isCompleteGoalThreshold(g: Pick<GoalRowDraft, "metric" | "op" | "value">): boolean {
  const metric = g.metric.trim();
  const valueStr = g.value.trim();
  return Boolean(metric && g.op && valueStr !== "" && Number.isFinite(Number(valueStr)));
}

export function hasPartialGoalThreshold(g: Pick<GoalRowDraft, "metric" | "op" | "value">): boolean {
  const anySet = Boolean(g.metric.trim() || g.op || g.value.trim());
  return anySet && !isCompleteGoalThreshold(g);
}

export type GoalSpecDraftOut = Api.BootstrapGoalSpec &
  Readonly<{ timeoutMs?: number; continueOnFail?: boolean }>;

export function goalRowDraftToSpec(g: GoalRowDraft): GoalSpecDraftOut | null {
  const id = g.id.trim();
  const run = g.run.trim();
  if (!id || !run) return null;
  const hasThreshold = isCompleteGoalThreshold(g);
  const watchPaths = parseWatchPathsInput(g.watchPaths);
  const rubric = g.rubric?.trim() ?? "";
  const judgeId = g.judgeId?.trim() ?? "";
  const timeoutRaw = g.timeoutMs?.trim() ?? "";
  const timeoutNum = timeoutRaw ? Number(timeoutRaw) : Number.NaN;
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum > 0 ? timeoutNum : undefined;
  return {
    id,
    run,
    ...(hasThreshold
      ? {
          metric: g.metric.trim(),
          op: g.op as Api.GuardOp,
          value: Number(g.value.trim()),
        }
      : {}),
    ...(g.kind && g.kind !== "deterministic" ? { kind: g.kind } : {}),
    ...(g.hidden ? { hidden: true } : {}),
    ...(watchPaths.length > 0 ? { watchPaths } : {}),
    ...(rubric ? { rubric } : {}),
    ...(judgeId ? { judgeId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(g.continueOnFail ? { continueOnFail: true } : {}),
    ...(g.review && !g.kind ? { review: true } : {}),
  };
}

export function filterCampaignReadableCollections<T extends Pick<Api.KbCollection, "kind">>(
  collections: readonly T[],
): T[] {
  return collections.filter((c) => c.kind !== "private");
}

let draftRowSeq = 0;
export const nextRowKey = (prefix: string) => `${prefix}-${++draftRowSeq}`;

export type StructuredDraft = {
  mode: CampaignMode;
  name: string;
  device: string;
  repoUrl: string;
  baseRef?: string;
  objective: string;
  thesis: string;
  build: string;
  run: string;
  check: string;
  metric: string;
  direction: GoalDirection;
  maxBlocks: HillClimbMaxBlocks;
  scoreTarget: string;
  scoreTargetOp: "" | Api.GuardOp;
  maxFailedAttempts: string;
  secondaryMetrics: MetricDraft[];
  tertiaryMetrics: MetricDraft[];
  guards: GuardDraft[];
  goals: GoalRowDraft[];
  teacherIntervalMs: number | undefined;
  gitMode: GitSyncMode;
  gitBranch: string;
  requireRemotePush: boolean;
  editablePaths: string;
  topic: string;
  questions: string;
  researchQuestions: ResearchQuestionDraft[];
  research: ResearchPacingDraft;
  seeds: string;
  casesBlock: string;
  system1: System1JudgeDraft;
  live: boolean;
  runtime: RuntimeDraft;
};

export type KnowledgeDraft = {
  readableCollectionIds: string[];
  briefingItemIds: number[];
  briefingText: string;
};

export const MODE_OPTIONS = [
  { value: "hill_climb", label: "Hill climb" },
  { value: "goal", label: "Goal" },
  { value: "research", label: "Research" },
] as const;

export const GUARD_OPS: readonly Api.GuardOp[] = ["<", "<=", ">", ">=", "=="];

export const GIT_SYNC_OPTIONS: readonly { id: GitSyncMode; label: string; sub: string }[] = [
  { id: "push", label: "Push", sub: "Fast-forward branch" },
  { id: "pr", label: "PR", sub: "Open or update PR" },
  { id: "tag", label: "Tag", sub: "Push + champion tag" },
  { id: "none", label: "None", sub: "Keep in mirror only" },
];

export const STANDARD_DEVICE_POOLS: readonly { id: string; label: string }[] = [
  { id: "cpu", label: "CPU" },
  { id: "cuda", label: "CUDA GPU" },
  { id: "metal", label: "Apple Silicon (Metal / MLX)" },
  { id: "rocm", label: "AMD ROCm GPU" },
  { id: "vulkan-gpu", label: "Vulkan GPU" },
];

export const INITIAL_RUNTIME_DRAFT: RuntimeDraft = {
  bootstrap: false,
  guidance: "",
  mode: "default",
  image: "",
  dockerfile: ".thermite/Dockerfile",
  context: ".",
  dockerfileInline: "",
  tmpfsMb: String(Api.DEFAULT_RUNTIME_TMPFS_MB),
  tmpfsExec: Api.DEFAULT_RUNTIME_TMPFS_EXEC,
  maxProcs: String(Api.DEFAULT_RUNTIME_MAX_PROCS),
  mounts: [],
  env: [],
};

export function createRuntimeDraft(overrides?: Partial<RuntimeDraft>): RuntimeDraft {
  return {
    ...INITIAL_RUNTIME_DRAFT,
    mounts: [],
    env: [],
    ...overrides,
  };
}

export const INITIAL_DRAFT: StructuredDraft = {
  mode: "hill_climb",
  name: "",
  device: "cpu",
  repoUrl: "",
  baseRef: "",
  objective: "",
  thesis: "",
  build: "",
  run: "",
  check: "",
  metric: "time_ms",
  direction: "min",
  maxBlocks: 4,
  scoreTarget: "",
  scoreTargetOp: "",
  maxFailedAttempts: "",
  secondaryMetrics: [],
  tertiaryMetrics: [],
  guards: [],
  goals: [],
  teacherIntervalMs: undefined,
  gitMode: "push",
  gitBranch: "thermite/champion",
  requireRemotePush: false,
  editablePaths: "",
  topic: "",
  questions: "",
  researchQuestions: [],
  research: INITIAL_RESEARCH_PACING,
  seeds: "",
  casesBlock: "",
  system1: INITIAL_SYSTEM1_DRAFT,
  live: true,
  runtime: INITIAL_RUNTIME_DRAFT,
};

export const EMPTY_KNOWLEDGE: KnowledgeDraft = {
  readableCollectionIds: [],
  briefingItemIds: [],
  briefingText: "",
};

const YAML_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const YAML_LITS = new Set(["true", "false", "null", "~"]);

function hasBalancedBrackets(s: string): boolean {
  let depth = 0;
  for (const ch of s) {
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function yamlScalar(value: string, inFlow = false): string {
  if (!value) return '""';
  const trimmed = value.trim();
  const unsafeStart = /^[-?:,[\]{}#&*!|>'"%@`]/.test(value);
  const unsafeBody =
    value !== trimmed ||
    /[\r\n\t"']/.test(value) ||
    value.includes(": ") ||
    value.endsWith(":") ||
    value.includes(" #") ||
    YAML_LITS.has(value) ||
    YAML_NUM_RE.test(value) ||
    !hasBalancedBrackets(value) ||
    (inFlow && /[,{}[\]]/.test(value));
  return unsafeStart || unsafeBody ? JSON.stringify(value) : value;
}

export function unquoteYaml(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return String(JSON.parse(t));
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replaceAll("''", "'");
  }
  return t;
}

export function parseFlowMapEntries(inner: string): Record<string, string> {
  const out: Record<string, string> = {};
  let part = "";
  let quote: "'" | '"' | null = null;
  let depth = 0;
  const parts: string[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (quote) {
      part += ch;
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        part += inner[++i] ?? "";
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      part += ch;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
      part += ch;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      part += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(part);
      part = "";
    } else {
      part += ch;
    }
  }
  if (part.trim()) parts.push(part);
  for (const item of parts) {
    const idx = item.indexOf(":");
    if (idx <= 0) continue;
    const k = unquoteYaml(item.slice(0, idx));
    const v = unquoteYaml(item.slice(idx + 1));
    if (k) out[k] = v;
  }
  return out;
}

export function parseFlowListItems(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let part = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (quote) {
      part += ch;
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        part += inner[++i] ?? "";
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      part += ch;
    } else if (ch === ",") {
      const cleaned = unquoteYaml(part);
      if (cleaned) items.push(cleaned);
      part = "";
    } else {
      part += ch;
    }
  }
  const tail = unquoteYaml(part);
  if (tail) items.push(tail);
  return items;
}

export function parseEditablePathsInput(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isAllEditablePaths(paths: readonly string[]): boolean {
  return paths.length === 0 || (paths.length === 1 && paths[0] === "**");
}

export function parseEditablePathsFromYaml(yaml: string): string[] {
  if (!yaml.trim()) return [];
  const lines = yaml.split(/\r?\n/);
  const out: string[] = [];
  let inSection = false;
  for (const rawLine of lines) {
    const stripped = rawLine.trimEnd();
    const trimmed = stripped.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = stripped.length - stripped.trimStart().length;
    if (indent > 0) {
      if (inSection && trimmed.startsWith("- ")) {
        const val = unquoteYaml(trimmed.slice(2));
        if (val) out.push(val);
      }
      continue;
    }
    inSection = false;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    if (key !== "editable_paths" && key !== "editablePaths") continue;
    const valRaw = trimmed.slice(colon + 1).trim();
    if (valRaw.startsWith("[")) out.push(...parseFlowListItems(valRaw));
    else inSection = true;
  }
  return out;
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export function runtimeModeFromSpec(rt?: Partial<Api.CampaignRuntimeSpec> | null): RuntimeMode {
  if (!rt) return "default";
  if (rt.image?.trim()) return "oci";
  if (rt.dockerfile?.trim()) return "dockerfile";
  if (rt.dockerfileInline?.trim()) return "inline";
  return "default";
}

export function runtimeModeLabel(mode: RuntimeMode): string {
  switch (mode) {
    case "oci":
      return "OCI image";
    case "dockerfile":
      return "Repo Dockerfile";
    case "inline":
      return "Inline Dockerfile";
    default:
      return "Default";
  }
}

export function runtimeSpecToDraft(
  rawSpec?: Partial<Api.CampaignRuntimeSpec> | Record<string, unknown> | null,
  opts?: Readonly<{ defaultBootstrap?: boolean }>,
): RuntimeDraft {
  if (!rawSpec || typeof rawSpec !== "object") {
    return createRuntimeDraft({ bootstrap: opts?.defaultBootstrap ?? false });
  }
  const rt = normalizeCampaignRuntime(rawSpec) as Partial<Api.CampaignRuntimeSpec>;
  const mode = runtimeModeFromSpec(rt);
  const mounts: RuntimeMountDraft[] = Array.isArray(rt.mounts)
    ? rt.mounts
        .filter((m): m is Api.CampaignRuntimeMount => Boolean(m && typeof m === "object"))
        .map((m) => ({
          key: nextRowKey("rtm"),
          artifact: typeof m.artifact === "string" ? m.artifact : "",
          target: typeof m.target === "string" ? m.target : "",
          env: typeof m.env === "string" ? m.env : "",
          ...(m.optional !== undefined ? { optional: Boolean(m.optional) } : {}),
          ...(typeof m.provider === "string" && m.provider ? { provider: m.provider } : {}),
          ...(typeof m.source === "string" && m.source ? { source: m.source } : {}),
          ...(typeof m.revision === "string" && m.revision ? { revision: m.revision } : {}),
          ...(Array.isArray(m.files) && m.files.length > 0
            ? { files: m.files.filter((f): f is string => typeof f === "string" && f.length > 0) }
            : {}),
          ...(typeof m.digest === "string" && m.digest ? { digest: m.digest } : {}),
        }))
    : [];
  const env: RuntimeEnvDraft[] =
    rt.env && typeof rt.env === "object"
      ? Object.entries(rt.env).map(([name, value]) => ({
          key: nextRowKey("rtenv"),
          name,
          value: String(value ?? ""),
        }))
      : [];
  return {
    bootstrap:
      rt.bootstrap !== undefined
        ? Boolean(rt.bootstrap)
        : mode === "default"
          ? Boolean(opts?.defaultBootstrap)
          : false,
    guidance: typeof rt.guidance === "string" ? rt.guidance : "",
    mode,
    image: typeof rt.image === "string" ? rt.image : "",
    dockerfile: typeof rt.dockerfile === "string" ? rt.dockerfile : ".thermite/Dockerfile",
    context: typeof rt.context === "string" ? rt.context : ".",
    dockerfileInline: typeof rt.dockerfileInline === "string" ? rt.dockerfileInline : "",
    tmpfsMb:
      typeof rt.tmpfsMb === "number" && Number.isFinite(rt.tmpfsMb)
        ? String(Math.round(rt.tmpfsMb))
        : String(Api.DEFAULT_RUNTIME_TMPFS_MB),
    tmpfsExec: Boolean(rt.tmpfsExec),
    maxProcs:
      typeof rt.maxProcs === "number" && Number.isFinite(rt.maxProcs)
        ? String(Math.round(rt.maxProcs))
        : String(Api.DEFAULT_RUNTIME_MAX_PROCS),
    mounts,
    env,
  };
}

function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number.parseInt(t, 10);
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}

function mountDraftToSpec(m: RuntimeMountDraft) {
  const files = (m.files ?? []).map((f) => f.trim()).filter(Boolean);
  return {
    artifact: m.artifact.trim(),
    target: m.target.trim(),
    ...(m.env.trim() ? { env: m.env.trim() } : {}),
    ...(m.optional !== undefined ? { optional: m.optional } : {}),
    ...(m.provider?.trim() ? { provider: m.provider.trim() } : {}),
    ...(m.source?.trim() ? { source: m.source.trim() } : {}),
    ...(m.revision?.trim() ? { revision: m.revision.trim() } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(m.digest?.trim() ? { digest: m.digest.trim() } : {}),
  };
}

export function runtimeDraftToSlotSpec(rt: RuntimeDraft): Partial<Api.CampaignRuntimeSpec> {
  const mounts = rt.mounts
    .filter((m) => m.artifact.trim() && m.target.trim())
    .map(mountDraftToSpec);
  const envEntries = rt.env
    .filter((e) => e.name.trim())
    .map((e) => [e.name.trim(), e.value] as const);
  return {
    ...(rt.bootstrap ? { bootstrap: true } : {}),
    ...(rt.guidance.trim() ? { guidance: rt.guidance.trim() } : {}),
    ...(rt.mode === "oci" && rt.image.trim() ? { image: rt.image.trim() } : {}),
    ...(rt.mode === "dockerfile" && rt.dockerfile.trim()
      ? { dockerfile: rt.dockerfile.trim(), context: rt.context.trim() || "." }
      : {}),
    ...(rt.mode === "inline" && rt.dockerfileInline.trim()
      ? { dockerfileInline: rt.dockerfileInline, context: rt.context.trim() || "." }
      : {}),
    mounts,
    ...(envEntries.length > 0 ? { env: Object.fromEntries(envEntries) } : {}),
  };
}

export function mergeRuntimeSlotIntoDraft(
  prev: RuntimeDraft,
  nextSpec: Partial<Api.CampaignRuntimeSpec>,
): RuntimeDraft {
  const rawMounts = Array.isArray(nextSpec.mounts) ? nextSpec.mounts : [];
  const nextMounts: RuntimeMountDraft[] = rawMounts.map((m, idx) => {
    const existing =
      prev.mounts[idx]?.artifact === m.artifact
        ? prev.mounts[idx]
        : prev.mounts.find((item) => item.artifact === m.artifact && item.target === m.target);
    const files = Array.isArray(m.files)
      ? m.files.filter((f: unknown): f is string => typeof f === "string" && f.trim().length > 0)
      : [];
    return {
      key: existing?.key ?? nextRowKey("rtm"),
      artifact: typeof m.artifact === "string" ? m.artifact : "",
      target: typeof m.target === "string" ? m.target : "",
      env: typeof m.env === "string" ? m.env : "",
      ...(m.optional !== undefined ? { optional: Boolean(m.optional) } : {}),
      ...(typeof m.provider === "string" && m.provider ? { provider: m.provider } : {}),
      ...(typeof m.source === "string" && m.source ? { source: m.source } : {}),
      ...(typeof m.revision === "string" && m.revision ? { revision: m.revision } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(typeof m.digest === "string" && m.digest ? { digest: m.digest } : {}),
    };
  });
  return { ...prev, mounts: nextMounts };
}

function renderMountYamlFlow(m: RuntimeMountDraft): string {
  const parts = [
    `artifact: ${yamlScalar(m.artifact.trim(), true)}`,
    `target: ${yamlScalar(m.target.trim(), true)}`,
  ];
  if (m.env.trim()) parts.push(`env: ${yamlScalar(m.env.trim(), true)}`);
  if (m.optional) parts.push("optional: true");
  if (m.provider?.trim()) parts.push(`provider: ${yamlScalar(m.provider.trim(), true)}`);
  if (m.source?.trim()) parts.push(`source: ${yamlScalar(m.source.trim(), true)}`);
  if (m.revision?.trim()) parts.push(`revision: ${yamlScalar(m.revision.trim(), true)}`);
  const files = (m.files ?? []).map((f) => f.trim()).filter(Boolean);
  if (files.length > 0) {
    parts.push(`files: [${files.map((f) => yamlScalar(f, true)).join(", ")}]`);
  }
  if (m.digest?.trim()) parts.push(`digest: ${yamlScalar(m.digest.trim(), true)}`);
  return `    - { ${parts.join(", ")} }`;
}

export function runtimeDraftToInput(
  rt: RuntimeDraft,
  opts?: Readonly<{ allowBootstrap?: boolean }>,
): Api.CampaignRuntimeInput | null {
  const mounts = rt.mounts
    .filter((m) => m.artifact.trim() && m.target.trim())
    .map(mountDraftToSpec);
  if (opts?.allowBootstrap && rt.bootstrap) {
    const guidance = rt.guidance.trim();
    return {
      bootstrap: true,
      ...(guidance ? { guidance } : {}),
      ...(mounts.length > 0 ? { mounts } : {}),
    };
  }
  const out: Record<string, unknown> = {};
  if (rt.mode === "oci" && rt.image.trim()) {
    out.image = rt.image.trim();
  } else if (rt.mode === "dockerfile" && rt.dockerfile.trim()) {
    out.dockerfile = rt.dockerfile.trim();
    const ctx = rt.context.trim();
    if (ctx && ctx !== ".") out.context = ctx;
  } else if (rt.mode === "inline" && rt.dockerfileInline.trim()) {
    out.dockerfileInline = rt.dockerfileInline;
    const ctx = rt.context.trim();
    if (ctx && ctx !== ".") out.context = ctx;
  }

  const tmpfsMb = parseBoundedInt(rt.tmpfsMb, 64, 16_384);
  if (tmpfsMb !== undefined && tmpfsMb !== Api.DEFAULT_RUNTIME_TMPFS_MB) {
    out.tmpfsMb = tmpfsMb;
  }
  if (rt.tmpfsExec) {
    out.tmpfsExec = true;
  }
  const maxProcs = parseBoundedInt(rt.maxProcs, 64, 8_192);
  if (maxProcs !== undefined && maxProcs !== Api.DEFAULT_RUNTIME_MAX_PROCS) {
    out.maxProcs = maxProcs;
  }

  if (mounts.length > 0) out.mounts = mounts;

  const envEntries = rt.env
    .filter((e) => e.name.trim())
    .map((e) => [e.name.trim(), e.value] as const);
  if (envEntries.length > 0) out.env = Object.fromEntries(envEntries);

  return Object.keys(out).length > 0 ? (out as Api.CampaignRuntimeInput) : null;
}

export function renderRuntimeYamlLines(
  rt: RuntimeDraft,
  opts?: Readonly<{ allowBootstrap?: boolean }>,
): string[] {
  const validMounts = rt.mounts.filter((m) => m.artifact.trim() && m.target.trim());
  if (opts?.allowBootstrap && rt.bootstrap) {
    const out = ["runtime:", "  bootstrap: true"];
    if (rt.guidance.trim()) out.push(`  guidance: ${yamlScalar(rt.guidance.trim())}`);
    if (validMounts.length > 0) {
      out.push("  mounts:");
      for (const m of validMounts) out.push(renderMountYamlFlow(m));
    }
    return out;
  }

  const body: string[] = [];
  if (rt.mode === "oci" && rt.image.trim()) {
    body.push(`  image: ${yamlScalar(rt.image.trim())}`);
  } else if (rt.mode === "dockerfile" && rt.dockerfile.trim()) {
    body.push(`  dockerfile: ${yamlScalar(rt.dockerfile.trim())}`);
    const ctx = rt.context.trim();
    if (ctx && ctx !== ".") body.push(`  context: ${yamlScalar(ctx)}`);
  } else if (rt.mode === "inline") {
    if (rt.dockerfileInline.trim()) {
      const norm = rt.dockerfileInline.replace(/\r\n/g, "\n");
      const header = norm.endsWith("\n") ? "  dockerfile_inline: |" : "  dockerfile_inline: |-";
      const content = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
      body.push(header);
      for (const ln of content.split("\n")) {
        body.push(ln ? `    ${ln}` : "");
      }
      const ctx = rt.context.trim();
      if (ctx && ctx !== ".") body.push(`  context: ${yamlScalar(ctx)}`);
    }
  }

  const tmpfsMb = parseBoundedInt(rt.tmpfsMb, 64, 16_384);
  if (tmpfsMb !== undefined && tmpfsMb !== Api.DEFAULT_RUNTIME_TMPFS_MB) {
    body.push(`  tmpfs_mb: ${tmpfsMb}`);
  }
  if (rt.tmpfsExec) body.push("  tmpfs_exec: true");
  const maxProcs = parseBoundedInt(rt.maxProcs, 64, 8_192);
  if (maxProcs !== undefined && maxProcs !== Api.DEFAULT_RUNTIME_MAX_PROCS) {
    body.push(`  max_procs: ${maxProcs}`);
  }

  if (validMounts.length > 0) {
    body.push("  mounts:");
    for (const m of validMounts) {
      body.push(renderMountYamlFlow(m));
    }
  }

  const envEntries = rt.env.filter((e) => e.name.trim());
  if (envEntries.length > 0) {
    body.push("  env:");
    for (const e of envEntries) {
      body.push(`    ${e.name.trim()}: ${yamlScalar(e.value)}`);
    }
  }

  return body.length > 0 ? ["runtime:", ...body] : [];
}

export function summarizeRuntimeDraft(rt: RuntimeDraft): string {
  if (rt.bootstrap) {
    return `Runtime: Auto (Bootstrap)${rt.guidance.trim() ? " · guided" : ""}`;
  }
  if (rt.mode === "oci") {
    const img = rt.image.trim();
    const short = img.split("/").pop() || img;
    return short ? `Runtime: OCI (${short})` : "Runtime: OCI image";
  }
  if (rt.mode === "dockerfile") {
    return `Runtime: Repo Dockerfile (${rt.dockerfile.trim() || ".thermite/Dockerfile"})`;
  }
  if (rt.mode === "inline") {
    const lines = rt.dockerfileInline.trim() ? rt.dockerfileInline.split(/\r?\n/).length : 0;
    return lines > 0
      ? `Runtime: Inline Dockerfile (${lines} ${lines === 1 ? "line" : "lines"})`
      : "Runtime: Inline Dockerfile (empty)";
  }
  const hasCustomLimits =
    rt.tmpfsExec ||
    (rt.tmpfsMb.trim() !== "" && rt.tmpfsMb.trim() !== String(Api.DEFAULT_RUNTIME_TMPFS_MB)) ||
    (rt.maxProcs.trim() !== "" && rt.maxProcs.trim() !== String(Api.DEFAULT_RUNTIME_MAX_PROCS)) ||
    rt.mounts.some((m) => m.artifact.trim() && m.target.trim()) ||
    rt.env.some((e) => e.name.trim());
  return hasCustomLimits ? "Runtime: Default (customized)" : "Runtime: Default";
}

export function parsePoolsAndParallelismFromYaml(yaml: string): Readonly<{
  pools?: readonly Api.ResourcePoolEntry[];
  parallelism?: Api.RunParallelismConfig;
}> {
  const parsed = parseCampaignYaml(yaml);
  let pools = parsed.manifest?.resources?.pools;
  let parallelism = parsed.manifest?.parallelism;
  if (!pools || pools.length === 0 || !parallelism) {
    try {
      const raw = parseSimpleYaml(yaml);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const rawRes = raw.resources as Record<string, unknown> | undefined;
        if ((!pools || pools.length === 0) && rawRes && Array.isArray(rawRes.pools)) {
          const fallbackPools: Api.ResourcePoolEntry[] = [];
          for (const item of rawRes.pools) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const poolId = String(rec.poolId ?? rec.pool_id ?? "").trim();
            const role = rec.role as Api.ResourcePoolRole | undefined;
            if (!poolId || !role) continue;
            const rawCpuSet = rec.cpuSet ?? rec.cpu_set;
            const cpuSet =
              typeof rawCpuSet === "string"
                ? rawCpuSet.trim()
                : typeof rawCpuSet === "number" && Number.isInteger(rawCpuSet) && rawCpuSet >= 0
                  ? String(rawCpuSet)
                  : undefined;
            const rawCoreClass = rec.cpuCoreClass ?? rec.cpu_core_class;
            const cpuCoreClass: Api.CpuCoreClass | undefined =
              rawCoreClass === "any" || rawCoreClass === "p_core" || rawCoreClass === "e_core"
                ? rawCoreClass
                : undefined;
            const rawSmt = rec.cpuSmtPolicy ?? rec.cpu_smt_policy;
            const cpuSmtPolicy: Api.CpuSmtPolicy | undefined =
              rawSmt === "allow_smt" || rawSmt === "one_thread_per_core" ? rawSmt : undefined;
            fallbackPools.push({
              poolId,
              role,
              ...(typeof (rec.machineId ?? rec.machine_id) === "string"
                ? { machineId: String(rec.machineId ?? rec.machine_id) }
                : {}),
              ...(typeof (rec.cpuCores ?? rec.cpu_cores) === "number"
                ? { cpuCores: Number(rec.cpuCores ?? rec.cpu_cores) }
                : {}),
              ...(typeof (rec.memoryMb ?? rec.memory_mb) === "number"
                ? { memoryMb: Number(rec.memoryMb ?? rec.memory_mb) }
                : {}),
              ...(typeof (rec.gpuShare ?? rec.gpu_share) === "number"
                ? { gpuShare: Number(rec.gpuShare ?? rec.gpu_share) }
                : {}),
              ...(cpuSet ? { cpuSet } : {}),
              ...(cpuCoreClass ? { cpuCoreClass } : {}),
              ...(cpuSmtPolicy ? { cpuSmtPolicy } : {}),
            });
          }
          if (fallbackPools.length > 0) pools = fallbackPools;
        }
        if (!parallelism && raw.parallelism && typeof raw.parallelism === "object") {
          parallelism = raw.parallelism as Api.RunParallelismConfig;
        }
      }
    } catch {
      // Ignore incomplete YAML while editing a partial draft.
    }
  }
  return {
    ...(pools && pools.length > 0 ? { pools } : {}),
    ...(parallelism ? { parallelism } : {}),
  };
}

export function parseYamlToStructured(
  yaml: string,
  fallback: StructuredDraft,
  opts?: { preserveLive?: boolean },
): StructuredDraft {
  const next: StructuredDraft = {
    ...fallback,
    baseRef: "",
    objective: "",
    thesis: "",
    build: "",
    run: "",
    check: "",
    maxBlocks: 4,
    scoreTarget: "",
    scoreTargetOp: "",
    maxFailedAttempts: "",
    secondaryMetrics: [],
    tertiaryMetrics: [],
    guards: [],
    goals: [],
    teacherIntervalMs: undefined,
    requireRemotePush: false,
    casesBlock: "",
    editablePaths: "",
    topic: "",
    questions: "",
    researchQuestions: [],
    research: { ...INITIAL_RESEARCH_PACING },
    seeds: "",
    system1: { ...INITIAL_SYSTEM1_DRAFT },
    runtime: createRuntimeDraft({ bootstrap: false }),
  };
  const lines = yaml.split(/\r?\n/);
  const questions: string[] = [];
  const seeds: string[] = [];
  const editable: string[] = [];
  const casesLines: string[] = [];
  let section:
    | ""
    | "cases"
    | "score"
    | "git"
    | "editable_paths"
    | "questions"
    | "seeds"
    | "goals"
    | "secondary_metrics"
    | "tertiary_metrics"
    | "guards" = "";

  for (const rawLine of lines) {
    const stripped = rawLine.trimEnd();
    const trimmed = stripped.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = stripped.length - stripped.trimStart().length;

    if (indent > 0) {
      if (section === "cases") {
        casesLines.push(stripped);
      } else if (section === "questions" && trimmed.startsWith("- ")) {
        questions.push(unquoteYaml(trimmed.slice(2)));
      } else if (section === "seeds" && trimmed.startsWith("- ")) {
        seeds.push(unquoteYaml(trimmed.slice(2)));
      } else if (section === "editable_paths" && trimmed.startsWith("- ")) {
        const val = unquoteYaml(trimmed.slice(2));
        if (val) editable.push(val);
      } else if (section === "score") {
        const idx = trimmed.indexOf(":");
        if (idx > 0) {
          const k = trimmed.slice(0, idx).trim();
          const v = unquoteYaml(trimmed.slice(idx + 1));
          if (k === "metric" && v) next.metric = v;
          if (k === "direction" && (v === "min" || v === "max")) next.direction = v;
          if ((k === "maxBlocks" || k === "max_blocks") && (v === "4" || v === "6" || v === "8")) {
            next.maxBlocks = Number(v) as HillClimbMaxBlocks;
          }
          if (k === "target" && v !== "" && Number.isFinite(Number(v))) next.scoreTarget = v;
          if ((k === "targetOp" || k === "target_op") && GUARD_OPS.includes(v as Api.GuardOp)) {
            next.scoreTargetOp = v as Api.GuardOp;
          }
        }
      } else if (section === "git") {
        const idx = trimmed.indexOf(":");
        if (idx > 0) {
          const k = trimmed.slice(0, idx).trim();
          const v = unquoteYaml(trimmed.slice(idx + 1));
          if (
            (k === "onChampion" || k === "on_champion") &&
            (v === "push" || v === "pr" || v === "tag" || v === "none")
          ) {
            next.gitMode = v;
          }
          if (k === "branch") next.gitBranch = v;
        }
      } else if (section === "goals" && trimmed.startsWith("- ")) {
        const rest = trimmed.slice(2).trim();
        if (rest.startsWith("{") && rest.endsWith("}")) {
          const map = parseFlowMapEntries(rest.slice(1, -1));
          const id = map.id ?? "";
          const run = map.run ?? "";
          if (id || run) {
            const rawOp = map.op ?? "";
            const op = GUARD_OPS.includes(rawOp as Api.GuardOp) ? (rawOp as Api.GuardOp) : "";
            const rawKind = map.kind;
            const kind: Api.GoalKind | undefined =
              rawKind === "deterministic" || rawKind === "llm" || rawKind === "hybrid"
                ? rawKind
                : undefined;
            const rawWatch = map.watchPaths ?? map.watch_paths ?? "";
            const watchPaths = rawWatch.startsWith("[")
              ? parseFlowListItems(rawWatch).join(", ")
              : rawWatch;
            next.goals.push({
              key: nextRowKey("goal"),
              id: id || `goal-${next.goals.length + 1}`,
              run,
              metric: map.metric ?? "",
              op,
              value: map.value ?? "",
              review: map.review === "true",
              ...(kind ? { kind } : {}),
              ...(map.hidden === "true" ? { hidden: true } : {}),
              ...(watchPaths ? { watchPaths } : {}),
              ...(map.rubric ? { rubric: map.rubric } : {}),
            });
          }
        }
      } else if (
        (section === "secondary_metrics" || section === "tertiary_metrics") &&
        trimmed.startsWith("- ")
      ) {
        const rest = trimmed.slice(2).trim();
        if (rest.startsWith("{") && rest.endsWith("}")) {
          const map = parseFlowMapEntries(rest.slice(1, -1));
          if (map.metric) {
            const entry: MetricDraft = {
              key: nextRowKey("metric"),
              metric: map.metric,
              direction: map.direction === "max" ? "max" : "min",
              unit: map.unit ?? "",
              label: map.label ?? "",
            };
            if (section === "secondary_metrics") next.secondaryMetrics.push(entry);
            else next.tertiaryMetrics.push(entry);
          }
        }
      } else if (section === "guards" && trimmed.startsWith("- ")) {
        const rest = trimmed.slice(2).trim();
        if (rest.startsWith("{") && rest.endsWith("}")) {
          const map = parseFlowMapEntries(rest.slice(1, -1));
          if (map.metric && map.value !== undefined) {
            const op = GUARD_OPS.includes(map.op as Api.GuardOp) ? (map.op as Api.GuardOp) : "<=";
            next.guards.push({
              key: nextRowKey("guard"),
              metric: map.metric,
              op,
              value: map.value,
              label: map.label ?? "",
            });
          }
        }
      }
      continue;
    }

    section = "";
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const valRaw = trimmed.slice(colon + 1).trim();

    if (key === "name" && valRaw) next.name = unquoteYaml(valRaw);
    else if (key === "mode") {
      const m = unquoteYaml(valRaw);
      if (m === "hill_climb" || m === "goal" || m === "research") next.mode = m;
    } else if ((key === "device" || key === "target") && valRaw) {
      const dev = unquoteYaml(valRaw);
      next.device = dev === "mps" || dev === "mlx" ? "metal" : dev;
    } else if (key === "repo") next.repoUrl = unquoteYaml(valRaw);
    else if (key === "base_ref" || key === "baseRef") next.baseRef = unquoteYaml(valRaw);
    else if (key === "objective") next.objective = unquoteYaml(valRaw);
    else if (key === "thesis") next.thesis = unquoteYaml(valRaw);
    else if (key === "build") next.build = unquoteYaml(valRaw);
    else if (key === "run") next.run = unquoteYaml(valRaw);
    else if (key === "check") next.check = unquoteYaml(valRaw);
    else if (key === "topic") next.topic = unquoteYaml(valRaw);
    else if (key === "requireRemotePush" || key === "require_remote_push") {
      const rv = unquoteYaml(valRaw).toLowerCase();
      if (rv === "true") next.requireRemotePush = true;
      else if (rv === "false") next.requireRemotePush = false;
    } else if (key === "teacherIntervalMs" || key === "teacher_interval_ms") {
      const n = Number(unquoteYaml(valRaw));
      if (Number.isInteger(n) && n >= 0) next.teacherIntervalMs = n;
    } else if (key === "live" && !opts?.preserveLive) {
      const lv = unquoteYaml(valRaw).toLowerCase();
      if (lv === "true") next.live = true;
      else if (lv === "false") next.live = false;
    } else if (key === "cases") {
      section = "cases";
    } else if (key === "goals") {
      section = "goals";
    } else if (key === "secondary_metrics" || key === "secondaryMetrics") {
      section = "secondary_metrics";
    } else if (
      key === "tertiary_metrics" ||
      key === "tertiaryMetrics" ||
      key === "informational_metrics" ||
      key === "informationalMetrics"
    ) {
      section = "tertiary_metrics";
    } else if (key === "guards") {
      section = "guards";
    } else if (key === "questions") {
      if (valRaw.startsWith("[")) questions.push(...parseFlowListItems(valRaw));
      else section = "questions";
    } else if (key === "seeds") {
      if (valRaw.startsWith("[")) seeds.push(...parseFlowListItems(valRaw));
      else section = "seeds";
    } else if (key === "editable_paths" || key === "editablePaths") {
      if (valRaw.startsWith("[")) editable.push(...parseFlowListItems(valRaw));
      else section = "editable_paths";
    } else if (key === "score") {
      if (valRaw.startsWith("{") && valRaw.endsWith("}")) {
        const map = parseFlowMapEntries(valRaw.slice(1, -1));
        if (map.metric) next.metric = map.metric;
        if (map.direction === "min" || map.direction === "max") next.direction = map.direction;
        const mb = map.maxBlocks ?? map.max_blocks;
        if (mb === "4" || mb === "6" || mb === "8") {
          next.maxBlocks = Number(mb) as HillClimbMaxBlocks;
        }
        if (map.target !== undefined && map.target !== "" && Number.isFinite(Number(map.target))) {
          next.scoreTarget = map.target;
        }
        const top = map.targetOp ?? map.target_op ?? "";
        if (GUARD_OPS.includes(top as Api.GuardOp)) {
          next.scoreTargetOp = top as Api.GuardOp;
        }
      } else {
        section = "score";
      }
    } else if (key === "git") {
      if (valRaw.startsWith("{") && valRaw.endsWith("}")) {
        const map = parseFlowMapEntries(valRaw.slice(1, -1));
        const mode = map.onChampion ?? map.on_champion;
        if (mode === "push" || mode === "pr" || mode === "tag" || mode === "none") {
          next.gitMode = mode;
        }
        next.gitBranch = map.branch ?? "";
      } else {
        section = "git";
      }
    }
  }

  if (casesLines.length > 0) next.casesBlock = casesLines.join("\n");
  if (questions.length > 0) next.questions = questions.join("\n");
  if (seeds.length > 0) next.seeds = seeds.join("\n");
  if (!isAllEditablePaths(editable)) next.editablePaths = editable.join(", ");

  try {
    const raw = parseSimpleYaml(yaml);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (typeof raw.objective === "string") next.objective = raw.objective;
      const rawBaseRef = raw.base_ref ?? raw.baseRef;
      if (typeof rawBaseRef === "string" && rawBaseRef.trim()) {
        next.baseRef = rawBaseRef.trim();
      }
      if (raw.runtime) {
        next.runtime = runtimeSpecToDraft(raw.runtime as Record<string, unknown>, {
          defaultBootstrap: false,
        });
      }
      const rawTi = raw.teacherIntervalMs ?? raw.teacher_interval_ms;
      if (typeof rawTi === "number" && Number.isInteger(rawTi) && rawTi >= 0) {
        next.teacherIntervalMs = rawTi;
      }
      if (Array.isArray(raw.goals)) {
        const parsedGoals: GoalRowDraft[] = [];
        for (const item of raw.goals) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const g = item as Record<string, unknown>;
          const id = typeof g.id === "string" ? g.id : "";
          const run = typeof g.run === "string" ? g.run : "";
          if (!id && !run) continue;
          const rawOp = typeof g.op === "string" ? g.op : "";
          const op = GUARD_OPS.includes(rawOp as Api.GuardOp) ? (rawOp as Api.GuardOp) : "";
          const rawKind = g.kind;
          const kind: Api.GoalKind | undefined =
            rawKind === "deterministic" || rawKind === "llm" || rawKind === "hybrid"
              ? rawKind
              : undefined;
          const rawWatch = g.watchPaths ?? g.watch_paths;
          const watchPaths = Array.isArray(rawWatch)
            ? rawWatch
                .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                .join(", ")
            : typeof rawWatch === "string"
              ? rawWatch
              : "";
          parsedGoals.push({
            key: nextRowKey("goal"),
            id: id || `goal-${parsedGoals.length + 1}`,
            run,
            metric: typeof g.metric === "string" ? g.metric : "",
            op,
            value:
              typeof g.value === "number" && Number.isFinite(g.value)
                ? String(g.value)
                : typeof g.value === "string"
                  ? g.value
                  : "",
            review: g.review === true,
            ...(kind ? { kind } : {}),
            ...(g.hidden === true ? { hidden: true } : {}),
            ...(watchPaths ? { watchPaths } : {}),
            ...(typeof g.rubric === "string" && g.rubric ? { rubric: g.rubric } : {}),
            ...(typeof (g.judgeId ?? g.judge_id) === "string" && String(g.judgeId ?? g.judge_id)
              ? { judgeId: String(g.judgeId ?? g.judge_id) }
              : {}),
            ...(typeof (g.timeoutMs ?? g.timeout_ms) === "number" &&
            Number.isFinite(Number(g.timeoutMs ?? g.timeout_ms)) &&
            Number(g.timeoutMs ?? g.timeout_ms) > 0
              ? { timeoutMs: String(g.timeoutMs ?? g.timeout_ms) }
              : {}),
            ...((g.continueOnFail ?? g.continue_on_fail) === true ? { continueOnFail: true } : {}),
          });
        }
        next.goals = parsedGoals;
      }
      if (next.guards.length === 0 && Array.isArray(raw.guards)) {
        const parsedGuards: GuardDraft[] = [];
        for (const item of raw.guards) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const g = item as Record<string, unknown>;
          const metric = typeof g.metric === "string" ? g.metric.trim() : "";
          const rawVal = g.value;
          const value =
            typeof rawVal === "number" && Number.isFinite(rawVal)
              ? String(rawVal)
              : typeof rawVal === "string"
                ? rawVal.trim()
                : "";
          if (!metric || !value) continue;
          const rawOp = typeof g.op === "string" ? g.op.trim() : "";
          const op = GUARD_OPS.includes(rawOp as Api.GuardOp) ? (rawOp as Api.GuardOp) : "<=";
          parsedGuards.push({
            key: nextRowKey("guard"),
            metric,
            op,
            value,
            label: typeof g.label === "string" ? g.label : "",
          });
        }
        next.guards = parsedGuards;
      }
      if (typeof raw.thesis === "string") next.thesis = raw.thesis;
      if (next.mode === "research" && !next.objective && typeof raw.topic === "string") {
        next.objective = raw.topic;
      }
      const rawRrp = raw.requireRemotePush ?? raw.require_remote_push;
      if (typeof rawRrp === "boolean") next.requireRemotePush = rawRrp;

      if (raw.score && typeof raw.score === "object" && !Array.isArray(raw.score)) {
        const sc = raw.score as Record<string, unknown>;
        if (typeof sc.target === "number" && Number.isFinite(sc.target)) {
          next.scoreTarget = String(sc.target);
        }
        const top = sc.targetOp ?? sc.target_op;
        if (typeof top === "string" && GUARD_OPS.includes(top as Api.GuardOp)) {
          next.scoreTargetOp = top as Api.GuardOp;
        }
      }
      if (raw.limits && typeof raw.limits === "object" && !Array.isArray(raw.limits)) {
        const lim = raw.limits as Record<string, unknown>;
        const mfa = lim.maxFailedAttempts ?? lim.max_failed_attempts;
        if (typeof mfa === "number" && Number.isInteger(mfa) && mfa > 0) {
          next.maxFailedAttempts = String(mfa);
        }
      }
      if (raw.research && typeof raw.research === "object" && !Array.isArray(raw.research)) {
        const res = raw.research as Record<string, unknown>;
        const minDur = res.minDurationMs ?? res.min_duration_ms;
        const cool = res.noProgressCooldownMs ?? res.no_progress_cooldown_ms;
        const tg = res.targetGrade ?? res.target_grade;
        const allow = res.allowAgentProposedQuestions ?? res.allow_agent_proposed_questions;
        next.research = {
          minDurationMs:
            typeof minDur === "number" && Number.isInteger(minDur) && minDur >= 0
              ? minDur
              : undefined,
          noProgressCooldownMs:
            typeof cool === "number" && Number.isInteger(cool) && cool >= 0 ? cool : undefined,
          ...(isValidAnswerGrade(tg) ? { targetGrade: tg } : {}),
          ...(typeof allow === "boolean" ? { allowAgentProposedQuestions: allow } : {}),
        };
      }
      const rawResQs =
        raw.research &&
        typeof raw.research === "object" &&
        !Array.isArray(raw.research) &&
        Array.isArray((raw.research as Record<string, unknown>).questions)
          ? ((raw.research as Record<string, unknown>).questions as unknown[])
          : Array.isArray(raw.questions)
            ? raw.questions
            : null;
      if (rawResQs) {
        const parsedQs: ResearchQuestionDraft[] = [];
        const plainQs: string[] = [];
        for (let i = 0; i < rawResQs.length; i += 1) {
          const item = rawResQs[i];
          if (typeof item === "string") {
            const text = item.trim();
            if (!text) continue;
            plainQs.push(text);
            parsedQs.push({
              key: nextRowKey("rq"),
              id: `q${parsedQs.length + 1}`,
              text,
              kind: "question",
            });
          } else if (item && typeof item === "object" && !Array.isArray(item)) {
            const q = item as Record<string, unknown>;
            const text = typeof q.text === "string" ? q.text.trim() : "";
            if (!text) continue;
            plainQs.push(text);
            const rawTg = q.targetGrade ?? q.target_grade;
            parsedQs.push({
              key: nextRowKey("rq"),
              id: typeof q.id === "string" && q.id.trim() ? q.id.trim() : `q${parsedQs.length + 1}`,
              text,
              kind: isValidResearchQuestionKind(q.kind) ? q.kind : "question",
              ...(isValidAnswerGrade(rawTg) ? { targetGrade: rawTg } : {}),
            });
          }
        }
        next.researchQuestions = parsedQs;
        next.questions = plainQs.join("\n");
      }
      if (raw.judge && typeof raw.judge === "object" && !Array.isArray(raw.judge)) {
        const j = raw.judge as Record<string, unknown>;
        const rawS1 = j.system1 ?? j.system_1;
        if (rawS1 && typeof rawS1 === "object" && !Array.isArray(rawS1)) {
          const s1 = rawS1 as Record<string, unknown>;
          const mode: System1ModeDraft =
            s1.mode === "prejudge" || s1.mode === "replace" ? s1.mode : "off";
          const target: System1TargetDraft =
            s1.target === "reviewer" || s1.target === "auditor" || s1.target === "both"
              ? s1.target
              : "both";
          const rawJudgeId = s1.judgeId ?? s1.judge_id;
          const rawPass = s1.passThreshold ?? s1.pass_threshold;
          const rawFail = s1.failThreshold ?? s1.fail_threshold;
          next.system1 = {
            mode,
            target,
            judgeId: typeof rawJudgeId === "string" ? rawJudgeId : "",
            passThreshold:
              typeof rawPass === "number" && Number.isFinite(rawPass) ? String(rawPass) : "",
            failThreshold:
              typeof rawFail === "number" && Number.isFinite(rawFail) ? String(rawFail) : "",
          };
        }
      }
    }
  } catch {
    // Keep partial structured draft if raw YAML is temporarily incomplete during editing.
  }

  return next;
}

export interface AppliedGuidedDraftPatch {
  readonly draft: StructuredDraft;
  readonly pools?: readonly Api.ResourcePoolEntry[];
  readonly parallelism?: Api.RunParallelismConfig;
  readonly useRawYaml: boolean;
}

export function applyGuidedDraftPatch(
  prevDraft: StructuredDraft,
  patch: GuidedCampaignDraftPatch,
): AppliedGuidedDraftPatch {
  const fallbackBase: StructuredDraft = {
    ...INITIAL_DRAFT,
    name: prevDraft.name,
    live: prevDraft.live,
    ...(patch.name ? { name: patch.name } : {}),
    ...(patch.repoUrl !== undefined ? { repoUrl: patch.repoUrl } : { repoUrl: prevDraft.repoUrl }),
    ...(patch.live !== undefined ? { live: patch.live } : {}),
  };
  const parsed = parseYamlToStructured(patch.yaml, fallbackBase, {
    preserveLive: patch.live === undefined,
  });
  if (patch.name) parsed.name = patch.name;
  if (patch.repoUrl !== undefined) parsed.repoUrl = patch.repoUrl;
  else if (parsed.mode === "research" && !/^\s*repo\s*:/m.test(patch.yaml)) parsed.repoUrl = "";
  if (patch.live !== undefined) parsed.live = patch.live;
  const poolExtras = parsePoolsAndParallelismFromYaml(patch.yaml);
  const useRawYaml = /^\s*(?:cases|limits)\s*:/m.test(patch.yaml);
  return {
    draft: parsed,
    ...(poolExtras.pools ? { pools: poolExtras.pools } : {}),
    ...(poolExtras.parallelism !== undefined ? { parallelism: poolExtras.parallelism } : {}),
    useRawYaml,
  };
}

export function isDefaultModel(
  m: Api.RunModelConfig,
  ps: readonly Api.ProviderRecord[],
  cat?: readonly Api.ProviderCatalogItem[],
) {
  const [def, d] = [defaultProviderFor(ps), m.default];
  if (!def || !d?.modelId) return true;
  const split = Boolean(m.fallback?.modelId || countRoleOverrides(m) > 0);
  return (
    (!d.providerId || d.providerId === def.id) &&
    d.modelId === defaultModelFor(def, cat) &&
    formatEffort(d.effort) === formatEffort(def.defaultEffort) &&
    !split
  );
}

export function hasAnyModelConfig(m: Api.RunModelConfig): boolean {
  return Boolean(
    m.default?.modelId || m.default?.providerId || m.fallback?.modelId || countRoleOverrides(m) > 0,
  );
}

function formatMetricSpecFlow(m: MetricDraft): string | null {
  const key = m.metric.trim();
  if (!key) return null;
  const parts = [`metric: ${yamlScalar(key, true)}`, `direction: ${m.direction}`];
  if (m.unit.trim()) parts.push(`unit: ${yamlScalar(m.unit.trim(), true)}`);
  if (m.label.trim()) parts.push(`label: ${yamlScalar(m.label.trim(), true)}`);
  return `{ ${parts.join(", ")} }`;
}

function formatGuardFlow(g: GuardDraft): string | null {
  const key = g.metric.trim();
  const num = g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN;
  if (!key || !Number.isFinite(num)) return null;
  const parts = [
    `metric: ${yamlScalar(key, true)}`,
    `op: ${JSON.stringify(g.op)}`,
    `value: ${num}`,
  ];
  if (g.label.trim()) parts.push(`label: ${yamlScalar(g.label.trim(), true)}`);
  return `{ ${parts.join(", ")} }`;
}

function formatGoalFlow(g: GoalRowDraft): string | null {
  const spec = goalRowDraftToSpec(g);
  if (!spec) return null;
  const parts = [`id: ${yamlScalar(spec.id, true)}`, `run: ${yamlScalar(spec.run, true)}`];
  if (spec.metric !== undefined && spec.op !== undefined && spec.value !== undefined) {
    parts.push(
      `metric: ${yamlScalar(spec.metric, true)}`,
      `op: ${JSON.stringify(spec.op)}`,
      `value: ${spec.value}`,
    );
  }
  if (spec.kind && spec.kind !== "deterministic") {
    parts.push(`kind: ${yamlScalar(spec.kind, true)}`);
  }
  if (spec.hidden) parts.push("hidden: true");
  if (spec.watchPaths && spec.watchPaths.length > 0) {
    parts.push(`watchPaths: [${spec.watchPaths.map((p) => yamlScalar(p, true)).join(", ")}]`);
  }
  if (spec.rubric) parts.push(`rubric: ${yamlScalar(spec.rubric, true)}`);
  if (spec.judgeId) parts.push(`judgeId: ${yamlScalar(spec.judgeId, true)}`);
  if (spec.timeoutMs !== undefined && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0) {
    parts.push(`timeoutMs: ${Math.round(spec.timeoutMs)}`);
  }
  if (spec.continueOnFail) parts.push("continueOnFail: true");
  if (spec.review) parts.push("review: true");
  return `{ ${parts.join(", ")} }`;
}

function formatResearchQuestionFlow(q: ResearchQuestionDraft, index: number): string | null {
  const text = q.text.trim();
  if (!text) return null;
  const id = q.id.trim() || `q${index + 1}`;
  const parts = [`id: ${yamlScalar(id, true)}`, `text: ${yamlScalar(text, true)}`];
  if (q.kind && q.kind !== "question") parts.push(`kind: ${q.kind}`);
  if (q.targetGrade) parts.push(`targetGrade: ${q.targetGrade}`);
  return `{ ${parts.join(", ")} }`;
}

function formatDeviceFractionFlow(d: Api.DeviceFractionSpec): string {
  const parts = [`deviceId: ${yamlScalar(d.deviceId, true)}`];
  if (d.gpuShare !== undefined && Number.isFinite(d.gpuShare)) {
    parts.push(`gpuShare: ${d.gpuShare}`);
  }
  if (d.gpuMilliShare !== undefined && Number.isInteger(d.gpuMilliShare)) {
    parts.push(`gpuMilliShare: ${d.gpuMilliShare}`);
  }
  if (d.gpuMemoryMb !== undefined && d.gpuMemoryMb > 0) {
    parts.push(`gpuMemoryMb: ${Math.round(d.gpuMemoryMb)}`);
  }
  if (d.isolationPreference) {
    parts.push(`isolationPreference: ${d.isolationPreference}`);
  }
  return `{ ${parts.join(", ")} }`;
}

function formatResourcePoolFlow(pool: Api.ResourcePoolEntry): string {
  const roleStr = Api.isLanePoolRole(pool.role)
    ? `{ laneId: ${yamlScalar(pool.role.laneId, true)} }`
    : pool.role;
  const parts = [`poolId: ${yamlScalar(pool.poolId, true)}`, `role: ${roleStr}`];
  if (pool.machineId?.trim()) parts.push(`machineId: ${yamlScalar(pool.machineId.trim(), true)}`);
  if (pool.cpuCores !== undefined && pool.cpuCores > 0) parts.push(`cpuCores: ${pool.cpuCores}`);
  if (pool.cpuCoreClass && pool.cpuCoreClass !== "any") {
    parts.push(`cpuCoreClass: ${yamlScalar(pool.cpuCoreClass, true)}`);
  }
  if (pool.cpuSmtPolicy) {
    parts.push(`cpuSmtPolicy: ${yamlScalar(pool.cpuSmtPolicy, true)}`);
  }
  if (pool.cpuSet?.trim()) {
    parts.push(`cpuSet: ${yamlScalar(pool.cpuSet.trim(), true)}`);
  }
  if (pool.memoryMb !== undefined && pool.memoryMb > 0) {
    parts.push(`memoryMb: ${Math.round(pool.memoryMb)}`);
  }
  if (pool.diskMb !== undefined && pool.diskMb > 0) {
    parts.push(`diskMb: ${Math.round(pool.diskMb)}`);
  }
  if (pool.gpuShare !== undefined && Number.isFinite(pool.gpuShare) && pool.gpuShare >= 0) {
    parts.push(`gpuShare: ${pool.gpuShare}`);
  }
  if (pool.gpuMemoryMb !== undefined && pool.gpuMemoryMb > 0) {
    parts.push(`gpuMemoryMb: ${Math.round(pool.gpuMemoryMb)}`);
  }
  if (pool.deviceIds && pool.deviceIds.length > 0) {
    parts.push(`deviceIds: [${pool.deviceIds.map((id) => yamlScalar(id, true)).join(", ")}]`);
  }
  if (pool.devices && pool.devices.length > 0) {
    parts.push(`devices: [${pool.devices.map(formatDeviceFractionFlow).join(", ")}]`);
  }
  if (pool.attachedDevices && pool.attachedDevices.length > 0) {
    parts.push(
      `attachedDevices: [${pool.attachedDevices.map((id) => yamlScalar(id, true)).join(", ")}]`,
    );
  }
  if (pool.isolationPreference && pool.isolationPreference !== "auto") {
    parts.push(`isolationPreference: ${pool.isolationPreference}`);
  }
  return `{ ${parts.join(", ")} }`;
}

function formatExperimentDemandFlow(d?: Api.ExperimentDemand): string | null {
  if (!d) return null;
  const parts: string[] = [];
  if (d.cpuCores !== undefined && d.cpuCores > 0) parts.push(`cpuCores: ${d.cpuCores}`);
  if (d.memoryMb !== undefined && d.memoryMb > 0) parts.push(`memoryMb: ${Math.round(d.memoryMb)}`);
  if (d.diskMb !== undefined && d.diskMb > 0) parts.push(`diskMb: ${Math.round(d.diskMb)}`);
  if (d.gpuShare !== undefined && Number.isFinite(d.gpuShare) && d.gpuShare >= 0) {
    parts.push(`gpuShare: ${d.gpuShare}`);
  }
  if (d.gpuMemoryMb !== undefined && d.gpuMemoryMb > 0) {
    parts.push(`gpuMemoryMb: ${Math.round(d.gpuMemoryMb)}`);
  }
  if (d.attachedDevices && d.attachedDevices.length > 0) {
    parts.push(
      `attachedDevices: [${d.attachedDevices.map((id) => yamlScalar(id, true)).join(", ")}]`,
    );
  }
  if (d.exclusiveDevice !== undefined) {
    parts.push(`exclusiveDevice: ${d.exclusiveDevice ? "true" : "false"}`);
  }
  return parts.length > 0 ? `{ ${parts.join(", ")} }` : null;
}

export function renderParallelismYamlLines(parallelism?: Api.RunParallelismConfig): string[] {
  if (!parallelism) return [];
  const body: string[] = [];
  if (parallelism.workerLanes !== undefined && parallelism.workerLanes >= 1) {
    body.push(`  workerLanes: ${Math.round(parallelism.workerLanes)}`);
  }
  if (parallelism.judgeConcurrency !== undefined && parallelism.judgeConcurrency >= 1) {
    body.push(`  judgeConcurrency: ${Math.round(parallelism.judgeConcurrency)}`);
  }
  const expFlow = formatExperimentDemandFlow(parallelism.experimentDemand);
  if (expFlow) body.push(`  experimentDemand: ${expFlow}`);
  const workFlow = formatExperimentDemandFlow(parallelism.workerDemand);
  if (workFlow) body.push(`  workerDemand: ${workFlow}`);
  const judgeFlow = formatExperimentDemandFlow(parallelism.judgeDemand);
  if (judgeFlow) body.push(`  judgeDemand: ${judgeFlow}`);
  if (parallelism.laneSubmitPolicy) {
    body.push(`  laneSubmitPolicy: ${parallelism.laneSubmitPolicy}`);
  }
  if (parallelism.allowSharedJudgeTiming) {
    body.push("  allowSharedJudgeTiming: true");
  }
  return body.length > 0 ? ["parallelism:", ...body] : [];
}

function renderSystem1YamlLines(s1: System1JudgeDraft): string[] {
  if (s1.mode === "off") return [];
  const parts = [`mode: ${s1.mode}`, `target: ${s1.target}`];
  if (s1.judgeId.trim()) parts.push(`judgeId: ${yamlScalar(s1.judgeId.trim(), true)}`);
  const pass = parseSystem1Threshold(s1.passThreshold);
  const fail = parseSystem1Threshold(s1.failThreshold);
  const thresholdsValid = pass === undefined || fail === undefined || fail <= pass;
  if (thresholdsValid) {
    if (pass !== undefined) parts.push(`passThreshold: ${pass}`);
    if (fail !== undefined) parts.push(`failThreshold: ${fail}`);
  }
  return ["judge:", `  system1: { ${parts.join(", ")} }`];
}

export type BootstrapExplanation = Readonly<{
  willBootstrap: boolean;
  reasons: readonly string[];
  setupIncomplete: boolean;
  setupBlockers: readonly string[];
  statusLabel: string;
}>;

const EMPTY_BOOTSTRAP_EXPLANATION: BootstrapExplanation = {
  willBootstrap: false,
  reasons: [],
  setupIncomplete: false,
  setupBlockers: [],
  statusLabel: "",
};

export function explainYamlBootstrap(
  yaml: string,
  fallbackDraft?: StructuredDraft,
): BootstrapExplanation {
  const m = yaml.trim() ? parseCampaignYaml(yaml.trim()).manifest : undefined;
  if (!m && !fallbackDraft) return EMPTY_BOOTSTRAP_EXPLANATION;
  const mode: CampaignMode = m?.mode ?? fallbackDraft?.mode ?? "hill_climb";
  const modeReqs = Api.resolveModeRuntimeRequirements(mode);
  const hasObjective = Boolean((m ? m.objective : fallbackDraft?.objective)?.trim());
  const hasBootstrapRuntime = Boolean(
    modeReqs.supportsBootstrapRuntime &&
      (m ? m.runtime?.bootstrap === true : fallbackDraft?.runtime.bootstrap),
  );
  const hasGoals = m
    ? Boolean(m.goals?.length)
    : Boolean(fallbackDraft?.goals.some((g) => Boolean(g.id.trim() && g.run.trim())));
  const hasRun = Boolean((m ? m.run : fallbackDraft?.run)?.trim());
  const missingGoals = mode === "goal" && !hasGoals;
  const missingRun = mode === "hill_climb" && !hasRun;
  const reasons: string[] = [];
  const setupBlockers: string[] = [];
  if (missingGoals) {
    setupBlockers.push('Add at least one concrete goal milestone in "goals:"');
    if (hasObjective) {
      reasons.push('Goal campaign has an objective but no "goals" milestones defined');
    }
  }
  if (missingRun) {
    setupBlockers.push('Add a concrete measure/run command in "run:"');
    if (hasObjective) {
      reasons.push('Hill-Climb campaign has an objective but no "run" command defined');
    }
  }
  if (hasBootstrapRuntime) {
    reasons.unshift("runtime.bootstrap: true is set");
    setupBlockers.push('Remove "runtime.bootstrap: true" and set an explicit runtime');
  }
  return {
    willBootstrap: reasons.length > 0,
    reasons,
    setupIncomplete: setupBlockers.length > 0,
    setupBlockers,
    statusLabel: missingGoals
      ? "Needs goals"
      : missingRun
        ? "Needs run command"
        : hasBootstrapRuntime
          ? "Setup incomplete"
          : "",
  };
}

export function willDraftCommandBootstrap(d: StructuredDraft): boolean {
  if (!d.objective.trim()) return false;
  if (d.mode === "hill_climb") return !d.run.trim();
  if (d.mode === "goal") return !d.goals.some((g) => g.id.trim() && g.run.trim());
  return false;
}

export function willDraftBootstrap(d: StructuredDraft): boolean {
  const modeReqs = Api.resolveModeRuntimeRequirements(d.mode);
  if (modeReqs.supportsBootstrapRuntime && d.runtime.bootstrap) return true;
  return willDraftCommandBootstrap(d);
}

export function buildStructuredYaml(
  d: StructuredDraft,
  allocation: Api.ResourceAllocation = {},
  models: Api.RunModelConfig = {},
  ps: readonly Api.ProviderRecord[] = [],
  cat?: readonly Api.ProviderCatalogItem[],
  knowledge: KnowledgeDraft = EMPTY_KNOWLEDGE,
  parallelism?: Api.RunParallelismConfig,
): string {
  const modeReqs = Api.resolveModeRuntimeRequirements(d.mode);
  const needsDevice = modeReqs.devicePolicy !== "none";
  const needsWall = modeReqs.wallPolicy !== "none";
  const lines: string[] = [];
  lines.push(`name: ${yamlScalar(d.name.trim() || "my-campaign")}`);
  lines.push(`mode: ${d.mode}`);
  if (needsDevice) {
    lines.push(`device: ${yamlScalar(d.device.trim() || "cpu")}`);
  }
  if (d.repoUrl.trim()) lines.push(`repo: ${yamlScalar(d.repoUrl.trim())}`);
  if (d.baseRef?.trim()) lines.push(`base_ref: ${yamlScalar(d.baseRef.trim())}`);

  if (modeReqs.supportsRuntimeConfig) {
    lines.push(
      ...renderRuntimeYamlLines(d.runtime, {
        allowBootstrap: Boolean(modeReqs.supportsBootstrapRuntime),
      }),
    );
  }

  if (needsWall) {
    const omitCommandsForBootstrap = willDraftCommandBootstrap(d);
    if (d.objective.trim()) {
      lines.push(`objective: ${yamlScalar(d.objective.trim())}`);
    }
    if (d.build.trim()) lines.push(`build: ${yamlScalar(d.build.trim())}`);
    if (d.mode === "hill_climb" && d.run.trim()) {
      lines.push(`run: ${yamlScalar(d.run.trim())}`);
    }
    if (d.check.trim()) lines.push(`check: ${yamlScalar(d.check.trim())}`);
    if (d.mode === "hill_climb") {
      if (d.casesBlock.trim()) {
        lines.push("cases:");
        for (const l of d.casesBlock.split(/\r?\n/)) lines.push(l);
      }
      const metric = d.metric.trim() || "time_ms";
      if (!omitCommandsForBootstrap) {
        const scoreParts = [`metric: ${yamlScalar(metric, true)}`, `direction: ${d.direction}`];
        if (d.maxBlocks === 6 || d.maxBlocks === 8) {
          scoreParts.push(`maxBlocks: ${d.maxBlocks}`);
        }
        const targetRaw = d.scoreTarget.trim();
        const targetNum = targetRaw !== "" ? Number(targetRaw) : Number.NaN;
        if (Number.isFinite(targetNum)) {
          scoreParts.push(`target: ${targetNum}`);
          if (d.scoreTargetOp && GUARD_OPS.includes(d.scoreTargetOp)) {
            scoreParts.push(`targetOp: ${JSON.stringify(d.scoreTargetOp)}`);
          }
        }
        lines.push(`score: { ${scoreParts.join(", ")} }`);
      }
      const secFlows = d.secondaryMetrics.map(formatMetricSpecFlow).filter(Boolean) as string[];
      if (secFlows.length > 0) {
        lines.push("secondaryMetrics:");
        for (const f of secFlows) lines.push(`  - ${f}`);
      }
      const infoFlows = d.tertiaryMetrics.map(formatMetricSpecFlow).filter(Boolean) as string[];
      if (infoFlows.length > 0) {
        lines.push("informationalMetrics:");
        for (const f of infoFlows) lines.push(`  - ${f}`);
      }
    }
    const guardFlows = d.guards.map(formatGuardFlow).filter(Boolean) as string[];
    if (guardFlows.length > 0) {
      lines.push("guards:");
      for (const f of guardFlows) lines.push(`  - ${f}`);
    }
    if (d.mode === "hill_climb") {
      const mfaRaw = d.maxFailedAttempts.trim();
      const mfa = mfaRaw ? Number.parseInt(mfaRaw, 10) : Number.NaN;
      if (Number.isInteger(mfa) && mfa > 0 && String(mfa) === mfaRaw) {
        lines.push("limits:");
        lines.push(`  maxFailedAttempts: ${mfa}`);
      }
    }
    if (d.mode === "goal" && !omitCommandsForBootstrap) {
      const goalFlows = d.goals.map(formatGoalFlow).filter(Boolean) as string[];
      if (goalFlows.length > 0) {
        lines.push("goals:");
        for (const f of goalFlows) lines.push(`  - ${f}`);
      }
    }
    const branch = d.gitBranch.trim();
    if (d.gitMode === "none") {
      lines.push("git: { onChampion: none }");
    } else if (branch) {
      lines.push(`git: { onChampion: ${d.gitMode}, branch: ${yamlScalar(branch, true)} }`);
    } else {
      lines.push(`git: { onChampion: ${d.gitMode} }`);
    }
  } else {
    const resObj = d.objective.trim() || d.topic.trim();
    if (resObj) lines.push(`objective: ${yamlScalar(resObj)}`);
    if (d.thesis.trim()) lines.push(`thesis: ${yamlScalar(d.thesis.trim())}`);
    const structuredQs = d.researchQuestions
      .map((q, idx) => formatResearchQuestionFlow(q, idx))
      .filter(Boolean) as string[];
    if (structuredQs.length > 0) {
      lines.push("questions:");
      for (const q of structuredQs) lines.push(`  - ${q}`);
    } else {
      const qs = d.questions
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (qs.length > 0) {
        lines.push("questions:");
        for (const q of qs) lines.push(`  - ${yamlScalar(q)}`);
      }
    }
    const researchBody: string[] = [];
    if (
      d.research.minDurationMs !== undefined &&
      Number.isInteger(d.research.minDurationMs) &&
      d.research.minDurationMs > 0
    ) {
      researchBody.push(`  minDurationMs: ${d.research.minDurationMs}`);
    }
    if (
      d.research.noProgressCooldownMs !== undefined &&
      Number.isInteger(d.research.noProgressCooldownMs) &&
      d.research.noProgressCooldownMs > 0
    ) {
      researchBody.push(`  noProgressCooldownMs: ${d.research.noProgressCooldownMs}`);
    }
    if (d.research.targetGrade) {
      researchBody.push(`  targetGrade: ${d.research.targetGrade}`);
    }
    if (d.research.allowAgentProposedQuestions !== undefined) {
      researchBody.push(
        `  allowAgentProposedQuestions: ${d.research.allowAgentProposedQuestions ? "true" : "false"}`,
      );
    }
    if (researchBody.length > 0) {
      lines.push("research:", ...researchBody);
    }
    const ss = d.seeds
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ss.length > 0) {
      lines.push("seeds:");
      for (const s of ss) lines.push(`  - ${yamlScalar(s)}`);
    }
    const branch = d.gitBranch.trim();
    if (d.repoUrl.trim() && branch && branch !== "thermite/champion") {
      lines.push(`git: { onChampion: none, branch: ${yamlScalar(branch, true)} }`);
    }
  }

  if (d.requireRemotePush) {
    lines.push("requireRemotePush: true");
  }

  const paths = parseEditablePathsInput(d.editablePaths);
  if (!isAllEditablePaths(paths)) {
    lines.push(`editable_paths: [${paths.map((p) => yamlScalar(p, true)).join(", ")}]`);
  }

  if (
    d.teacherIntervalMs !== undefined &&
    Number.isInteger(d.teacherIntervalMs) &&
    d.teacherIntervalMs >= 0 &&
    d.teacherIntervalMs !== Api.DEFAULT_TEACHER_INTERVAL_MS
  ) {
    lines.push(`teacher_interval_ms: ${d.teacherIntervalMs}`);
  }

  const system1Lines = renderSystem1YamlLines(d.system1);
  if (system1Lines.length > 0) {
    lines.push(...system1Lines);
  }

  if (!isDefaultModel(models, ps, cat)) {
    const flow = (s: Api.ModelSpec, preserveExplicitDefault = false) => {
      const k = s.providerKind || ps.find((p) => p.id === s.providerId)?.kind;
      const ef = preserveExplicitDefault
        ? s.effort
        : s.effort && s.effort !== "default"
          ? s.effort
          : undefined;
      return `{ ${[
        k && `provider_kind: ${yamlScalar(k, true)}`,
        s.modelId && `model: ${yamlScalar(s.modelId, true)}`,
        ef && `effort: ${yamlScalar(ef, true)}`,
      ]
        .filter(Boolean)
        .join(", ")} }`;
    };
    const rEnts = Object.entries(models.roles ?? {}).filter(
      ([k, v]) => k !== "planner" && hasModelSpecOverride(v),
    );
    const adv = models.advisors;
    const hasAdv = Boolean(
      adv &&
        ((adv.teachers && (adv.teachers.length > 1 || hasModelSpecOverride(adv.teachers[0]))) ||
          hasModelSpecOverride(adv.combiner) ||
          adv.combinerEnabled === false ||
          hasModelSpecOverride(adv.auditor) ||
          hasModelSpecOverride(adv.reviewer)),
    );
    if (!rEnts.length && !hasAdv && !models.fallback?.modelId && models.default?.modelId) {
      lines.push(`model: ${flow(models.default)}`);
    } else {
      lines.push("models:");
      if (models.default?.modelId) lines.push(`  default: ${flow(models.default)}`);
      if (models.fallback?.modelId) lines.push(`  fallback: ${flow(models.fallback, true)}`);
      if (rEnts.length) {
        lines.push("  roles:", ...rEnts.map(([k, v]) => `    ${k}: ${flow(v, true)}`));
      }
      if (hasAdv && adv) {
        lines.push("  advisors:");
        if (adv.teachers && (adv.teachers.length > 1 || hasModelSpecOverride(adv.teachers[0]))) {
          lines.push("    teachers:");
          for (const t of adv.teachers) {
            lines.push(`      - ${hasModelSpecOverride(t) ? flow(t, true) : "{}"}`);
          }
        }
        if (adv.teachers && adv.teachers.length >= 2) {
          if (adv.combinerEnabled === false) {
            lines.push("    combinerEnabled: false");
          } else if (hasModelSpecOverride(adv.combiner)) {
            lines.push(`    combiner: ${flow(adv.combiner, true)}`);
          }
        }
        if (hasModelSpecOverride(adv.auditor)) {
          lines.push(`    auditor: ${flow(adv.auditor, true)}`);
        }
        if (hasModelSpecOverride(adv.reviewer)) {
          lines.push(`    reviewer: ${flow(adv.reviewer, true)}`);
        }
      }
    }
  }

  if (needsDevice) {
    const hasPools = Boolean(allocation.pools && allocation.pools.length > 0);
    const hasMachines = Boolean(allocation.machines && allocation.machines.length > 0);
    if (hasPools || hasMachines) {
      lines.push("resources:");
      if (hasPools && allocation.pools) {
        lines.push("  pools:");
        for (const pool of allocation.pools) {
          lines.push(`    - ${formatResourcePoolFlow(pool)}`);
        }
      }
      if (hasMachines && allocation.machines) {
        lines.push("  machines:");
        for (const m of allocation.machines) {
          const parts = [`machineId: ${yamlScalar(m.machineId, true)}`];
          if (m.cpuCores !== undefined && m.cpuCores > 0) parts.push(`cpuCores: ${m.cpuCores}`);
          if (m.memoryMb !== undefined && m.memoryMb > 0)
            parts.push(`memoryMb: ${Math.round(m.memoryMb)}`);
          if (m.gpuCount !== undefined && m.gpuCount >= 0)
            parts.push(`gpuCount: ${Math.round(m.gpuCount)}`);
          if (m.gpuMemoryMb !== undefined && m.gpuMemoryMb > 0)
            parts.push(`gpuMemoryMb: ${Math.round(m.gpuMemoryMb)}`);
          lines.push(`    - { ${parts.join(", ")} }`);
        }
      }
    } else {
      const resEntries: string[] = [];
      if (allocation.cpuCores !== undefined && allocation.cpuCores > 0) {
        resEntries.push(`cpuCores: ${allocation.cpuCores}`);
      }
      if (allocation.memoryMb !== undefined && allocation.memoryMb > 0) {
        resEntries.push(`memoryMb: ${Math.round(allocation.memoryMb)}`);
      }
      if (allocation.gpuCount !== undefined && allocation.gpuCount > 0) {
        resEntries.push(`gpuCount: ${Math.round(allocation.gpuCount)}`);
      }
      if (allocation.gpuMemoryMb !== undefined && allocation.gpuMemoryMb > 0) {
        resEntries.push(`gpuMemoryMb: ${Math.round(allocation.gpuMemoryMb)}`);
      }
      if (allocation.machineId) {
        resEntries.push(`machineId: ${yamlScalar(allocation.machineId, true)}`);
      }
      if (resEntries.length > 0) {
        lines.push(`resources: { ${resEntries.join(", ")} }`);
      }
    }
  }

  const parallelismLines = renderParallelismYamlLines(parallelism);
  if (parallelismLines.length > 0) {
    lines.push(...parallelismLines);
  }

  const hasKb =
    knowledge.readableCollectionIds.length > 0 ||
    knowledge.briefingItemIds.length > 0 ||
    Boolean(knowledge.briefingText.trim());
  if (hasKb) {
    lines.push("knowledge:");
    if (knowledge.readableCollectionIds.length > 0) {
      lines.push(
        `  readable_collections: [${knowledge.readableCollectionIds.map((c) => yamlScalar(c, true)).join(", ")}]`,
      );
    }
    if (knowledge.briefingItemIds.length > 0) {
      lines.push(`  briefing_items: [${knowledge.briefingItemIds.join(", ")}]`);
    }
    if (knowledge.briefingText.trim()) {
      lines.push(`  briefing_text: ${yamlScalar(knowledge.briefingText.trim())}`);
    }
  }

  lines.push(`live: ${d.live ? "true" : "false"}`);
  return lines.join("\n");
}
