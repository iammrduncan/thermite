import { normalizeCampaignRuntime, parseSimpleYaml } from "@thermite/core/campaign";
import * as Api from "./api.ts";
import {
  countRoleOverrides,
  defaultModelFor,
  defaultProviderFor,
  formatEffort,
} from "./model-helpers.ts";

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
};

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

export function goalRowDraftToSpec(g: GoalRowDraft): Api.BootstrapGoalSpec | null {
  const id = g.id.trim();
  const run = g.run.trim();
  if (!id || !run) return null;
  const hasThreshold = isCompleteGoalThreshold(g);
  const watchPaths = parseWatchPathsInput(g.watchPaths);
  const rubric = g.rubric?.trim() ?? "";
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
  objective: string;
  build: string;
  run: string;
  check: string;
  metric: string;
  direction: GoalDirection;
  maxBlocks: HillClimbMaxBlocks;
  secondaryMetrics: MetricDraft[];
  tertiaryMetrics: MetricDraft[];
  guards: GuardDraft[];
  goals: GoalRowDraft[];
  teacherIntervalMs: number | undefined;
  gitMode: GitSyncMode;
  gitBranch: string;
  editablePaths: string;
  topic: string;
  questions: string;
  seeds: string;
  casesBlock: string;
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
  bootstrap: true,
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
  objective: "",
  build: "",
  run: "",
  check: "",
  metric: "time_ms",
  direction: "min",
  maxBlocks: 4,
  secondaryMetrics: [],
  tertiaryMetrics: [],
  guards: [],
  goals: [],
  teacherIntervalMs: undefined,
  gitMode: "push",
  gitBranch: "thermite/champion",
  editablePaths: "",
  topic: "",
  questions: "",
  seeds: "",
  casesBlock: "",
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

export function parseYamlToStructured(
  yaml: string,
  fallback: StructuredDraft,
  opts?: { preserveLive?: boolean },
): StructuredDraft {
  const next: StructuredDraft = {
    ...fallback,
    objective: "",
    build: "",
    run: "",
    check: "",
    maxBlocks: 4,
    secondaryMetrics: [],
    tertiaryMetrics: [],
    guards: [],
    goals: [],
    teacherIntervalMs: undefined,
    casesBlock: "",
    editablePaths: "",
    topic: "",
    questions: "",
    seeds: "",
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
    else if (key === "objective") next.objective = unquoteYaml(valRaw);
    else if (key === "build") next.build = unquoteYaml(valRaw);
    else if (key === "run") next.run = unquoteYaml(valRaw);
    else if (key === "check") next.check = unquoteYaml(valRaw);
    else if (key === "topic") next.topic = unquoteYaml(valRaw);
    else if (key === "teacherIntervalMs" || key === "teacher_interval_ms") {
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
    } else if (key === "tertiary_metrics" || key === "tertiaryMetrics") {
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
          });
        }
        next.goals = parsedGoals;
      }
    }
  } catch {
    // Keep partial structured draft if raw YAML is temporarily incomplete during editing.
  }

  return next;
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
  if (spec.review) parts.push("review: true");
  return `{ ${parts.join(", ")} }`;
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
        const maxBlocksPart =
          d.maxBlocks === 6 || d.maxBlocks === 8 ? `, maxBlocks: ${d.maxBlocks}` : "";
        lines.push(
          `score: { metric: ${yamlScalar(metric, true)}, direction: ${d.direction}${maxBlocksPart} }`,
        );
      }
      const secFlows = d.secondaryMetrics.map(formatMetricSpecFlow).filter(Boolean) as string[];
      if (secFlows.length > 0) {
        lines.push("secondary_metrics:");
        for (const f of secFlows) lines.push(`  - ${f}`);
      }
      const terFlows = d.tertiaryMetrics.map(formatMetricSpecFlow).filter(Boolean) as string[];
      if (terFlows.length > 0) {
        lines.push("tertiary_metrics:");
        for (const f of terFlows) lines.push(`  - ${f}`);
      }
    }
    const guardFlows = d.guards.map(formatGuardFlow).filter(Boolean) as string[];
    if (guardFlows.length > 0) {
      lines.push("guards:");
      for (const f of guardFlows) lines.push(`  - ${f}`);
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
    if (d.topic.trim()) lines.push(`topic: ${yamlScalar(d.topic.trim())}`);
    const qs = d.questions
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (qs.length > 0) {
      lines.push("questions:");
      for (const q of qs) lines.push(`  - ${yamlScalar(q)}`);
    }
    const ss = d.seeds
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ss.length > 0) {
      lines.push("seeds:");
      for (const s of ss) lines.push(`  - ${yamlScalar(s)}`);
    }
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

  if (!isDefaultModel(models, ps, cat)) {
    const flow = (s: Api.ModelSpec) => {
      const k = s.providerKind || ps.find((p) => p.id === s.providerId)?.kind;
      const ef = formatEffort(s.effort);
      return `{ ${[
        k && `provider_kind: ${yamlScalar(k, true)}`,
        s.modelId && `model: ${yamlScalar(s.modelId, true)}`,
        ef && `effort: ${yamlScalar(ef, true)}`,
      ]
        .filter(Boolean)
        .join(", ")} }`;
    };
    const rEnts = Object.entries(models.roles ?? {}).filter(
      ([k, v]) => k !== "planner" && Boolean(v?.modelId),
    );
    const adv = models.advisors;
    const hasAdv = Boolean(
      adv &&
        ((adv.teachers && (adv.teachers.length > 1 || adv.teachers[0]?.modelId)) ||
          adv.combiner?.modelId ||
          adv.combinerEnabled === false ||
          adv.auditor?.modelId ||
          adv.reviewer?.modelId),
    );
    if (!rEnts.length && !hasAdv && !models.fallback?.modelId && models.default?.modelId) {
      lines.push(`model: ${flow(models.default)}`);
    } else {
      lines.push("models:");
      if (models.default?.modelId) lines.push(`  default: ${flow(models.default)}`);
      if (models.fallback?.modelId) lines.push(`  fallback: ${flow(models.fallback)}`);
      if (rEnts.length) {
        lines.push("  roles:", ...rEnts.map(([k, v]) => `    ${k}: ${flow(v)}`));
      }
      if (hasAdv && adv) {
        lines.push("  advisors:");
        if (adv.teachers && (adv.teachers.length > 1 || adv.teachers[0]?.modelId)) {
          lines.push("    teachers:");
          for (const t of adv.teachers) {
            lines.push(`      - ${t.modelId ? flow(t) : "{}"}`);
          }
        }
        if (adv.teachers && adv.teachers.length >= 2) {
          if (adv.combinerEnabled === false) {
            lines.push("    combinerEnabled: false");
          } else if (adv.combiner?.modelId) {
            lines.push(`    combiner: ${flow(adv.combiner)}`);
          }
        }
        if (adv.auditor?.modelId) lines.push(`    auditor: ${flow(adv.auditor)}`);
        if (adv.reviewer?.modelId) lines.push(`    reviewer: ${flow(adv.reviewer)}`);
      }
    }
  }

  if (needsDevice) {
    if (allocation.machines && allocation.machines.length > 0) {
      lines.push("resources:");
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
