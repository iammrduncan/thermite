import {
  CAMPAIGN_DRAFT_ID_RE,
  CORE_ACTIONS,
  type CoreActionName,
  MAX_CAMPAIGN_DRAFT_YAML_BYTES,
  MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL,
  normalizeInboxItemRef,
  type OutputOf,
  type RegistrySource,
  type SystemPluginUpdateEntry,
  type TemplateSource,
  type TemplateSummary,
} from "@thermite/core/api";
import { explainTeacherBootstrap, parseCampaignYaml } from "@thermite/core/campaign";
import {
  type GitCredentialSummary,
  parseGitRemoteUrl,
  validateSafeRepoUrl,
} from "@thermite/core/git";
import { normalizeKbPath, validateKbPath } from "@thermite/core/kb";
import {
  deviceMatchesPool,
  type IdeaState,
  resolveModeRuntimeRequirements,
  validateMachineCpuPools,
} from "@thermite/core/machine";
import { PLUGIN_NAME_RE, SEMVER_RE } from "@thermite/core/plugin";
import { resolvePricingSettings } from "@thermite/core/providers";
import {
  classifyRunnerVersion,
  isVersionNewer,
  mergeSystemRegistriesSettings,
  type ReleasesRegistryV1,
  resolveLatestControlVersion,
  TEMPLATE_ID_RE,
} from "@thermite/core/registries";
import {
  AnalyticsQueryInputSchema,
  type AnalyticsRow,
  buildLogHistogramBuckets,
  buildPlane1GitClonePath,
  EXPLORER_EXPORT_CSV_COLUMNS,
  EXPLORER_EXPORT_CSV_COLUMNS_WITH_PAYLOADS,
  ExplorerExportRequestSchema,
  ExplorerViewSaveInputSchema,
  type FacetBucket,
  formatCsvRow,
  type LlmRequestSummary,
  type LogEntry,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ROWS,
  MAX_LOG_CONTENT_PREVIEW_CHARS,
  parseExcludeSpec,
  parseLogQuery,
  resolveAnalyticsTimeRange,
  resolveEffectiveTimeBucketSec,
} from "@thermite/core/telemetry";
import {
  createMockState,
  MOCK_MATMUL_YAML,
  type MockControlState,
  type MockKbItem,
  type MockupScenarioId,
} from "./scenarios.ts";

export interface MockRequestContext {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly body: unknown;
  readonly state: MockControlState;
}

export interface MockRouteResult {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export type MockRouteOverride = (ctx: MockRequestContext) => MockRouteResult | null | undefined;

export interface MockControlOptions {
  readonly scenario?: MockupScenarioId;
  readonly routeOverrides?: readonly MockRouteOverride[];
  readonly now?: () => number;
}

export interface MockControlController {
  readonly getState: () => MockControlState;
  readonly getScenario: () => MockupScenarioId;
  readonly reset: (scenario?: MockupScenarioId) => void;
  readonly setRouteOverrides: (next: readonly MockRouteOverride[]) => void;
  readonly handleRequest: (url: string, init?: RequestInit) => Promise<MockRouteResult | null>;
}

interface CompiledActionRoute {
  readonly name: CoreActionName;
  readonly method: string;
  readonly segments: readonly string[];
  readonly staticCount: number;
}

function compileCoreActionRoutes(): CompiledActionRoute[] {
  const routes: CompiledActionRoute[] = CORE_ACTIONS.map((def) => {
    const segments = def.http.path.replace(/^\/+|\/+$/g, "").split("/");
    const staticCount = segments.filter((s) => !s.startsWith(":")).length;
    return {
      name: def.name,
      method: def.http.method.toUpperCase(),
      segments,
      staticCount,
    };
  });
  // Static routes first so `/v1/machines/local-host` wins over `/v1/machines/:machineId`.
  routes.sort((a, b) => b.staticCount - a.staticCount || b.segments.length - a.segments.length);
  return routes;
}

const COMPILED_ROUTES = compileCoreActionRoutes();

function matchRoute(
  method: string,
  pathname: string,
): { name: CoreActionName; params: Record<string, string> } | null {
  const segs = pathname.replace(/^\/+|\/+$/g, "").split("/");
  for (const r of COMPILED_ROUTES) {
    if (r.method !== method || r.segments.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < r.segments.length; i += 1) {
      const pat = r.segments[i] ?? "";
      const val = segs[i] ?? "";
      if (pat.startsWith(":")) {
        params[pat.slice(1)] = decodeURIComponent(val);
      } else if (pat !== val) {
        ok = false;
        break;
      }
    }
    if (ok) return { name: r.name, params };
  }
  return null;
}

function parseQueryRecord(sp: URLSearchParams): Record<string, unknown> {
  const grouped = new Map<string, string[]>();
  for (const [k, v] of sp.entries()) {
    const list = grouped.get(k);
    if (list) list.push(v);
    else grouped.set(k, [v]);
  }
  const out: Record<string, unknown> = {};
  for (const [k, vals] of grouped.entries()) {
    if (vals.length > 1) {
      out[k] = vals;
      continue;
    }
    const raw = vals[0] ?? "";
    if (raw === "true") out[k] = true;
    else if (raw === "false") out[k] = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(raw)) out[k] = Number(raw);
    else out[k] = raw;
  }
  return out;
}

function normalizeUrl(raw: string): URL | null {
  const cleaned = raw.trim().replace(/^null(?=\/)/, "");
  if (cleaned.startsWith("/")) {
    return new URL(cleaned, "http://mockup.local");
  }
  try {
    return new URL(cleaned);
  } catch {
    return null;
  }
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function strArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.length > 0);
  if (typeof v === "string" && v.length > 0) return [v];
  return [];
}

function splitTokens(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const cleaned = part.trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function logFieldValue(entry: LogEntry, key: string): string | null {
  switch (key) {
    case "source":
      return entry.source;
    case "stream":
      return entry.stream;
    case "level":
      return entry.level;
    case "runId":
      return entry.runId;
    case "campaignId":
      return entry.campaignId;
    case "attemptId":
      return entry.attemptId;
    case "jobId":
      return entry.jobId;
    case "stepId":
      return entry.stepId;
    case "machineId":
      return entry.machineId;
    case "laneId":
      return entry.laneId;
    case "modelId":
      return entry.modelId;
    case "providerId":
      return entry.providerId;
    case "requestId":
      return entry.requestId;
    case "outcome":
      return entry.outcome;
    default:
      return null;
  }
}

function filterMockLogs(state: MockControlState, input: Record<string, unknown>): LogEntry[] {
  const sources = new Set(splitTokens(strArr(input.sources)));
  const streams = new Set(splitTokens(strArr(input.streams)));
  const levels = new Set(splitTokens(strArr(input.levels)));
  const exactFilters = new Map<string, Set<string>>();
  const addExact = (key: string, rawVal: string) => {
    const vals = splitTokens([rawVal]);
    if (!vals.length) return;
    if (key === "source") {
      for (const v of vals) sources.add(v);
      return;
    }
    if (key === "stream") {
      for (const v of vals) streams.add(v);
      return;
    }
    if (key === "level") {
      for (const v of vals) levels.add(v);
      return;
    }
    const existing = exactFilters.get(key) ?? new Set<string>();
    for (const v of vals) existing.add(v);
    exactFilters.set(key, existing);
  };

  for (const key of [
    "runId",
    "campaignId",
    "attemptId",
    "jobId",
    "stepId",
    "machineId",
    "laneId",
    "modelId",
    "providerId",
    "requestId",
    "outcome",
  ] as const) {
    const val = str(input[key]).trim();
    if (val) addExact(key, val);
  }

  const excludes: { key: string; values: string[] }[] = [];
  for (const raw of strArr(input.exclude)) {
    const spec = parseExcludeSpec(raw);
    if (spec) {
      excludes.push({
        key: spec.key,
        values: splitTokens([spec.value]).map((v) => v.toLowerCase()),
      });
    }
  }

  const parsedQ = parseLogQuery(str(input.q));
  for (const chip of parsedQ.include) {
    addExact(chip.key, chip.value);
  }
  for (const chip of parsedQ.exclude) {
    excludes.push({
      key: chip.key,
      values: splitTokens([chip.value]).map((v) => v.toLowerCase()),
    });
  }

  const fromMs =
    typeof input.fromMs === "number" && Number.isFinite(input.fromMs) ? input.fromMs : undefined;
  const toMs =
    typeof input.toMs === "number" && Number.isFinite(input.toMs) ? input.toMs : undefined;

  const matched = state.logs.filter((e) => {
    if (fromMs !== undefined && e.atMs < fromMs) return false;
    if (toMs !== undefined && e.atMs > toMs) return false;
    if (sources.size > 0 && !sources.has(e.source)) return false;
    if (streams.size > 0 && !streams.has(e.stream)) return false;
    if (levels.size > 0 && !levels.has(e.level)) return false;

    for (const [key, allowed] of exactFilters.entries()) {
      const actual = logFieldValue(e, key);
      if (!actual) return false;
      const ok = [...allowed].some((want) =>
        key === "attemptId" ? actual.startsWith(want) : actual === want,
      );
      if (!ok) return false;
    }

    for (const ex of excludes) {
      const actual = logFieldValue(e, ex.key);
      if (actual && ex.values.includes(actual.toLowerCase())) return false;
    }

    if (parsedQ.terms.length > 0 || parsedQ.excludedTerms.length > 0) {
      const hay = [
        e.message,
        e.runId ?? "",
        e.attemptId ?? "",
        e.stepId ?? "",
        e.modelId ?? "",
        e.providerId ?? "",
        e.machineId ?? "",
        e.outcome ?? "",
      ]
        .join(" ")
        .toLowerCase();
      for (const term of parsedQ.terms) {
        if (!hay.includes(term.toLowerCase())) return false;
      }
      for (const neg of parsedQ.excludedTerms) {
        if (hay.includes(neg.toLowerCase())) return false;
      }
    }

    return true;
  });

  const durationByReq = new Map(state.llmRequests.map((r) => [r.requestId, r.durationMs]));
  const sortMode = str(input.sort);
  const order = str(input.order, "desc");
  matched.sort((a, b) => {
    if (sortMode === "duration") {
      const da = a.requestId ? (durationByReq.get(a.requestId) ?? 0) : 0;
      const db = b.requestId ? (durationByReq.get(b.requestId) ?? 0) : 0;
      if (db !== da) return db - da;
    }
    if (order === "asc") return a.atMs - b.atMs || a.seq - b.seq;
    return b.atMs - a.atMs || b.seq - a.seq;
  });

  return matched;
}

function countFacets(values: readonly (string | undefined | null)[]): FacetBucket[] {
  const counts = new Map<string, number>();
  for (const v of values) {
    if (!v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({ value, count }));
}

function listTreeEntries(state: MockControlState, collectionId: string, prefixRaw: string) {
  const prefix = prefixRaw.replace(/^\/+|\/+$/g, "");
  const items = state.kbItems.filter((i) => i.collectionId === collectionId);
  const folders = new Map<string, number>();
  const files: OutputOf<"kb.tree">["entries"] = [];

  const col = state.kbCollections.find((c) => c.collectionId === collectionId);
  if (!prefix && col?.kind === "campaign") {
    const run = Object.values(state.runs).find((r) => r.campaignId === col.campaignId);
    const attCount = run ? (state.attemptsByRun[run.runId]?.length ?? 0) : 0;
    if (attCount > 0) {
      files.push({
        path: "attempt-log",
        name: "attempt-log",
        type: "folder",
        virtual: true,
        childCount: attCount,
      });
    }
  } else if (prefix === "attempt-log" && col?.kind === "campaign") {
    const run = Object.values(state.runs).find((r) => r.campaignId === col.campaignId);
    const atts = run ? (state.attemptsByRun[run.runId] ?? []) : [];
    for (const att of atts) {
      files.push({
        path: `attempt-log/${att.attemptId}.md`,
        name: `${att.attemptId}.md`,
        type: "file",
        itemId: `attempt-log:${att.attemptId}`,
        kind: "note",
        title: `${att.attemptId} — ${att.summary}`,
        virtual: true,
        updatedAt: att.createdAt,
      });
    }
    return files;
  }

  for (const item of items) {
    const itemPath = (item.path || `${item.itemId}.md`).replace(/^\/+|\/+$/g, "");
    if (prefix && !itemPath.startsWith(`${prefix}/`)) continue;
    const rel = prefix ? itemPath.slice(prefix.length + 1) : itemPath;
    const slash = rel.indexOf("/");
    if (slash >= 0) {
      const folderName = rel.slice(0, slash);
      const folderPath = prefix ? `${prefix}/${folderName}` : folderName;
      folders.set(folderPath, (folders.get(folderPath) ?? 0) + 1);
    } else {
      files.push({
        path: itemPath,
        name: rel,
        type: "file",
        itemId: item.itemId,
        kind: item.kind,
        title: item.title,
        updatedAt: item.updatedAt,
        sizeBytes: item.content.length,
      });
    }
  }

  const folderEntries: OutputOf<"kb.tree">["entries"] = [...folders.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([path, childCount]) => ({
      path,
      name: path.split("/").at(-1) ?? path,
      type: "folder",
      childCount,
    }));

  return [...folderEntries, ...files];
}

interface MockTemplateRecord extends TemplateSummary {
  readonly yaml: string;
}

const MOCK_CURATED_TEMPLATES: readonly MockTemplateRecord[] = [
  {
    id: "cuda-fp8-gemm",
    name: "FP8 CUDA GEMM Kernel",
    mode: "goal",
    categories: ["gpu-kernels"],
    tags: ["cuda", "fp8", "gemm"],
    summary:
      "Multi-goal kernel port: compile, unit tests, accuracy <= 1e-3, and >= 420 TFLOP/s target.",
    yamlUrl: "https://usethermite.com/examples/gpu-kernels/cuda-fp8-gemm/thermite.yaml",
    sha256: "740dd3f404d547d295df84a60e5d126f6d6607bb1501120ef1bcff0fdaaaac7a",
    device: "cuda",
    yaml: `name: cuda-fp8-gemm
mode: goal
device: cuda
editable_paths:
  - kernels/**
  - include/**
build: cmake --build build -j
check: ctest --test-dir build --output-on-failure
goals:
  - id: g_compile
    run: cmake --build build --target fp8_gemm
  - id: g_accuracy
    run: ./build/tests/test_accuracy --json
    metric: max_rel_err
    op: "<="
    value: 0.001
  - id: g_throughput
    run: ./build/bench/bench_fp8 --json
    metric: tflops
    op: ">="
    value: 420
`,
  },
  {
    id: "kv-cache-survey",
    name: "KV Cache Quantization Survey",
    mode: "research",
    categories: ["ml-research"],
    tags: ["llm", "quantization", "survey"],
    summary:
      "Long-horizon literature and hypothesis run comparing sub-4-bit KV quantization schemes.",
    yamlUrl: "https://usethermite.com/examples/ml-research/kv-cache-survey/thermite.yaml",
    sha256: "042e6db312d66fac91084af83b25f04340fa70f8c954dd35188f019981bc6a23",
    yaml: `name: kv-cache-quant-survey
mode: research
objective: Compare sub-4-bit KV cache quantization schemes for long-context decoding latency and perplexity drift.
thesis: Group-wise asymmetric 2-bit key quantization with residual FP8 sink tokens preserves >=99% recall at 128k context.
questions:
  - id: q_sink_tokens
    text: How many FP8 attention sink tokens prevent perplexity collapse at 128k context?
    kind: question
    target_grade: thorough
`,
  },
  {
    id: "llvm-pass-goal",
    name: "LLVM Loop Vectorizer Pass",
    mode: "goal",
    categories: ["compilers"],
    tags: ["llvm", "ir", "vectorize"],
    summary: "Reach deterministic codegen and benchmark speedup goals across IR fixtures.",
    yamlUrl: "https://usethermite.com/examples/compilers/llvm-pass-goal/thermite.yaml",
    sha256: "124d50490d4a44f7223bebe537dc90da85739291d363e9e1bb80658cd7d4b372",
    device: "cpu",
    yaml: `name: llvm-loop-vectorizer
mode: goal
device: cpu
editable_paths:
  - lib/Transforms/Vectorize/**
build: ninja -C build opt
goals:
  - id: g_lit
    run: llvm-lit build/test/Transforms/LoopVectorize
  - id: g_speedup
    run: ./scripts/bench_ir.py --json
    metric: geomean_speedup
    op: ">="
    value: 1.15
`,
  },
  {
    id: "matmul-cpu",
    name: "Matrix Multiply (CPU)",
    mode: "hill_climb",
    categories: ["cpu-systems"],
    tags: ["cpu", "c", "simd"],
    summary: "Optimize C GEMM inner loop for lower time_ms under a strict max_abs_err guard.",
    yamlUrl: "https://usethermite.com/examples/cpu-systems/matmul-cpu/thermite.yaml",
    sha256: "4724df7ef59833802cb78608e1c281eebfb5fd9563a7e54274bcce0226373ec6",
    device: "cpu",
    yaml: `name: matmul-cpu
mode: hill_climb
device: cpu
editable_paths:
  - src/matmul.c
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_abs_err
    op: "<="
    value: 1e-5
`,
  },
  {
    id: "rag-eval-synthesis",
    name: "Retrieval Reranking Study",
    mode: "research",
    categories: ["ml-research"],
    tags: ["retrieval", "rerank", "eval"],
    summary: "Structured hypothesis testing over hybrid BM25 + dense reranker recall trade-offs.",
    yamlUrl: "https://usethermite.com/examples/ml-research/rag-eval-synthesis/thermite.yaml",
    sha256: "504bf2460bd0ddcfad5f827bacf862d781f50eeb9801c312ae1fbbf77ba48035",
    yaml: `name: retrieval-reranking-study
mode: research
objective: Evaluate hybrid BM25 + dense reranker recall vs tail latency under strict p95 budgets.
thesis: Reciprocal rank fusion with a 22M cross-encoder top-20 rerank beats pure dense retrieval by >=4% nDCG@10.
questions:
  - id: q_rrf_k
    text: How sensitive is hybrid recall to the RRF k parameter on technical documentation corpora?
    kind: hypothesis
    target_grade: thorough
`,
  },
  {
    id: "rust-json-parser",
    name: "Zero-Copy Rust JSON Parser",
    mode: "hill_climb",
    categories: ["cpu-systems"],
    tags: ["rust", "cpu", "parser"],
    summary: "Maximize MB/s parse throughput while passing RFC 8259 conformance tests.",
    yamlUrl: "https://usethermite.com/examples/cpu-systems/rust-json-parser/thermite.yaml",
    sha256: "41371a8fdb6bf82ff7a92cbb423005dc26ab02680ddda957fc64ff5c4b1d1372",
    device: "cpu",
    yaml: `name: rust-json-parser
mode: hill_climb
device: cpu
editable_paths:
  - src/parser.rs
build: cargo build --release
check: cargo test --release
run: ./target/release/bench_json --json
score:
  metric: throughput_mbs
  direction: max
`,
  },
  {
    id: "triton-flash-attn",
    name: "Triton FlashAttention",
    mode: "hill_climb",
    categories: ["gpu-kernels"],
    tags: ["triton", "cuda", "attention"],
    summary: "Reduce forward+backward kernel latency with numerical equivalence guard.",
    yamlUrl: "https://usethermite.com/examples/gpu-kernels/triton-flash-attn/thermite.yaml",
    sha256: "92a88eaf476cba4742286e859625f1c46883344d25058349ed76ced3f2a00a25",
    device: "cuda",
    yaml: `name: triton-flash-attn
mode: hill_climb
device: cuda
editable_paths:
  - kernels/flash_attn.py
check: pytest tests/test_flash_attn.py -q
run: python bench/bench_flash.py --json
score:
  metric: latency_ms
  direction: min
`,
  },
];

const MOCK_TEMPLATE_CATEGORIES: readonly string[] = [
  ...new Set(MOCK_CURATED_TEMPLATES.flatMap((t) => t.categories)),
].sort();

function toTemplateSummary(record: MockTemplateRecord): TemplateSummary {
  const { yaml: _yaml, ...summary } = record;
  return summary;
}

function resolveMockTemplateSource(state: MockControlState): {
  source: TemplateSource;
  offlineMode: boolean;
} {
  const offlineMode = state.settings.registries.offlineMode;
  const enabled = state.settings.registries.templates.enabled;
  return {
    source: offlineMode || !enabled ? "bundled" : "remote",
    offlineMode,
  };
}

const MOCK_MIN_RUNNER_VERSION = "0.9.0";
const MOCK_RUNNER_UPGRADE_COMMAND =
  "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade";
const MOCK_CONTROL_UPGRADE_COMMAND = "thermite update";

const MOCK_PLUGIN_UPDATES: Readonly<
  Record<
    string,
    {
      readonly latestVersion: string;
      readonly updateSummary: string;
      readonly changelogUrl?: string;
      readonly restartRecommended: boolean;
    }
  >
> = {
  "p2p-webrtc": {
    latestVersion: "1.1.0",
    updateSummary: "Faster ICE restart recovery and DTLS reconnect telemetry.",
    changelogUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
    restartRecommended: true,
  },
  "knowledge-semantic": {
    latestVersion: "1.0.2",
    updateSummary: "Fixes chunk boundary split on fenced Markdown code blocks.",
    restartRecommended: false,
  },
  "machinelearning-models": {
    latestVersion: "1.2.0",
    updateSummary: "Adds resumable range download retries for multi-shard weights.",
    changelogUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
    restartRecommended: true,
  },
};

function seedMockWaveBState(state: MockControlState): void {
  const knownArtifactProviders = [
    ...new Set(state.machines.flatMap((m) => m.runtimeCapabilities?.artifactProviders ?? [])),
  ];
  state.machines = state.machines.map((m) => {
    const baseCaps = m.runtimeCapabilities;
    const nextCaps = baseCaps
      ? {
          ...baseCaps,
          availableArtifactProviders: baseCaps.availableArtifactProviders ?? [
            ...new Set([...knownArtifactProviders, ...(baseCaps.artifactProviders ?? [])]),
          ],
          artifactPluginsLocked: baseCaps.artifactPluginsLocked ?? false,
        }
      : undefined;
    return {
      ...m,
      runnerVersion: m.runnerVersion ?? (m.machineId === "m_gpu_b" ? "0.9.9" : state.version),
      ...(nextCaps ? { runtimeCapabilities: nextCaps } : {}),
    };
  });
}

const MAX_ARTIFACT_PLUGINS_PER_MACHINE = 16;

function handleSetMachineArtifactPlugins(
  state: MockControlState,
  machineId: string,
  rawPlugins: unknown,
  nowIso: string,
): MockRouteResult {
  const err = (status: number, code: string, message: string): MockRouteResult => ({
    status,
    body: { error: { code, message } },
  });
  if (!Array.isArray(rawPlugins)) {
    return err(400, "VALIDATION_ERROR", "artifactPlugins must be an array of plugin slugs.");
  }
  if (rawPlugins.length > MAX_ARTIFACT_PLUGINS_PER_MACHINE) {
    return err(
      400,
      "VALIDATION_ERROR",
      `At most ${MAX_ARTIFACT_PLUGINS_PER_MACHINE} artifact plugins may be configured per machine.`,
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of rawPlugins) {
    if (typeof item !== "string" || !PLUGIN_NAME_RE.test(item)) {
      return err(400, "VALIDATION_ERROR", `Invalid artifact plugin slug "${String(item)}".`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      normalized.push(item);
    }
  }
  const idx = state.machines.findIndex((m) => m.machineId === machineId);
  const mach = state.machines[idx];
  if (!mach) return err(404, "NOT_FOUND", `Machine "${machineId}" not found.`);
  if (mach.status === "offline" || mach.status === "retired") {
    return err(
      409,
      "CONFLICT",
      `Machine "${machineId}" is ${mach.status} and cannot update artifact providers.`,
    );
  }
  const caps = mach.runtimeCapabilities;
  if (caps?.artifactPluginsLocked === true) {
    return err(
      403,
      "FORBIDDEN",
      `Artifact providers on machine "${machineId}" are locked by runner policy (lockArtifactPlugins: true).`,
    );
  }
  if ((mach.activeJobs?.length ?? 0) > 0) {
    return err(
      409,
      "CONFLICT",
      `Machine "${machineId}" has active jobs holding mounts; wait for them to finish before changing artifact providers.`,
    );
  }
  const available = [...(caps?.availableArtifactProviders ?? caps?.artifactProviders ?? [])];
  const availableSet = new Set(available);
  for (const slug of normalized) {
    if (!availableSet.has(slug)) {
      return err(
        404,
        "NOT_FOUND",
        `Artifact provider plugin "${slug}" is not installed on runner "${machineId}".`,
      );
    }
  }
  const previousArtifactPlugins = [...(caps?.artifactProviders ?? [])];
  state.machines[idx] = {
    ...mach,
    runtimeCapabilities: {
      ...(caps ?? {}),
      artifactProviders: normalized,
      availableArtifactProviders: available,
      artifactPluginsLocked: Boolean(caps?.artifactPluginsLocked),
    },
  };
  return {
    body: {
      machineId,
      artifactPlugins: normalized,
      previousArtifactPlugins,
      availableArtifactProviders: available,
      updatedAt: nowIso,
    },
  };
}

function buildMockReleasesRegistry(nowIso: string): ReleasesRegistryV1 {
  return {
    schemaVersion: 1,
    generatedAt: nowIso,
    latest: "1.0.0-alpha.1",
    channels: {
      stable: null,
      prerelease: "1.0.0-alpha.1",
    },
    releases: [
      {
        version: "1.0.0-alpha.1",
        tag: "v1.0.0-alpha.1",
        publishedAt: nowIso,
        image: "ghcr.io/iammrduncan/thermite:v1.0.0-alpha.1",
        minRunnerVersion: MOCK_MIN_RUNNER_VERSION,
        notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
      },
    ],
  };
}

function enrichMockPlugin(
  plugin: MockControlState["plugins"][number],
  pluginsRegistryActive: boolean,
): OutputOf<"plugins.list">["plugins"][number] {
  const registrySource: RegistrySource = pluginsRegistryActive ? "remote" : "offline";
  const meta = MOCK_PLUGIN_UPDATES[plugin.name];
  const isBundledOrCore = Boolean(plugin.core || plugin.bundled);
  const updateAvailable =
    pluginsRegistryActive &&
    !isBundledOrCore &&
    Boolean(meta && isVersionNewer(meta.latestVersion, plugin.version));
  const latestVersion = pluginsRegistryActive && meta ? meta.latestVersion : plugin.version;
  return {
    ...plugin,
    core: plugin.core ?? false,
    bundled: plugin.bundled ?? false,
    bundledVersion: plugin.bundledVersion ?? "1.0.0",
    latestVersion,
    updateAvailable,
    updateSource: updateAvailable ? "remote" : "none",
    ...(updateAvailable && meta
      ? {
          updateSummary: meta.updateSummary,
          ...(meta.changelogUrl ? { changelogUrl: meta.changelogUrl } : {}),
        }
      : {}),
    registrySource,
    minThermite: "1.0.0-alpha.0",
    compatible: true,
    ...(plugin.restartRecommended ? { restartRecommended: true } : {}),
  };
}

function withCacheBustUiEntry(uiEntry: string | undefined, version: string): string | undefined {
  if (!uiEntry) return undefined;
  const base = uiEntry.split("?")[0] ?? uiEntry;
  return `${base}?v=${encodeURIComponent(version)}`;
}

function computePercentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0] ?? null;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  return lo === hi ? loVal : loVal + (hiVal - loVal) * (idx - lo);
}

function runMockAnalyticsQuery(
  state: MockControlState,
  rawInput: Record<string, unknown>,
  nowMs: number,
): MockRouteResult {
  const parsed = AnalyticsQueryInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid analytics query spec.",
          details: parsed.error.issues,
        },
      },
    };
  }
  const spec = parsed.data;
  const { fromMs, toMs } = resolveAnalyticsTimeRange(spec, nowMs);
  const effectiveBucketSec = resolveEffectiveTimeBucketSec(fromMs, toMs, spec.timeBucketSec);

  type RawItem = {
    readonly atMs: number;
    readonly dims: Readonly<Record<string, string | null>>;
    readonly nums: Readonly<Record<string, number | null>>;
  };

  const rawItems: RawItem[] = [];
  if (spec.dataset === "llm_requests") {
    for (const r of state.llmRequests) {
      if (r.startedAtMs < fromMs || r.startedAtMs > toMs) continue;
      rawItems.push({
        atMs: r.startedAtMs,
        dims: {
          model: r.modelId,
          provider: r.providerId,
          run_id: r.runId,
          campaign_id: r.campaignId,
          lane_id: r.laneId,
          role: r.role,
          status: r.httpStatus !== null ? String(r.httpStatus) : null,
          outcome: r.stopReason,
        },
        nums: {
          total_tokens: r.totalTokens,
          tokens_in: r.tokensIn,
          tokens_out: r.tokensOut,
          cache_read_tokens: r.cacheReadTokens,
          cache_write_tokens: r.cacheWriteTokens,
          reasoning_tokens: r.reasoningTokens,
          cost_usd: r.costUsd,
          duration_ms: r.durationMs,
          ttft_ms: r.ttftMs,
          request_bytes: r.requestBytes,
          response_bytes: r.responseBytes,
        },
      });
    }
  } else if (spec.dataset === "logs") {
    for (const l of state.logs) {
      if (l.atMs < fromMs || l.atMs > toMs) continue;
      rawItems.push({
        atMs: l.atMs,
        dims: {
          source: l.source,
          stream: l.stream,
          level: l.level,
          run_id: l.runId,
          campaign_id: l.campaignId,
          lane_id: l.laneId,
          machine_id: l.machineId,
          step_id: l.stepId,
        },
        nums: {
          line_count: 1,
          byte_count: l.message.length,
        },
      });
    }
  } else if (spec.dataset === "attempts") {
    for (const [runId, list] of Object.entries(state.attemptsByRun)) {
      const run = state.runs[runId];
      for (const a of list) {
        const atMs = Date.parse(a.createdAt ?? "") || nowMs;
        if (atMs < fromMs || atMs > toMs) continue;
        rawItems.push({
          atMs,
          dims: {
            run_id: runId,
            campaign_id: run?.campaignId ?? null,
            lane_id: a.laneId ?? null,
            model: a.model?.modelId ?? null,
            provider: a.model?.providerId ?? null,
            outcome: a.verdictOutcome ?? null,
            status: a.status,
          },
          nums: {
            primary_metric: typeof a.candidatePrimary === "number" ? a.candidatePrimary : null,
            score: typeof a.candidatePrimary === "number" ? a.candidatePrimary : null,
            metric_delta: typeof a.metricDelta === "number" ? a.metricDelta : null,
            tokens_in: typeof a.usage?.inputTokens === "number" ? a.usage.inputTokens : null,
            tokens_out: typeof a.usage?.outputTokens === "number" ? a.usage.outputTokens : null,
            cost_usd: typeof a.usage?.costUsd === "number" ? a.usage.costUsd : null,
          },
        });
      }
    }
  } else if (spec.dataset === "events") {
    for (const ev of state.events) {
      if (ev.at < fromMs || ev.at > toMs) continue;
      const run = ev.runId ? state.runs[ev.runId] : undefined;
      rawItems.push({
        atMs: ev.at,
        dims: {
          source: ev.type,
          run_id: ev.runId,
          campaign_id: run?.campaignId ?? null,
          machine_id: ev.machineId,
          outcome: typeof ev.payload.outcome === "string" ? ev.payload.outcome : null,
          status: null,
        },
        nums: {},
      });
    }
  } else if (spec.dataset === "machines") {
    for (const m of state.machines) {
      rawItems.push({
        atMs: nowMs,
        dims: {
          machine_id: m.machineId,
          source: "gpu_util_pct",
          run_id: null,
          campaign_id: null,
          status: m.status,
        },
        nums: {
          val_avg: m.status === "online" ? 72 : 0,
          val_max: m.status === "online" ? 91 : 0,
          val_min: m.status === "online" ? 45 : 0,
          val_sum: m.status === "online" ? 72 : 0,
          sample_count: 1,
        },
      });
    }
  }

  const filtered = rawItems.filter((item) => {
    for (const f of spec.filters) {
      const rawVal = f.field in item.dims ? item.dims[f.field] : item.nums[f.field];
      if (f.op === "eq") {
        if (String(rawVal ?? "") !== String(f.value)) return false;
      } else if (f.op === "neq") {
        if (String(rawVal ?? "") === String(f.value)) return false;
      } else if (f.op === "in") {
        const arr = Array.isArray(f.value) ? f.value : [];
        if (rawVal === null || rawVal === undefined || !arr.includes(String(rawVal))) return false;
      } else if (f.op === "not_in") {
        const arr = Array.isArray(f.value) ? f.value : [];
        if (rawVal !== null && rawVal !== undefined && arr.includes(String(rawVal))) return false;
      } else if (f.op === "gte") {
        if (typeof rawVal !== "number" || typeof f.value !== "number" || rawVal < f.value)
          return false;
      } else if (f.op === "lte") {
        if (typeof rawVal !== "number" || typeof f.value !== "number" || rawVal > f.value)
          return false;
      } else if (f.op === "contains") {
        if (
          typeof rawVal !== "string" ||
          typeof f.value !== "string" ||
          !rawVal.toLowerCase().includes(f.value.toLowerCase())
        ) {
          return false;
        }
      }
    }
    return true;
  });

  const groups = new Map<
    string,
    { bucketMs: number | null; dims: (string | null)[]; items: RawItem[] }
  >();
  for (const item of filtered) {
    const bucketMs =
      effectiveBucketSec !== null
        ? Math.floor(item.atMs / (effectiveBucketSec * 1000)) * (effectiveBucketSec * 1000)
        : null;
    const dims = spec.groupBy.map((d) => item.dims[d] ?? null);
    const key = JSON.stringify([bucketMs, ...dims]);
    const existing = groups.get(key);
    if (existing) existing.items.push(item);
    else groups.set(key, { bucketMs, dims, items: [item] });
  }

  const rows: AnalyticsRow[] = [];
  for (const grp of groups.values()) {
    const row: Record<string, string | number | null> = {};
    if (effectiveBucketSec !== null) row.bucket_ms = grp.bucketMs;
    for (let i = 0; i < spec.groupBy.length; i += 1) {
      const dim = spec.groupBy[i];
      if (dim) row[dim] = grp.dims[i] ?? null;
    }
    for (const m of spec.measures) {
      if (m.agg === "count" && !m.field) {
        row[m.alias] = grp.items.length;
        continue;
      }
      const nums = grp.items
        .map((it) => (m.field ? it.nums[m.field] : null))
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      if (m.agg === "count") row[m.alias] = nums.length;
      else if (nums.length === 0) row[m.alias] = null;
      else if (m.agg === "sum") row[m.alias] = nums.reduce((a, b) => a + b, 0);
      else if (m.agg === "avg") row[m.alias] = nums.reduce((a, b) => a + b, 0) / nums.length;
      else if (m.agg === "min") row[m.alias] = Math.min(...nums);
      else if (m.agg === "max") row[m.alias] = Math.max(...nums);
      else {
        const sorted = [...nums].sort((a, b) => a - b);
        row[m.alias] = computePercentile(sorted, m.agg === "p50" ? 0.5 : 0.95);
      }
    }
    rows.push(row);
  }

  if (spec.orderBy.length > 0) {
    rows.sort((a, b) => {
      for (const ord of spec.orderBy) {
        const va = a[ord.field];
        const vb = b[ord.field];
        if (va === vb) continue;
        if (va === null || va === undefined) return 1;
        if (vb === null || vb === undefined) return -1;
        const cmp =
          typeof va === "number" && typeof vb === "number"
            ? va - vb
            : String(va).localeCompare(String(vb));
        if (cmp !== 0) return ord.dir === "asc" ? cmp : -cmp;
      }
      return 0;
    });
  } else if (effectiveBucketSec !== null) {
    rows.sort((a, b) => Number(a.bucket_ms ?? 0) - Number(b.bucket_ms ?? 0));
  }

  const truncated = rows.length > spec.limit;
  return {
    body: {
      dataset: spec.dataset,
      effectiveBucketSec,
      fromMs,
      toMs,
      rows: truncated ? rows.slice(0, spec.limit) : rows,
      truncated,
    },
  };
}

interface MockLocalHostState {
  hostname: string;
  wallMode: "host" | "container";
  containerEngine: "docker" | "podman" | null;
  machineId?: string;
  allowedDevices: string[] | null;
}

const mockLocalHostStates = new WeakMap<MockControlState, MockLocalHostState>();

function getMockLocalHostState(state: MockControlState): MockLocalHostState {
  let existing = mockLocalHostStates.get(state);
  if (!existing) {
    const initialMachine = state.machines[0] ?? null;
    existing = {
      hostname: "local-host",
      wallMode: "container",
      containerEngine: "docker",
      ...(initialMachine ? { machineId: initialMachine.machineId } : {}),
      allowedDevices: null,
    };
    mockLocalHostStates.set(state, existing);
  }
  return existing;
}

function findMockLocalMachine(
  state: MockControlState,
  lh: MockLocalHostState,
): MockControlState["machines"][number] | null {
  const nonRetired = state.machines.filter((m) => m.status !== "retired");
  if (lh.machineId) {
    const byId = nonRetired.find((m) => m.machineId === lh.machineId);
    if (byId) return byId;
  }
  const target = lh.hostname.trim().toLowerCase();
  const byHost = nonRetired.find((m) => m.name.trim().toLowerCase() === target);
  if (byHost) return byHost;
  if (nonRetired.length === 1 && nonRetired[0]?.name.trim().toLowerCase() === "local-host") {
    return nonRetired[0];
  }
  return null;
}

function handleMockMachineRetire(state: MockControlState, machineId: string): MockRouteResult {
  const idx = state.machines.findIndex((m) => m.machineId === machineId);
  const mach = state.machines[idx];
  if (!mach) {
    return {
      status: 404,
      body: { error: { code: "NOT_FOUND", message: `Machine "${machineId}" not found.` } },
    };
  }
  state.machines[idx] = { ...mach, status: "retired", activeJobs: [] };
  return { body: { machineId, status: "retired" } };
}

function handleMockMachineDelete(
  state: MockControlState,
  machineId: string,
  nowIso: string,
): MockRouteResult {
  const mach = state.machines.find((m) => m.machineId === machineId);
  if (!mach) {
    return {
      status: 404,
      body: { error: { code: "NOT_FOUND", message: `Machine "${machineId}" not found.` } },
    };
  }
  if (mach.status !== "retired") {
    return {
      status: 409,
      body: {
        error: {
          code: "CONFLICT",
          message: `Retire machine "${machineId}" before deleting it.`,
        },
      },
    };
  }
  if ((mach.activeJobs?.length ?? 0) > 0) {
    return {
      status: 409,
      body: {
        error: {
          code: "CONFLICT",
          message: `Machine "${machineId}" still has active jobs.`,
        },
      },
    };
  }
  state.machines = state.machines.filter((m) => m.machineId !== machineId);
  return { body: { machineId, deleted: true, deletedAt: nowIso } };
}

function handleCoreAction(
  name: CoreActionName,
  input: Record<string, unknown>,
  state: MockControlState,
  nowMs: number,
): MockRouteResult {
  const nowIso = new Date(nowMs).toISOString();
  const nextId = (prefix: string) => {
    state.nextSeq += 1;
    return `${prefix}_${state.nextSeq}`;
  };

  switch (name) {
    case "campaigns.list": {
      const includeYaml = input.includeYaml !== false;
      const campaigns = includeYaml
        ? state.campaigns
        : state.campaigns.map((c) => ({ ...c, yaml: "" }));
      return { body: { campaigns } };
    }

    case "campaigns.validate": {
      const yaml = str(input.yaml);
      const repoUrl = str(input.repoUrl) || undefined;
      const res = parseCampaignYaml(yaml);
      const warnings = [...res.warnings];
      if (repoUrl && !validateSafeRepoUrl(repoUrl).ok) {
        return { body: { valid: false, errors: ["Invalid repository URL."], warnings } };
      }
      return { body: { valid: res.valid, errors: [...res.errors], warnings } };
    }

    case "campaigns.dry_run": {
      const yaml = str(input.yaml);
      const repoUrl = str(input.repoUrl).trim();
      const res = parseCampaignYaml(yaml);
      const mode: "hill_climb" | "goal" | "research" =
        res.mode === "hill_climb" || res.mode === "goal" || res.mode === "research"
          ? res.mode
          : "goal";
      const modeRequirements = resolveModeRuntimeRequirements(mode);
      const dev = res.manifest?.device ?? "cpu";
      const errors = [...res.errors];
      const warnings = [...res.warnings];
      const onlineMachines = state.machines.filter((m) => m.status === "online");
      const matched =
        modeRequirements.devicePolicy === "none"
          ? []
          : onlineMachines.filter((m) => m.devices.some((d) => deviceMatchesPool(d, dev)));
      const matchedMachines = matched.map((m) => m.machineId);
      const parsedPools = res.manifest?.resources?.pools ?? [];
      if (parsedPools.length > 0) {
        for (const m of matched) {
          const cpuCheck = validateMachineCpuPools(parsedPools, m, { mode });
          errors.push(...cpuCheck.errors);
          warnings.push(...cpuCheck.warnings);
        }
      }
      if (res.valid && modeRequirements.devicePolicy !== "none" && matchedMachines.length === 0) {
        warnings.push(`No online machines match device "${dev}".`);
      }
      const effectiveRepoUrl = repoUrl || (res.manifest?.repo?.trim() ?? "");
      const gitValidation = effectiveRepoUrl ? validateSafeRepoUrl(effectiveRepoUrl) : null;
      const gitValid = !gitValidation || gitValidation.ok;
      const parsedRepo = gitValidation?.ok
        ? gitValidation.parsed
        : effectiveRepoUrl
          ? parseGitRemoteUrl(effectiveRepoUrl)
          : null;
      const gitScheme =
        parsedRepo?.transport === "https" ||
        parsedRepo?.transport === "ssh" ||
        parsedRepo?.transport === "local"
          ? parsedRepo.transport
          : undefined;
      if (!gitValid) {
        const gitErr = gitValidation?.error || "Repository URL is not valid or embeds credentials.";
        if (!errors.includes(gitErr)) errors.push(gitErr);
        if (!warnings.includes(gitErr)) warnings.push(gitErr);
      }
      const gitCheck = effectiveRepoUrl
        ? gitValid
          ? {
              ok: true,
              repoUrl: effectiveRepoUrl,
              ...(gitScheme ? { scheme: gitScheme } : {}),
              readable: true,
              pushable: false,
              resolvedGitMode: "internal_mirror" as const,
              pushCheckMethod: "none" as const,
              clonePath: "/git/runs/<runId>.git",
              summary: "Read-only upstream; Control will use an internal mirror.",
              warnings: ["Read-only upstream; Control will use an internal mirror."],
            }
          : {
              ok: false,
              repoUrl: effectiveRepoUrl,
              ...(gitScheme ? { scheme: gitScheme } : {}),
              readable: false,
              pushable: false,
              summary: gitValidation?.error || "Repository URL is not valid or embeds credentials.",
              warnings: [
                gitValidation?.error || "Repository URL is not valid or embeds credentials.",
              ],
            }
        : {
            ok: true,
            readable: true,
            pushable: true,
            resolvedGitMode: "internal_managed" as const,
            pushCheckMethod: "local_fs" as const,
            clonePath: "/git/runs/<runId>.git",
            summary:
              "No repository URL configured; Thermite will initialize an internal managed repository.",
            warnings: [] as string[],
          };
      const defaultProv =
        state.providers.find((p) => p.enabled && p.isDefault) ??
        state.providers.find((p) => p.enabled) ??
        state.providers[0];
      const modelCheck = defaultProv
        ? {
            ok: true,
            source: "workspace_default" as const,
            providerId: defaultProv.id,
            providerKind: defaultProv.kind,
            providerName: defaultProv.name,
            ...(defaultProv.defaultModel ? { modelId: defaultProv.defaultModel } : {}),
            ...(defaultProv.defaultEffort ? { effort: defaultProv.defaultEffort } : {}),
            summary: `Workspace default ${defaultProv.name}${defaultProv.defaultModel ? ` / ${defaultProv.defaultModel}` : ""}.`,
          }
        : {
            ok: false,
            source: "none" as const,
            summary: "No enabled model provider connected in Setup.",
          };
      const readinessIssues =
        modeRequirements.devicePolicy !== "none" && matchedMachines.length === 0
          ? [`No online machines match device "${dev}".`]
          : [];
      const readiness = {
        ready: modeRequirements.devicePolicy === "none" || matchedMachines.length > 0,
        requiredArtifacts: [] as string[],
        machines: matched.map((m) => ({
          machineId: m.machineId,
          name: m.name,
          ready: true,
          deviceReady: true,
          artifactsReady: true,
          missingArtifacts: [] as string[],
          fetchableArtifacts: [] as string[],
          cachedArtifacts: [] as string[],
          estimatedDownloadBytes: 0,
          issues: [] as string[],
        })),
        issues: readinessIssues,
      };
      const boot =
        res.valid && res.manifest
          ? explainTeacherBootstrap(res.manifest)
          : { willBootstrap: false, reasons: [] as string[] };
      return {
        body: {
          valid: res.valid && errors.length === 0 && gitValid,
          mode,
          planSummary: `Mockup dry-run (${mode}): ${matchedMachines.length} online machine(s) matched.`,
          matchedMachines,
          warnings,
          willBootstrap: boot.willBootstrap,
          ...(boot.reasons.length ? { bootstrapReasons: boot.reasons } : {}),
          errors,
          modelCheck,
          gitCheck,
          modeRequirements,
          readiness,
        },
      };
    }

    case "campaigns.drafts_list": {
      const includeLaunched = input.includeLaunched === true;
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(Math.trunc(input.limit), MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL))
          : MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL;
      const filtered = state.campaignDrafts
        .filter((d) => includeLaunched || d.status !== "launched")
        .slice(0, rawLimit)
        .map(
          ({
            yaml: _y,
            gitCredentialId: _g,
            structuredState: _s,
            lastDryRun: _d,
            launchedCampaignId: _c,
            ...summary
          }) => summary,
        );
      return { body: { drafts: filtered } };
    }

    case "campaigns.drafts_get": {
      const draftId = str(input.draftId);
      if (!CAMPAIGN_DRAFT_ID_RE.test(draftId)) {
        return {
          status: 400,
          body: { error: { code: "VALIDATION_ERROR", message: "Invalid campaign draft ID." } },
        };
      }
      const found = state.campaignDrafts.find((d) => d.draftId === draftId);
      if (!found) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Campaign draft "${draftId}" not found.` } },
        };
      }
      const { launchedCampaignId: _c, ...detail } = found;
      return { body: { draft: detail } };
    }

    case "campaigns.drafts_save": {
      const rawDraftId = typeof input.draftId === "string" ? input.draftId.trim() : "";
      if (rawDraftId && !CAMPAIGN_DRAFT_ID_RE.test(rawDraftId)) {
        return {
          status: 400,
          body: { error: { code: "VALIDATION_ERROR", message: "Invalid campaign draft ID." } },
        };
      }
      const yaml = str(input.yaml, "");
      if (new TextEncoder().encode(yaml).length > MAX_CAMPAIGN_DRAFT_YAML_BYTES) {
        return {
          status: 400,
          body: { error: { code: "VALIDATION_ERROR", message: "Draft YAML exceeds 256 KiB." } },
        };
      }
      const repoUrlRaw =
        input.repoUrl === null
          ? null
          : typeof input.repoUrl === "string" && input.repoUrl.trim()
            ? input.repoUrl.trim()
            : undefined;
      if (repoUrlRaw && !validateSafeRepoUrl(repoUrlRaw).ok) {
        return {
          status: 400,
          body: { error: { code: "VALIDATION_ERROR", message: "Invalid repository URL." } },
        };
      }
      const draftId = rawDraftId || nextId("draft");
      const idx = state.campaignDrafts.findIndex((d) => d.draftId === draftId);
      const prev = idx >= 0 ? state.campaignDrafts[idx] : undefined;
      if (prev?.status === "launched") {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message: `Campaign draft "${draftId}" has already been launched.`,
            },
          },
        };
      }
      if (typeof input.expectedUpdatedAt === "string") {
        if (!prev || prev.updatedAt !== input.expectedUpdatedAt) {
          return {
            status: 409,
            body: {
              error: { code: "CONFLICT", message: "Campaign draft was modified elsewhere." },
            },
          };
        }
      }
      if (!prev) {
        const activeCount = state.campaignDrafts.filter((d) => d.status === "draft").length;
        if (activeCount >= MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL) {
          return {
            status: 400,
            body: {
              error: {
                code: "VALIDATION_ERROR",
                message: `Maximum of ${MAX_CAMPAIGN_DRAFTS_PER_PRINCIPAL} active drafts reached.`,
              },
            },
          };
        }
      }
      const modeVal =
        input.mode === "goal" || input.mode === "research" || input.mode === "hill_climb"
          ? input.mode
          : (prev?.mode ?? "hill_climb");
      const entryVal =
        input.entry === "guided" || input.entry === "template_guided" || input.entry === "manual"
          ? input.entry
          : (prev?.entry ?? "manual");
      const nextDraft = {
        draftId,
        name: typeof input.name === "string" ? input.name.trim() : (prev?.name ?? ""),
        mode: modeVal,
        entry: entryVal,
        templateId:
          input.templateId !== undefined
            ? (input.templateId as string | null)
            : (prev?.templateId ?? null),
        blankMode:
          input.blankMode !== undefined
            ? (input.blankMode as "hill_climb" | "goal" | "research" | null)
            : (prev?.blankMode ?? null),
        repoUrl: repoUrlRaw !== undefined ? repoUrlRaw : (prev?.repoUrl ?? null),
        device:
          input.device !== undefined ? (input.device as string | null) : (prev?.device ?? null),
        gitCredentialId:
          input.gitCredentialId !== undefined
            ? (input.gitCredentialId as string | null)
            : (prev?.gitCredentialId ?? null),
        guidedSessionId:
          input.guidedSessionId !== undefined
            ? (input.guidedSessionId as string | null)
            : (prev?.guidedSessionId ?? null),
        guidedScopeId:
          input.guidedScopeId !== undefined
            ? (input.guidedScopeId as string | null)
            : (prev?.guidedScopeId ?? null),
        dryRunValid:
          input.dryRunValid !== undefined
            ? (input.dryRunValid as boolean | null)
            : (prev?.dryRunValid ?? null),
        summaryNote:
          input.summaryNote !== undefined
            ? (input.summaryNote as string | null)
            : (prev?.summaryNote ?? null),
        status: "draft" as const,
        launchedRunId: null,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        yaml,
        structuredState:
          input.structuredState !== undefined
            ? (input.structuredState as Record<string, unknown> | null)
            : (prev?.structuredState ?? {}),
        lastDryRun:
          input.lastDryRun !== undefined
            ? (input.lastDryRun as Record<string, unknown> | null)
            : (prev?.lastDryRun ?? null),
      };
      if (idx >= 0) {
        state.campaignDrafts.splice(idx, 1);
      }
      state.campaignDrafts.unshift(nextDraft);
      return { body: { draft: nextDraft } };
    }

    case "campaigns.drafts_delete": {
      const draftId = str(input.draftId);
      const idx = state.campaignDrafts.findIndex((d) => d.draftId === draftId);
      if (idx === -1) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Campaign draft "${draftId}" not found.` } },
        };
      }
      state.campaignDrafts.splice(idx, 1);
      return { body: { deleted: true, draftId } };
    }

    case "campaigns.create": {
      const campaignId = nextId("camp");
      const nameStr = str(input.name, "untitled-campaign");
      const yaml = str(input.yaml);
      let mode: "hill_climb" | "goal" | "research" = "goal";
      try {
        const parsed = parseCampaignYaml(yaml);
        if (parsed.mode === "hill_climb" || parsed.mode === "goal" || parsed.mode === "research") {
          mode = parsed.mode;
        }
      } catch {
        // Default to goal mode in mockup when raw draft is incomplete.
      }
      const collectionId = nextId("col");
      state.campaigns.unshift({
        campaignId,
        name: nameStr,
        mode,
        repoUrl: str(input.repoUrl) || null,
        yaml,
        createdAt: nowIso,
      });
      state.kbCollections.unshift({
        collectionId,
        name: nameStr,
        kind: "campaign",
        campaignId,
        itemCount: 0,
        updatedAt: nowIso,
      });
      const launchDraftId = str(input.draftId).trim();
      if (launchDraftId) {
        const dIdx = state.campaignDrafts.findIndex((d) => d.draftId === launchDraftId);
        const cur = dIdx >= 0 ? state.campaignDrafts[dIdx] : undefined;
        if (cur) {
          state.campaignDrafts[dIdx] = {
            ...cur,
            status: "launched",
            launchedCampaignId: campaignId,
            updatedAt: nowIso,
          };
        }
      }
      return {
        body: { campaignId, name: nameStr, mode, createdAt: nowIso, collectionId },
      };
    }

    case "runs.list": {
      const campaignId = str(input.campaignId);
      const status = str(input.status);
      const archived = typeof input.archived === "boolean" ? input.archived : undefined;
      const includeCost = input.includeCost !== false;
      let runs = Object.values(state.runs);
      if (campaignId) runs = runs.filter((r) => r.campaignId === campaignId);
      if (status) runs = runs.filter((r) => r.status === status);
      if (archived !== undefined) runs = runs.filter((r) => Boolean(r.archivedAt) === archived);
      if (!includeCost) {
        runs = runs.map((r) => (r.usage ? { ...r, usage: { ...r.usage, costUsd: null } } : r));
      }
      return { body: { runs } };
    }

    case "runs.get": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      if (input.view === "summary") {
        const cfg = run.config && typeof run.config === "object" ? { ...run.config } : run.config;
        if (cfg && typeof cfg === "object" && "kb" in cfg && cfg.kb && typeof cfg.kb === "object") {
          const { briefing: _omitBriefing, ...kbRest } = cfg.kb as Record<string, unknown>;
          (cfg as Record<string, unknown>).kb = kbRest;
        }
        const rt =
          run.runtime && typeof run.runtime === "object"
            ? (() => {
                const { dockerfileInline: _omitDf, ...rtRest } = run.runtime;
                return rtRest;
              })()
            : run.runtime;
        return {
          body: {
            ...run,
            ...(cfg !== undefined ? { config: cfg } : {}),
            ...(rt !== undefined ? { runtime: rt } : {}),
          },
        };
      }
      return { body: run };
    }

    case "runs.start": {
      const campaignId = str(input.campaignId);
      const camp = state.campaigns.find((c) => c.campaignId === campaignId);
      const runId = nextId("run");
      const mode =
        camp?.mode === "hill_climb" || camp?.mode === "research" || camp?.mode === "goal"
          ? camp.mode
          : "goal";
      const created: OutputOf<"runs.get"> = {
        runId,
        campaignId: camp?.campaignId ?? campaignId,
        campaignName: camp?.name ?? campaignId,
        mode,
        status: "running",
        live: true,
        createdAt: nowIso,
        attemptsCount: 0,
        promotedCount: 0,
        heldCount: 0,
        invalidCount: 0,
        openNeedsCount: 0,
        campaignRevision: 1,
        judgeEpoch: 1,
        hasRepository: Boolean(camp?.repoUrl),
        gitMode: camp?.repoUrl ? "internal_mirror" : "internal_managed",
        lanes: [{ laneId: "lane-0", status: "running" }],
        directives: [],
        queuedIdeasCount: 0,
        config: {},
        infraCrashStreak: 0,
        activeCampaignRevision: 1,
        consecutiveFailedAttempts: 0,
      };
      state.runs[runId] = created;
      state.runYaml[runId] = camp?.yaml ?? MOCK_MATMUL_YAML;
      state.attemptsByRun[runId] = [];
      state.ideasByRun[runId] = [];
      const startDraftId = str(input.draftId).trim();
      const draftIdx = startDraftId
        ? state.campaignDrafts.findIndex((d) => d.draftId === startDraftId)
        : state.campaignDrafts.findIndex(
            (d) =>
              d.status === "launched" &&
              d.launchedCampaignId === created.campaignId &&
              !d.launchedRunId,
          );
      if (draftIdx >= 0) {
        const cur = state.campaignDrafts[draftIdx];
        if (cur) {
          state.campaignDrafts[draftIdx] = {
            ...cur,
            status: "launched",
            launchedCampaignId: created.campaignId,
            launchedRunId: runId,
            updatedAt: nowIso,
          };
        }
      }
      return { body: { runId, campaignId: created.campaignId, status: "running" } };
    }

    case "runs.pause": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      state.runs[run.runId] = { ...run, status: "paused" };
      return { body: { runId: run.runId, status: "paused" } };
    }

    case "runs.resume": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      state.runs[run.runId] = { ...run, status: "running" };
      return { body: { runId: run.runId, status: "running" } };
    }

    case "runs.wrap_up": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      if (run.mode !== "research") {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message: "runs.wrap_up is only supported for Research runs.",
            },
          },
        };
      }
      if (run.status === "completed" || run.status === "closed") {
        return {
          status: 409,
          body: {
            error: { code: "CONFLICT", message: `Run "${run.runId}" is already ${run.status}.` },
          },
        };
      }
      const now = Date.parse(nowIso) || Date.now();
      const prevClock = run.researchProgressClock;
      const alreadyRequested = prevClock?.wrapUpRequestedAt !== undefined;
      const resumedFromPause = run.status === "paused";
      const requestedMode = input.mode === "immediate" ? "immediate" : "drain";
      const effectiveMode =
        resumedFromPause || requestedMode === "immediate" || prevClock?.wrapUpMode === "immediate"
          ? "immediate"
          : "drain";
      const wrapUpRequestedAt = prevClock?.wrapUpRequestedAt ?? now;
      const wrapUpReason = prevClock?.wrapUpReason ?? "operator_requested";
      state.runs[run.runId] = {
        ...run,
        status: "running",
        researchProgressClock: {
          activeElapsedMs: prevClock?.activeElapsedMs ?? 0,
          lastResumedAt: prevClock?.lastResumedAt ?? now,
          lastProgressAt: prevClock?.lastProgressAt ?? now,
          ...(prevClock?.minDurationMs !== undefined
            ? { minDurationMs: prevClock.minDurationMs }
            : {}),
          ...(prevClock?.noProgressCooldownMs !== undefined
            ? { noProgressCooldownMs: prevClock.noProgressCooldownMs }
            : {}),
          wrapUpRequestedAt,
          wrapUpReason,
          wrapUpMode: effectiveMode,
        },
      };
      return {
        body: {
          runId: run.runId,
          status: "running",
          wrapUpRequestedAt,
          wrapUpReason,
          mode: effectiveMode,
          alreadyRequested,
          resumedFromPause,
        },
      };
    }

    case "runs.close": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      state.runs[run.runId] = { ...run, status: "closed", live: false };
      return { body: { runId: run.runId, status: "closed" } };
    }

    case "runs.archive": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const archivedAt = run.archivedAt ?? nowIso;
      state.runs[run.runId] = { ...run, archivedAt };
      return { body: { runId: run.runId, archived: true, archivedAt } };
    }

    case "runs.unarchive": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const { archivedAt: _drop, ...rest } = run;
      state.runs[run.runId] = rest;
      return { body: { runId: run.runId, archived: false, archivedAt: null } };
    }

    case "runs.update_config": {
      const run = state.runs[str(input.runId)];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const nextConfig = { ...run.config, ...rec(input.patch) };
      state.runs[run.runId] = { ...run, config: nextConfig };
      return { body: { runId: run.runId, config: nextConfig } };
    }

    case "runs.get_campaign": {
      const runId = str(input.runId);
      const run = state.runs[runId];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const camp = state.campaigns.find((c) => c.campaignId === run.campaignId);
      const yaml = state.runYaml[runId] ?? camp?.yaml ?? MOCK_MATMUL_YAML;
      const parsed = parseCampaignYaml(yaml);
      const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
      return {
        body: {
          runId,
          campaignId: run.campaignId,
          campaignName: run.campaignName ?? run.campaignId,
          mode: run.mode,
          status: run.status,
          repoUrl: camp?.repoUrl ?? "",
          yaml,
          revision: run.activeCampaignRevision ?? 1,
          judgeEpoch: run.judgeEpoch ?? 1,
          judgeContractDigest: sha.slice(0, 16),
          source: "run_snapshot",
          yamlSha256: sha,
          manifest: (parsed.manifest ?? {
            name: run.campaignName ?? run.campaignId,
            mode: run.mode,
          }) as Record<string, unknown>,
          mutability: {
            canEdit: true,
            canEditScope: true,
            canEditJudge: true,
            hasCurrentEpochAttempts: (run.attemptsCount ?? 0) > 0,
            requiresJudgeConfirmation: (run.attemptsCount ?? 0) > 0,
            runtimeFields: ["models", "resources", "parallelism", "teacherIntervalMs"],
            scopeFields: ["editable_paths", "limits", "git"],
            judgeFields: ["build", "check", "run", "goals", "score", "guards"],
            immutableFields: ["name", "mode"],
          },
          revisions: [
            {
              revision: run.activeCampaignRevision ?? 1,
              judgeEpoch: run.judgeEpoch ?? 1,
              tier: "initial",
              changedFields: [],
              actor: { principalKind: "owner_session", principalId: state.owner.ownerId },
              at: run.createdAt,
              yamlSha256: sha,
              summary: "Initial campaign revision",
            },
          ],
        },
      };
    }

    case "runs.update_campaign": {
      const runId = str(input.runId);
      const run = state.runs[runId];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      if (typeof input.yaml === "string" && input.yaml.trim()) {
        state.runYaml[runId] = input.yaml;
      }
      const nextRev = (run.activeCampaignRevision ?? 1) + 1;
      state.runs[runId] = { ...run, activeCampaignRevision: nextRev, campaignRevision: nextRev };
      return {
        body: {
          runId,
          revision: nextRev,
          judgeEpoch: run.judgeEpoch ?? 1,
          tier: "scope",
          applied: "immediate",
          changes: [{ field: "campaign", tier: "scope" }],
        },
      };
    }

    case "runs.directives_mutate": {
      const runId = str(input.runId);
      const run = state.runs[runId];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const current = [...(run.directives ?? [])];
      if (input.action === "add") {
        current.unshift({
          id: nextId("dir"),
          kind: str(input.kind, "focus"),
          instruction: str(input.instruction),
          ...(str(input.laneId) ? { laneId: str(input.laneId) } : {}),
          ...(str(input.pathPattern) ? { pathPattern: str(input.pathPattern) } : {}),
          sourceRole: "owner",
          createdAt: nowMs,
        });
      } else {
        const dropId = str(input.directiveId);
        const idx = current.findIndex((d) => d.id === dropId);
        if (idx >= 0) current.splice(idx, 1);
      }
      state.runs[runId] = { ...run, directives: current };
      return { body: { runId, directives: current } };
    }

    case "runs.set_frontier": {
      const runId = str(input.runId);
      const run = state.runs[runId];
      if (!run)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Run not found." } } };
      const attemptId = typeof input.attemptId === "string" ? input.attemptId : null;
      const gen = (run.goalFrontier?.frontierGeneration ?? 0) + 1;
      state.runs[runId] = {
        ...run,
        goalFrontier: {
          ...run.goalFrontier,
          frontierAttemptId: attemptId ?? undefined,
          frontierGeneration: gen,
        },
      };
      const atts = state.attemptsByRun[runId] ?? [];
      state.attemptsByRun[runId] = atts.map((a) => ({
        ...a,
        isFrontier: a.attemptId === attemptId,
      }));
      return {
        body: {
          runId,
          pinnedBaseAttemptId: attemptId,
          frontierAttemptId: attemptId,
          frontierGeneration: gen,
        },
      };
    }

    case "runs.reset_lane": {
      const runId = str(input.runId);
      const run = state.runs[runId];
      if (!run) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Run "${runId}" not found.` } },
        };
      }
      const mode = (str(input.mode, "fresh_session") || "fresh_session") as
        | "fresh_session"
        | "discard_wip"
        | "pause"
        | "resume";
      const runLanes = run.lanes ?? [];
      const laneId = str(input.laneId, "lane-1");
      const targetIds =
        laneId === "all"
          ? runLanes.length > 0
            ? runLanes.map((l) => l.laneId)
            : ["lane-1"]
          : [laneId];
      const lanes = targetIds.map((lid) => {
        const existing = runLanes.find((l) => l.laneId === lid);
        const prevGen = existing?.sessionGen ?? 0;
        const nextGen = mode === "pause" ? prevGen : prevGen + 1;
        const nextStatus: "active" | "paused" =
          mode === "pause"
            ? "paused"
            : mode === "resume"
              ? "active"
              : existing?.status === "paused"
                ? "paused"
                : "active";
        const nextPauseReason =
          mode === "pause" ? "manual" : mode === "resume" ? null : (existing?.pauseReason ?? null);
        return {
          laneId: lid,
          status: nextStatus,
          pauseReason: nextPauseReason,
          previousSessionGen: prevGen,
          sessionGen: nextGen,
          abortedInFlightTurn: false,
          discardedWip: mode === "discard_wip",
          queuedNote: Boolean(str(input.note)),
          skippedReason: null,
        };
      });
      return { body: { runId, mode, lanes } };
    }

    case "ideas.list": {
      const runId = str(input.runId);
      const ideas = state.ideasByRun[runId] ?? [];
      return { body: { runId, ideas, total: ideas.length } };
    }

    case "ideas.enqueue": {
      const runId = str(input.runId);
      const list = state.ideasByRun[runId] ?? [];
      const ideaId = `idea:${runId}:${++state.nextSeq}`;
      const run = state.runs[runId];
      const mode = run?.mode === "hill_climb" || run?.mode === "research" ? run.mode : "goal";
      const idea: IdeaState = {
        ideaId,
        runId,
        title: str(input.title, "Untitled idea"),
        ...(str(input.body) ? { body: str(input.body) } : {}),
        priority: str(input.priority, "normal") as IdeaState["priority"],
        status: "queued",
        dedupeKey: ideaId,
        provenance: { producerKind: "owner", producerId: "owner" },
        endorsedBy: ["owner"],
        endorsements: 1,
        enqueuedAt: nowMs,
        releaseRetries: 0,
        updatedAt: nowMs,
        payload: { mode },
      };
      state.ideasByRun[runId] = [idea, ...list];
      if (run) state.runs[runId] = { ...run, queuedIdeasCount: state.ideasByRun[runId].length };
      return { body: { idea, deduplicated: false } };
    }

    case "ideas.update": {
      const runId = str(input.runId);
      const ideaId = str(input.ideaId);
      const list = state.ideasByRun[runId] ?? [];
      const idx = list.findIndex((i) => i.ideaId === ideaId);
      const existing = list[idx];
      if (!existing)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Idea not found." } } };
      const updated: IdeaState = {
        ...existing,
        ...(typeof input.title === "string" ? { title: input.title } : {}),
        ...(typeof input.priority === "string"
          ? { priority: input.priority as IdeaState["priority"] }
          : {}),
        updatedAt: nowMs,
      };
      list[idx] = updated;
      return { body: { idea: updated } };
    }

    case "ideas.dismiss": {
      const runId = str(input.runId);
      const ideaId = str(input.ideaId);
      const list = state.ideasByRun[runId] ?? [];
      const idx = list.findIndex((i) => i.ideaId === ideaId);
      const existing = list[idx];
      if (!existing)
        return { status: 404, body: { error: { code: "NOT_FOUND", message: "Idea not found." } } };
      const updated: IdeaState = { ...existing, status: "dismissed", updatedAt: nowMs };
      list[idx] = updated;
      return { body: { idea: updated } };
    }

    case "runs.bootstrap_log":
      return { body: { runId: str(input.runId), entries: [] } };

    case "attempts.list": {
      const runId = str(input.runId);
      const all = [...(state.attemptsByRun[runId] ?? [])];
      if (input.order === "asc") all.reverse();
      const total = all.length;
      const offset =
        typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset > 0
          ? Math.floor(input.offset)
          : 0;
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
          ? Math.floor(input.limit)
          : total;
      const sliced = all.slice(offset, offset + limit);
      const compact = input.compact === true;
      const attempts = compact
        ? sliced.map(({ stepResults: _sr, extraMetrics: _em, ...rest }) => rest)
        : sliced;
      const hasMore = offset + attempts.length < total;
      return { body: { attempts, total, hasMore } };
    }

    case "attempts.diff": {
      const attemptId = str(input.attemptId);
      const runId = str(input.runId);
      const diff = state.diffsByAttempt[attemptId];
      return {
        body: diff ?? {
          attemptId,
          runId,
          commitRef: "0000000",
          parentRef: null,
          parentCommitRef: null,
          files: [],
          diffText: "",
        },
      };
    }

    case "attempts.logs": {
      const runId = str(input.runId);
      const attemptId = str(input.attemptId);
      const entries = state.logs.filter(
        (l) => l.runId === runId && (!attemptId || l.attemptId === attemptId),
      );
      return {
        body: {
          runId,
          attemptId,
          streams: [
            {
              streamId: `st_${attemptId}`,
              jobId: entries[0]?.jobId ?? null,
              source: "attempt_log",
              machineId: entries[0]?.machineId ?? null,
              outcome: entries[0]?.outcome ?? null,
              lineCount: entries.length,
              totalBytes: entries.reduce((acc, e) => acc + e.message.length, 0),
              keptBytes: entries.reduce((acc, e) => acc + e.message.length, 0),
              droppedBytes: 0,
              truncated: false,
              retainedUntilMs: nowMs + 14 * 86_400_000,
            },
          ],
          entries,
          nextCursor: null,
          retentionDays: state.settings.observability.retentionDays,
          maxJobLogBytes: state.settings.observability.maxJobLogBytes,
        },
      };
    }

    case "attempts.rejudge":
      return { body: { attemptId: str(input.attemptId), queued: true } };

    case "attempts.invalidate":
      return { body: { attemptId: str(input.attemptId), invalidated: true } };

    case "attempts.artifacts":
      return { body: { artifacts: [] } };

    case "attempts.artifact_get":
      return {
        status: 404,
        body: { error: { code: "NOT_FOUND", message: "Attempt artifact not found." } },
      };

    case "promotions.approve":
      return { body: { attemptId: str(input.attemptId), promoted: true } };

    case "needs.list": {
      const status = str(input.status);
      const runId = str(input.runId);
      const rawNeedId = typeof input.needId === "string" ? input.needId : "";
      let needs = state.needs;
      if (rawNeedId) {
        const normalized = normalizeInboxItemRef(rawNeedId);
        needs = normalized ? needs.filter((n) => n.needId === normalized) : [];
      }
      if (status) needs = needs.filter((n) => n.status === status);
      if (runId) needs = needs.filter((n) => n.runId === runId);
      const offset =
        typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset > 0
          ? Math.floor(input.offset)
          : 0;
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
          ? Math.floor(input.limit)
          : needs.length;
      return { body: { needs: needs.slice(offset, offset + limit) } };
    }

    case "needs.resolve": {
      const needId = str(input.needId);
      const idx = state.needs.findIndex((n) => n.needId === needId);
      const cur = state.needs[idx];
      if (cur) {
        state.needs[idx] = { ...cur, status: "resolved" };
        const run = state.runs[cur.runId];
        if (run) {
          state.runs[cur.runId] = {
            ...run,
            openNeedsCount: Math.max(0, (run.openNeedsCount ?? 1) - 1),
          };
        }
      }
      return { body: { needId, status: "resolved" } };
    }

    case "machines.list": {
      const status = str(input.status);
      const machines = status ? state.machines.filter((m) => m.status === status) : state.machines;
      return { body: { machines } };
    }

    case "machines.get": {
      const m = state.machines.find((x) => x.machineId === str(input.machineId));
      if (!m)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "Machine not found." } },
        };
      return { body: m };
    }

    case "machines.local_host_get": {
      const lh = getMockLocalHostState(state);
      const matched = findMockLocalMachine(state, lh);
      return {
        body: {
          available: true,
          canConfigure: true,
          host: {
            hostname: lh.hostname,
            platform: "linux",
            arch: "x64",
            wallMode: lh.wallMode,
            containerEngine: lh.containerEngine,
            ...(lh.machineId ? { machineId: lh.machineId } : {}),
            detectedAt: nowIso,
            devices: matched?.devices ?? state.machines[0]?.devices ?? [],
          },
          machine: matched,
          allowedDevices: lh.allowedDevices,
        },
      };
    }

    case "machines.local_host_configure": {
      const lh = getMockLocalHostState(state);
      const matched = findMockLocalMachine(state, lh);
      if (matched && (matched.activeJobs?.length ?? 0) > 0) {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message: "Cannot reconfigure local host while jobs are running on it.",
            },
          },
        };
      }
      const existingWall: "host" | "container" | null =
        matched?.wallPlugin === "wall-container" || matched?.wallPlugin === "container"
          ? "container"
          : matched?.wallPlugin === "wall-host" || matched?.wallPlugin === "host"
            ? "host"
            : null;
      const requestedWall: "host" | "container" | undefined =
        input.wall === "host" || input.wall === "container" ? input.wall : undefined;
      const nextWall: "host" | "container" =
        requestedWall ?? existingWall ?? lh.wallMode ?? (lh.containerEngine ? "container" : "host");
      lh.wallMode = nextWall;
      const devices =
        input.devices === null
          ? null
          : Array.isArray(input.devices)
            ? input.devices.filter((d): d is string => typeof d === "string" && d.length > 0)
            : lh.allowedDevices;
      lh.allowedDevices = devices;
      const wallPlugin = nextWall === "container" ? "wall-container" : "wall-host";
      const wallBoundary: "container" | "app" = nextWall === "container" ? "container" : "app";
      const wallDetail =
        nextWall === "container"
          ? "runner active wall selfTest verified"
          : "host wall active (unisolated process-group sandbox)";
      const newId = nextId("m_local");
      lh.machineId = newId;
      if (matched) {
        const idx = state.machines.findIndex((m) => m.machineId === matched.machineId);
        const current = idx >= 0 ? state.machines[idx] : undefined;
        if (current) {
          state.machines[idx] = {
            ...current,
            status: "retired",
            activeJobs: [],
          };
          const { degradedReason: _degradedReason, ...preserved } = current;
          state.machines.unshift({
            ...preserved,
            machineId: newId,
            name: str(input.name) || current.name,
            status: "online",
            wallPlugin,
            wallBoundary,
            wallPassed: true,
            degraded: false,
            infraCrashStreak: 0,
            wallDetail,
            lastHeartbeatAt: nowIso,
            activeJobs: [],
            ...(current.runtimeCapabilities
              ? {
                  runtimeCapabilities: {
                    ...current.runtimeCapabilities,
                    artifactStorage:
                      nextWall === "host"
                        ? "runner_host"
                        : current.runtimeCapabilities.artifactStorage === "runner_host"
                          ? "container_volume"
                          : (current.runtimeCapabilities.artifactStorage ?? "container_volume"),
                  },
                }
              : {}),
          });
        }
      } else {
        const hostDevices = state.machines[0]?.devices ?? [
          {
            id: "cpu-0",
            kind: "cpu",
            name: "Local Host CPU (8 cores)",
            cpuCores: 8,
            memoryBytes: 34_359_738_368,
            capabilities: ["cpu", "x64"],
          },
        ];
        state.machines.unshift({
          machineId: newId,
          name: str(input.name) || lh.hostname,
          status: "online",
          wallPlugin,
          wallVersion: "1.0.0",
          wallBoundary,
          wallPassed: true,
          degraded: false,
          infraCrashStreak: 0,
          wallDetail,
          lastHeartbeatAt: nowIso,
          activeJobs: [],
          devices: hostDevices,
          runnerVersion: state.version,
        });
      }
      return {
        status: 202,
        body: { queued: true, requestId: nextId("req"), devices },
      };
    }

    case "machines.token_create":
      return {
        body: {
          token: `thm_join_mockup_${++state.nextSeq}`,
          expiresAt: new Date(nowMs + 3_600_000).toISOString(),
          controlUrl: "http://127.0.0.1:8800",
          joinCommand: `curl -fsSL https://usethermite.com/join.sh | sh -s -- http://127.0.0.1:8800 --token thm_join_mockup_${state.nextSeq}`,
        },
      };

    case "machines.reverify":
      return { status: 202, body: { queued: true, machineId: str(input.machineId) } };

    case "machines.prune_runtime_cache":
      return {
        status: 202,
        body: { queued: true, machineId: str(input.machineId), jobId: nextId("job") },
      };

    case "machines.set_artifact_storage": {
      const machineId = str(input.machineId);
      const target = input.artifactStorage === "runner_host" ? "runner_host" : "container_volume";
      const idx = state.machines.findIndex((m) => m.machineId === machineId);
      const mach = state.machines[idx];
      const prev = mach?.runtimeCapabilities?.artifactStorage;
      if (mach?.runtimeCapabilities) {
        state.machines[idx] = {
          ...mach,
          runtimeCapabilities: {
            ...mach.runtimeCapabilities,
            artifactStorage: target,
          },
        };
      }
      return {
        body: { machineId, artifactStorage: target, previousStorage: prev, updatedAt: nowIso },
      };
    }

    case "machines.set_artifact_plugins":
      return handleSetMachineArtifactPlugins(
        state,
        str(input.machineId),
        input.artifactPlugins,
        nowIso,
      );

    case "machines.drain": {
      const machineId = str(input.machineId);
      const idx = state.machines.findIndex((m) => m.machineId === machineId);
      const mach = state.machines[idx];
      if (mach) state.machines[idx] = { ...mach, status: "draining" };
      return { body: { machineId, status: "draining" } };
    }

    case "machines.undrain": {
      const machineId = str(input.machineId);
      const idx = state.machines.findIndex((m) => m.machineId === machineId);
      const mach = state.machines[idx];
      if (mach) state.machines[idx] = { ...mach, status: "online" };
      return { body: { machineId, status: "online" } };
    }

    case "machines.retire":
      return handleMockMachineRetire(state, str(input.machineId));

    case "machines.delete":
      return handleMockMachineDelete(state, str(input.machineId), nowIso);

    case "kb.collections_list": {
      const kind = str(input.kind);
      const collections = kind
        ? state.kbCollections.filter((c) => c.kind === kind)
        : state.kbCollections;
      return { body: { collections } };
    }

    case "kb.collection_create": {
      const collectionId = nextId("col");
      const kind: "campaign" | "shared" | "private" =
        input.kind === "private" || input.kind === "campaign" || input.kind === "shared"
          ? input.kind
          : "shared";
      const col = {
        collectionId,
        name: str(input.name, "Untitled collection"),
        kind,
        ...(str(input.description) ? { description: str(input.description) } : {}),
        ...(kind === "shared"
          ? { autoGrantNewCampaigns: Boolean(input.autoGrantNewCampaigns) }
          : {}),
        itemCount: 0,
        updatedAt: nowIso,
      };
      state.kbCollections.unshift(col);
      return { body: col };
    }

    case "kb.collection_update": {
      const collectionId = str(input.collectionId);
      const idx = state.kbCollections.findIndex((c) => c.collectionId === collectionId);
      const cur = state.kbCollections[idx];
      if (!cur) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "Collection not found." } },
        };
      }
      const next = {
        ...cur,
        ...(typeof input.name === "string" ? { name: input.name } : {}),
        ...(typeof input.description === "string" ? { description: input.description } : {}),
        ...(typeof input.autoGrantNewCampaigns === "boolean"
          ? { autoGrantNewCampaigns: input.autoGrantNewCampaigns }
          : {}),
        updatedAt: nowIso,
      };
      state.kbCollections[idx] = next;
      return { body: next };
    }

    case "kb.tree": {
      const collectionId = str(input.collectionId);
      const prefix = str(input.prefix);
      return {
        body: {
          collectionId,
          prefix,
          entries: listTreeEntries(state, collectionId, prefix),
        },
      };
    }

    case "kb.search": {
      const q = str(input.query).toLowerCase().trim();
      const collectionId = str(input.collectionId);
      const hits = state.kbItems
        .filter((item) => {
          if (collectionId && item.collectionId !== collectionId) return false;
          if (!q) return true;
          return (
            item.title.toLowerCase().includes(q) ||
            item.content.toLowerCase().includes(q) ||
            (item.path ?? "").toLowerCase().includes(q)
          );
        })
        .map((item) => {
          const col = state.kbCollections.find((c) => c.collectionId === item.collectionId);
          return {
            itemId: item.itemId,
            collectionId: item.collectionId,
            title: item.title,
            snippet: item.content.slice(0, 180),
            score: 1.0,
            kind: item.kind,
            ...(item.path ? { path: item.path } : {}),
            ...(col ? { collectionKind: col.kind } : {}),
            runId: item.runId ?? null,
            slot: item.slot,
            authority: item.authority,
          };
        });
      return { body: { hits } };
    }

    case "kb.item_write": {
      const collectionId = str(input.collectionId);
      const rawPath = str(input.path);
      let normPath: string | undefined;
      if (rawPath) {
        const chk = validateKbPath(rawPath);
        if (!chk.ok) {
          return { status: 400, body: { error: { code: "VALIDATION_ERROR", message: chk.error } } };
        }
        normPath = normalizeKbPath(rawPath);
      }
      const itemId = String(++state.nextSeq);
      const item: MockKbItem = {
        itemId,
        collectionId,
        runId: null,
        slot: "owner",
        kind: str(input.kind, "note"),
        ...(normPath ? { path: normPath } : {}),
        version: 1,
        title: str(input.title, "Untitled"),
        content: str(input.content),
        authority: 1.0,
        updatedAt: nowIso,
      };
      state.kbItems.unshift(item);
      const col = state.kbCollections.find((c) => c.collectionId === collectionId);
      if (col) col.itemCount = (col.itemCount ?? 0) + 1;
      return {
        body: {
          itemId,
          versionId: `${itemId}:v1`,
          collectionId,
          version: 1,
          ...(normPath ? { path: normPath } : {}),
        },
      };
    }

    case "kb.item_get": {
      const itemId = str(input.itemId);
      if (itemId.startsWith("attempt-log:")) {
        const attId = itemId.slice("attempt-log:".length);
        const att = Object.values(state.attemptsByRun)
          .flat()
          .find((a) => a.attemptId === attId);
        return {
          body: {
            item: {
              itemId,
              collectionId: "col_cuda_port",
              runId: att?.runId ?? null,
              slot: "judge",
              kind: "note",
              path: `attempt-log/${attId}.md`,
              virtual: true,
              version: 1,
              title: att ? `${att.attemptId} — ${att.summary}` : attId,
              content: att
                ? `# ${att.attemptId}\n\n- Status: ${att.status}\n- Verdict: ${att.verdictOutcome ?? "pending"}\n- Summary: ${att.verdictSummary ?? att.summary}\n`
                : "# Virtual Attempt Log\n",
              authority: 2.0,
              updatedAt: att?.createdAt ?? nowIso,
            },
          },
        };
      }
      const item = state.kbItems.find((i) => i.itemId === itemId);
      if (!item)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "KB item not found." } },
        };
      return { body: { item } };
    }

    case "kb.item_update": {
      const itemId = str(input.itemId);
      const idx = state.kbItems.findIndex((i) => i.itemId === itemId);
      const cur = state.kbItems[idx];
      if (!cur)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "KB item not found." } },
        };
      const nextVer = cur.version + 1;
      const updated: MockKbItem = {
        ...cur,
        ...(typeof input.title === "string" ? { title: input.title } : {}),
        ...(typeof input.content === "string" ? { content: input.content } : {}),
        ...(typeof input.path === "string" ? { path: normalizeKbPath(input.path) } : {}),
        version: nextVer,
        updatedAt: nowIso,
      };
      state.kbItems[idx] = updated;
      return { body: { item: updated } };
    }

    case "kb.item_delete": {
      const itemId = str(input.itemId);
      const idx = state.kbItems.findIndex((i) => i.itemId === itemId);
      let collectionId = "";
      if (idx >= 0) {
        const [removed] = state.kbItems.splice(idx, 1);
        collectionId = removed?.collectionId ?? "";
        const col = state.kbCollections.find((c) => c.collectionId === collectionId);
        if (col) col.itemCount = Math.max(0, (col.itemCount ?? 1) - 1);
      }
      return { body: { itemId, collectionId, deleted: true } };
    }

    case "kb.item_upload": {
      const collectionId = str(input.collectionId);
      const filename = str(input.filename, "upload.txt");
      const path = str(input.path) || `uploads/${filename}`;
      const itemId = String(++state.nextSeq);
      state.kbItems.unshift({
        itemId,
        collectionId,
        runId: null,
        slot: "owner",
        kind: "note",
        path,
        filename,
        mime: str(input.mime, "text/plain"),
        version: 1,
        title: str(input.title, filename),
        content: `Uploaded fixture content for ${filename}.`,
        authority: 1.0,
        updatedAt: nowIso,
      });
      return {
        body: {
          itemId,
          versionId: `${itemId}:v1`,
          collectionId,
          path,
          version: 1,
          extractedChars: 36,
        },
      };
    }

    case "kb.grants_list":
      return { body: { grants: state.kbGrants } };

    case "kb.grant_create": {
      const grant = {
        granteeCollection: str(input.granteeCollection),
        targetCollection: str(input.targetCollection),
        grantedBy: "owner",
        grantedAt: nowIso,
      };
      state.kbGrants.push(grant);
      return { body: grant };
    }

    case "kb.grant_revoke": {
      const g = str(input.granteeCollection);
      const t = str(input.targetCollection);
      state.kbGrants = state.kbGrants.filter(
        (x) => !(x.granteeCollection === g && x.targetCollection === t),
      );
      return { body: { revoked: true } };
    }

    case "events.list": {
      const runId = str(input.runId);
      const events = runId ? state.events.filter((e) => e.runId === runId) : state.events;
      return { body: { events } };
    }

    case "logs.query": {
      const matched = filterMockLogs(state, input);
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
          ? Math.floor(input.limit)
          : 100;
      const includePreview =
        input.includeContentPreview === true &&
        state.settings.observability.captureLlmPayloads !== "metadata_only";
      const reqById = new Map(state.llmRequests.map((r) => [r.requestId, r]));
      const entries = matched.slice(0, limit).map((e) => {
        const req = e.requestId ? reqById.get(e.requestId) : undefined;
        let contentPreview: string | null | undefined;
        if (includePreview) {
          const respText =
            req?.responseBody && typeof req.responseBody.text === "string"
              ? req.responseBody.text
              : null;
          contentPreview = respText ? respText.slice(0, MAX_LOG_CONTENT_PREVIEW_CHARS) : null;
        }
        return {
          ...e,
          ...(req ? { durationMs: req.durationMs } : {}),
          ...(includePreview ? { contentPreview: contentPreview ?? null } : {}),
        };
      });
      const buckets =
        typeof input.buckets === "number" && Number.isFinite(input.buckets)
          ? Math.floor(input.buckets)
          : 24;
      const histFrom =
        typeof input.fromMs === "number" && Number.isFinite(input.fromMs)
          ? input.fromMs
          : nowMs - 3_600_000;
      const histTo =
        typeof input.toMs === "number" && Number.isFinite(input.toMs) ? input.toMs : nowMs;
      return {
        body: {
          entries,
          nextCursor: null,
          totalMatched: matched.length,
          histogram: buildLogHistogramBuckets(
            matched.map((e) => ({ atMs: e.atMs, level: e.level, stream: e.stream })),
            { fromMs: histFrom, toMs: histTo, buckets },
          ),
          retentionDays: state.settings.observability.retentionDays,
          maxJobLogBytes: state.settings.observability.maxJobLogBytes,
          backend: "pg",
        },
      };
    }

    case "explorer.views_list": {
      const filterRunId = str(input.runId).trim();
      const filterCampaignId = str(input.campaignId).trim();
      const views = state.explorerViews.filter((v) => {
        if (filterRunId && v.scopeRunIds && !v.scopeRunIds.includes(filterRunId)) return false;
        if (
          filterCampaignId &&
          v.scopeCampaignIds &&
          !v.scopeCampaignIds.includes(filterCampaignId)
        )
          return false;
        return true;
      });
      return { body: { views } };
    }

    case "explorer.views_save": {
      const parsed = ExplorerViewSaveInputSchema.safeParse(input);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: {
              code: "VALIDATION_ERROR",
              message: "Invalid Explorer saved view payload.",
              details: parsed.error.issues,
            },
          },
        };
      }
      const data = parsed.data;
      const id = data.id ?? nextId("view");
      const existingIdx = state.explorerViews.findIndex((v) => v.id === id);
      const existing = existingIdx >= 0 ? state.explorerViews[existingIdx] : undefined;
      if (existing?.builtin) {
        return {
          status: 403,
          body: {
            error: {
              code: "FORBIDDEN",
              message: `Built-in Explorer view "${existing.name}" cannot be overwritten.`,
            },
          },
        };
      }
      const saved = {
        id,
        name: data.name,
        description: data.description,
        builtin: false,
        scopeRunIds: data.scopeRunIds ?? null,
        scopeCampaignIds: data.scopeCampaignIds ?? null,
        querySpec: data.querySpec,
        createdBy: existing?.createdBy ?? state.owner.ownerId,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      if (existingIdx >= 0) state.explorerViews[existingIdx] = saved;
      else state.explorerViews.push(saved);
      return { body: { view: saved } };
    }

    case "explorer.views_delete": {
      const viewId = str(input.viewId).trim();
      const existing = state.explorerViews.find((v) => v.id === viewId);
      if (!existing) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Saved view "${viewId}" not found.` } },
        };
      }
      if (existing.builtin) {
        return {
          status: 403,
          body: {
            error: {
              code: "FORBIDDEN",
              message: `Built-in Explorer view "${existing.name}" cannot be deleted.`,
            },
          },
        };
      }
      state.explorerViews = state.explorerViews.filter((v) => v.id !== viewId);
      return { body: { viewId, deleted: true } };
    }

    case "analytics.query":
      return runMockAnalyticsQuery(state, input, nowMs);

    case "logs.facets": {
      const entries = filterMockLogs(state, input);
      const buckets =
        typeof input.buckets === "number" && Number.isFinite(input.buckets)
          ? Math.floor(input.buckets)
          : 24;
      const histFrom =
        typeof input.fromMs === "number" && Number.isFinite(input.fromMs)
          ? input.fromMs
          : nowMs - 3_600_000;
      const histTo =
        typeof input.toMs === "number" && Number.isFinite(input.toMs) ? input.toMs : nowMs;
      return {
        body: {
          totalMatched: entries.length,
          facets: {
            source: countFacets(entries.map((e) => e.source)),
            stream: countFacets(entries.map((e) => e.stream)),
            level: countFacets(entries.map((e) => e.level)),
            runId: countFacets(entries.map((e) => e.runId)),
            attemptId: countFacets(entries.map((e) => e.attemptId)),
            modelId: countFacets(entries.map((e) => e.modelId)),
            providerId: countFacets(entries.map((e) => e.providerId)),
            stepId: countFacets(entries.map((e) => e.stepId)),
            machineId: countFacets(entries.map((e) => e.machineId)),
            outcome: countFacets(entries.map((e) => e.outcome)),
          },
          histogram: buildLogHistogramBuckets(
            entries.map((e) => ({ atMs: e.atMs, level: e.level, stream: e.stream })),
            { fromMs: histFrom, toMs: histTo, buckets },
          ),
        },
      };
    }

    case "logs.context": {
      const entryId = str(input.entryId);
      const lines = state.logs.map((l) => ({ ...l, isTarget: l.id === entryId }));
      return {
        body: {
          targetId: entryId,
          streamId: "st_mock",
          truncated: false,
          droppedBytes: 0,
          retainedUntilMs: nowMs + 14 * 86_400_000,
          lines,
        },
      };
    }

    case "llm_requests.list": {
      const requests: LlmRequestSummary[] = state.llmRequests.map(
        ({ requestBody: _rq, responseBody: _rs, retainedUntilMs: _ret, ...summary }) => summary,
      );
      return {
        body: {
          requests,
          nextCursor: null,
          captureLlmPayloads: state.settings.observability.captureLlmPayloads,
          maxLlmPayloadBytes: state.settings.observability.maxLlmPayloadBytes,
        },
      };
    }

    case "llm_requests.get": {
      const req = state.llmRequests.find((r) => r.requestId === str(input.requestId));
      if (!req)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "LLM request not found." } },
        };
      return { body: req };
    }

    case "settings.get": {
      const section = str(input.section);
      if (section && section in state.settings) {
        return {
          body: {
            settings: {
              [section]: state.settings[section as keyof MockControlState["settings"]],
            },
          },
        };
      }
      return { body: { settings: state.settings } };
    }

    case "settings.update": {
      const patch = rec(input.patch);
      if (patch.registries && typeof patch.registries === "object") {
        state.settings.registries = mergeSystemRegistriesSettings(
          state.settings.registries,
          patch.registries as Parameters<typeof mergeSystemRegistriesSettings>[1],
        );
      }
      if (patch.pricing && typeof patch.pricing === "object") {
        state.settings.pricing = resolvePricingSettings({
          ...state.settings.pricing,
          ...(patch.pricing as Record<string, unknown>),
        });
      }
      if (patch.observability && typeof patch.observability === "object") {
        state.settings.observability = {
          ...state.settings.observability,
          ...(patch.observability as Partial<MockControlState["settings"]["observability"]>),
        };
      }
      if (patch.git && typeof patch.git === "object") {
        state.settings.git = {
          ...state.settings.git,
          ...(patch.git as Partial<MockControlState["settings"]["git"]>),
        };
      }
      if (patch.theme && typeof patch.theme === "object") {
        state.settings.theme = {
          ...state.settings.theme,
          ...(patch.theme as Partial<MockControlState["settings"]["theme"]>),
        };
      }
      if (patch.onboarding && typeof patch.onboarding === "object") {
        state.settings.onboarding = {
          ...state.settings.onboarding,
          ...(patch.onboarding as Record<string, unknown>),
        };
      }
      return { body: { settings: state.settings } };
    }

    case "providers.list":
      return { body: { providers: state.providers } };

    case "providers.catalog":
      return { body: { providers: state.providerCatalog } };

    case "providers.models": {
      const providerId = str(input.providerId);
      const prov = state.providers.find((p) => p.id === providerId);
      const ids = prov?.modelIds ?? ["gpt-5.2", "claude-sonnet-4-6"];
      return {
        body: {
          providerId,
          models: ids.map((id) => ({ id, name: id })),
          source: "cache",
          cachedAt: nowIso,
        },
      };
    }

    case "providers.update": {
      const providerId = str(input.providerId);
      const idx = state.providers.findIndex((p) => p.id === providerId);
      const cur = state.providers[idx];
      if (!cur)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "Provider not found." } },
        };
      if (input.setAsWorkspaceDefault === true) {
        state.providers = state.providers.map((p) => ({ ...p, isDefault: p.id === providerId }));
      }
      const updated = {
        ...cur,
        ...(typeof input.name === "string" ? { name: input.name } : {}),
        ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
        ...(typeof input.defaultModel === "string" ? { defaultModel: input.defaultModel } : {}),
        updatedAt: nowIso,
      };
      state.providers[idx] = updated;
      return { body: { provider: updated } };
    }

    case "tokens.list":
      return { body: { grants: state.grants } };

    case "tokens.create": {
      const id = nextId("gr");
      const grant = {
        id,
        label: str(input.label, "mockup-token"),
        principalKind: str(
          input.principalKind,
          "delegated_agent",
        ) as MockControlState["grants"][number]["principalKind"],
        capabilities: strArr(input.capabilities).length
          ? strArr(input.capabilities)
          : ["runs:read"],
        ...(input.scope && typeof input.scope === "object"
          ? { scope: input.scope as MockControlState["grants"][number]["scope"] }
          : {}),
        grantedBy: "owner",
      };
      state.grants.unshift(grant);
      return { body: { grant, token: `thm_tok_mockup_${id}` } };
    }

    case "tokens.revoke": {
      const grantId = str(input.grantId);
      const idx = state.grants.findIndex((g) => g.id === grantId);
      const grant = state.grants[idx];
      if (grant) state.grants[idx] = { ...grant, revoked: true };
      return { body: { grantId, revoked: true } };
    }

    case "plugins.list": {
      const offlineMode = state.settings.registries.offlineMode;
      const pluginsRegistryActive = !offlineMode && state.settings.registries.plugins.enabled;
      const registrySource: RegistrySource = pluginsRegistryActive ? "remote" : "offline";
      return {
        body: {
          plugins: state.plugins.map((p) => enrichMockPlugin(p, pluginsRegistryActive)),
          available: state.availablePlugins,
          offlineMode,
          registrySource,
          ...(pluginsRegistryActive ? { checkedAt: nowIso } : {}),
        },
      };
    }

    case "plugins.update": {
      const plugName = str(input.name).trim();
      if (!PLUGIN_NAME_RE.test(plugName)) {
        return {
          status: 400,
          body: {
            error: { code: "VALIDATION_ERROR", message: `Invalid plugin slug "${plugName}".` },
          },
        };
      }
      const requestedVersion = str(input.version).trim();
      if (requestedVersion && !SEMVER_RE.test(requestedVersion)) {
        return {
          status: 400,
          body: {
            error: {
              code: "VALIDATION_ERROR",
              message: `Invalid semantic version "${requestedVersion}".`,
            },
          },
        };
      }
      const idx = state.plugins.findIndex((p) => p.name === plugName);
      const plug = state.plugins[idx];
      if (!plug) {
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: `Plugin "${plugName}" is not installed.` } },
        };
      }
      if (plug.core || plug.bundled) {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message: `Bundled or core plugin "${plugName}" updates with Control and cannot be updated independently.`,
            },
          },
        };
      }
      const offlineMode = state.settings.registries.offlineMode;
      const pluginsRegistryEnabled = state.settings.registries.plugins.enabled;
      const requestedSource = str(input.source, "auto");
      if (
        (offlineMode || !pluginsRegistryEnabled) &&
        requestedSource !== "local" &&
        requestedSource !== "bundled"
      ) {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message:
                "Remote plugin updates are unavailable while Fully offline mode or the plugins registry is disabled.",
            },
          },
        };
      }
      const meta = MOCK_PLUGIN_UPDATES[plugName];
      const targetVersion = requestedVersion || meta?.latestVersion || plug.version;
      const previousVersion = plug.version;
      const updated = isVersionNewer(targetVersion, plug.version);
      const restartRecommended = updated && Boolean(meta?.restartRecommended);
      const nextUiEntry = updated
        ? withCacheBustUiEntry(plug.uiEntry, targetVersion)
        : plug.uiEntry;
      if (updated) {
        state.plugins[idx] = {
          ...plug,
          version: targetVersion,
          overlayVersion: targetVersion,
          ...(nextUiEntry ? { uiEntry: nextUiEntry } : {}),
          ...(restartRecommended ? { restartRecommended: true } : {}),
        };
      }
      return {
        body: {
          name: plugName,
          previousVersion,
          version: updated ? targetVersion : plug.version,
          updated,
          source: updated
            ? requestedSource === "local" || requestedSource === "bundled"
              ? requestedSource
              : "remote"
            : "none",
          reloadedLive: updated && plug.enabled && !restartRecommended,
          restartRecommended,
          ...(restartRecommended
            ? { note: "Restart Control to finish applying this plugin update." }
            : {}),
          ...(nextUiEntry ? { uiEntry: nextUiEntry } : {}),
          ...(plug.cssEntry ? { cssEntry: plug.cssEntry } : {}),
        },
      };
    }

    case "plugins.install": {
      const source = str(input.source, "custom-plugin").trim();
      const slug = source
        .replace(/^@thermite\/plugin-/, "")
        .replace(/[^a-z0-9-]/gi, "-")
        .toLowerCase();
      const cat = state.availablePlugins.find((a) => a.name === slug || a.source === source);
      if (!state.plugins.some((p) => p.name === slug)) {
        state.plugins.push({
          name: slug,
          version: cat?.version ?? "1.0.0",
          description: cat?.description ?? "Installed plugin in mockup mode.",
          enabled: true,
        });
      }
      state.availablePlugins = state.availablePlugins.map((a) =>
        a.name === slug ? { ...a, installed: true } : a,
      );
      return { body: { name: slug, version: cat?.version ?? "1.0.0", installed: true } };
    }

    case "plugins.set_enabled": {
      const plugName = str(input.name);
      const enabled = Boolean(input.enabled);
      const idx = state.plugins.findIndex((p) => p.name === plugName);
      const plug = state.plugins[idx];
      if (plug?.core && !enabled) {
        return {
          status: 403,
          body: {
            error: {
              code: "FORBIDDEN",
              message: `${plugName} is a core plugin and cannot be disabled.`,
            },
          },
        };
      }
      if (plug) state.plugins[idx] = { ...plug, enabled };
      return { body: { name: plugName, enabled } };
    }

    case "plugins.uninstall": {
      const plugName = str(input.pluginName);
      const existing = state.plugins.find((p) => p.name === plugName);
      if (existing?.core) {
        return {
          status: 403,
          body: {
            error: {
              code: "FORBIDDEN",
              message: `${plugName} is a core plugin and cannot be uninstalled.`,
            },
          },
        };
      }
      state.plugins = state.plugins.filter((p) => p.name !== plugName);
      state.availablePlugins = state.availablePlugins.map((a) =>
        a.name === plugName ? { ...a, installed: false } : a,
      );
      return { body: { name: plugName, uninstalled: true } };
    }

    case "system.updates": {
      const offlineMode = state.settings.registries.offlineMode;
      const updatesRegistryActive = !offlineMode && state.settings.registries.updates.enabled;
      const pluginsRegistryActive = !offlineMode && state.settings.registries.plugins.enabled;
      const resolvedControl = resolveLatestControlVersion(
        state.version,
        updatesRegistryActive ? buildMockReleasesRegistry(nowIso) : null,
      );
      const minRunnerVersion = resolvedControl.release?.minRunnerVersion ?? MOCK_MIN_RUNNER_VERSION;
      const runners = state.machines.map((m) => ({
        machineId: m.machineId,
        name: m.name,
        runnerVersion: m.runnerVersion ?? null,
        status: classifyRunnerVersion(m.runnerVersion ?? null, state.version, minRunnerVersion),
        machineStatus: m.status,
      }));
      const plugins: Record<string, SystemPluginUpdateEntry> = {};
      for (const raw of state.plugins) {
        const enriched = enrichMockPlugin(raw, pluginsRegistryActive);
        plugins[raw.name] = {
          name: enriched.name,
          version: enriched.version,
          ...(enriched.bundledVersion ? { bundledVersion: enriched.bundledVersion } : {}),
          ...(enriched.overlayVersion ? { overlayVersion: enriched.overlayVersion } : {}),
          ...(enriched.latestVersion ? { latestVersion: enriched.latestVersion } : {}),
          updateAvailable: Boolean(enriched.updateAvailable),
          ...(enriched.updateSource ? { updateSource: enriched.updateSource } : {}),
          ...(enriched.updateSummary ? { updateSummary: enriched.updateSummary } : {}),
          ...(enriched.changelogUrl ? { changelogUrl: enriched.changelogUrl } : {}),
          ...(enriched.registrySource ? { registrySource: enriched.registrySource } : {}),
          ...(enriched.minThermite ? { minThermite: enriched.minThermite } : {}),
          ...(enriched.compatible !== undefined ? { compatible: enriched.compatible } : {}),
          ...(enriched.core !== undefined ? { core: enriched.core } : {}),
          ...(enriched.bundled !== undefined ? { bundled: enriched.bundled } : {}),
          ...(enriched.restartRecommended !== undefined
            ? { restartRecommended: enriched.restartRecommended }
            : {}),
        };
      }
      return {
        body: {
          offlineMode,
          control: {
            current: resolvedControl.current,
            latest: updatesRegistryActive ? resolvedControl.latest : null,
            updateAvailable: updatesRegistryActive && resolvedControl.updateAvailable,
            channel: resolvedControl.channel,
            registrySource: updatesRegistryActive ? "remote" : "offline",
            ...(updatesRegistryActive && resolvedControl.release?.publishedAt
              ? { publishedAt: resolvedControl.release.publishedAt }
              : {}),
            ...(updatesRegistryActive && resolvedControl.release?.notesUrl
              ? { notesUrl: resolvedControl.release.notesUrl }
              : {}),
            minRunnerVersion,
            upgradeCommand: MOCK_CONTROL_UPGRADE_COMMAND,
          },
          runners,
          plugins,
          upgradeCommand: MOCK_RUNNER_UPGRADE_COMMAND,
          controlUpgradeCommand: MOCK_CONTROL_UPGRADE_COMMAND,
          ...(updatesRegistryActive || pluginsRegistryActive ? { checkedAt: nowIso } : {}),
        },
      };
    }

    case "terminal.input":
      return { body: { runId: str(input.runId), accepted: true, delivery: "live" } };

    case "samples.matmul_cpu":
      return { body: { name: "matmul-cpu", yaml: MOCK_MATMUL_YAML } };

    case "templates.list": {
      const cat = str(input.category).trim().toLowerCase();
      const mode = str(input.mode).trim();
      const q = str(input.q).trim().toLowerCase();
      const { source, offlineMode } = resolveMockTemplateSource(state);
      const templates = MOCK_CURATED_TEMPLATES.filter((t) => {
        if (cat && !t.categories.includes(cat)) return false;
        if (mode && t.mode !== mode) return false;
        if (q) {
          const hay = [t.id, t.name, t.summary, t.mode, t.device ?? "", ...t.categories, ...t.tags]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }).map(toTemplateSummary);
      return {
        body: {
          templates,
          categories: [...MOCK_TEMPLATE_CATEGORIES],
          source,
          offlineMode,
          ...(source === "remote" ? { cachedAt: nowIso } : {}),
        },
      };
    }

    case "templates.get": {
      const templateId = str(input.templateId).trim();
      if (!TEMPLATE_ID_RE.test(templateId)) {
        return {
          status: 400,
          body: {
            error: {
              code: "VALIDATION_ERROR",
              message: `Invalid template slug "${templateId}".`,
            },
          },
        };
      }
      const found = MOCK_CURATED_TEMPLATES.find((t) => t.id === templateId);
      if (!found) {
        return {
          status: 404,
          body: {
            error: {
              code: "NOT_FOUND",
              message: `Template "${templateId}" not found.`,
            },
          },
        };
      }
      const { source, offlineMode } = resolveMockTemplateSource(state);
      return {
        body: {
          ...toTemplateSummary(found),
          yaml: found.yaml,
          source,
          offlineMode,
          ...(source === "remote" ? { cachedAt: nowIso } : {}),
        },
      };
    }

    default:
      return {
        status: 501,
        body: { error: { code: "INTERNAL", message: `Unmocked action: ${name}` } },
      };
  }
}

function handleNonActionRoute(ctx: MockRequestContext, nowIso: string): MockRouteResult | null {
  const { method, pathname, body, state } = ctx;
  const b = rec(body);

  if (method === "GET" && pathname === "/v1/health") {
    return {
      body: {
        ok: true,
        version: state.version,
        natsUrl: "nats://127.0.0.1:4222",
        wsFallbackUrl: "ws://127.0.0.1:8800/nats",
      },
    };
  }
  if (method === "GET" && pathname === "/v1/auth/status") {
    return {
      body: {
        hasOwner: true,
        authenticated: true,
        username: state.owner.username,
        displayName: state.owner.displayName,
        avatarUrl: state.owner.avatarUrl,
        principalId: state.owner.ownerId,
        noAuthLoopback: true,
      },
    };
  }
  if (method === "GET" && pathname === "/v1/auth/me") {
    return {
      body: {
        principalId: state.owner.ownerId,
        grant: {
          id: "gr_owner_session",
          label: "Owner session",
          principalKind: "owner_session",
          capabilities: ["*"],
          grantedBy: state.owner.ownerId,
        },
      },
    };
  }
  if (method === "GET" && pathname === "/v1/auth/profile") {
    return { body: { profile: state.owner } };
  }
  if (method === "PATCH" && pathname === "/v1/auth/profile") {
    state.owner = {
      ...state.owner,
      ...(typeof b.username === "string" ? { username: b.username } : {}),
      ...(typeof b.displayName === "string" ? { displayName: b.displayName } : {}),
      updatedAt: nowIso,
    };
    return { body: { profile: state.owner } };
  }
  if (method === "GET" && pathname === "/v1/dev/demo-tokens") {
    return {
      status: 404,
      body: { error: { code: "NOT_FOUND", message: "Not enabled in mockup." } },
    };
  }
  if (method === "POST" && pathname === "/v1/providers") {
    const id = `prov_${++state.nextSeq}`;
    const kind = str(b.kind, "openai");
    const cat = state.providerCatalog.find((c) => c.id === kind);
    const created = {
      id,
      kind,
      name: str(b.name, cat?.name ?? kind),
      authKind: cat?.authKind ?? "api_key",
      apiShape: cat?.apiShape ?? "openai_chat",
      baseUrl: str(b.baseUrl, cat?.baseUrl ?? "https://api.openai.com/v1"),
      defaultModel: cat?.defaultModels?.[0] ?? "gpt-5.2",
      modelIds: [...(cat?.defaultModels ?? ["gpt-5.2"])],
      enabled: true,
      isDefault: state.providers.length === 0,
      hasSecret: Boolean(b.apiKey),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    state.providers.push(created);
    return { body: { provider: created } };
  }
  if (method === "POST" && pathname === "/v1/providers/test") {
    return { body: { ok: true, latencyMs: 42, models: [{ id: "gpt-5.2", name: "gpt-5.2" }] } };
  }
  const provDelete = /^\/v1\/providers\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && provDelete?.[1]) {
    const providerId = decodeURIComponent(provDelete[1]);
    state.providers = state.providers.filter((p) => p.id !== providerId);
    return { body: { providerId, removed: true } };
  }
  const provEndpoint = /^\/v1\/providers\/([^/]+)\/endpoint$/.exec(pathname);
  if (method === "PATCH" && provEndpoint?.[1]) {
    const providerId = decodeURIComponent(provEndpoint[1]);
    const idx = state.providers.findIndex((p) => p.id === providerId);
    const cur = state.providers[idx];
    if (!cur)
      return {
        status: 404,
        body: { error: { code: "NOT_FOUND", message: "Provider not found." } },
      };
    const updated = { ...cur, baseUrl: str(b.baseUrl), updatedAt: nowIso };
    state.providers[idx] = updated;
    return { body: { provider: updated } };
  }
  const provCredentials = /^\/v1\/providers\/([^/]+)\/credentials$/.exec(pathname);
  if (method === "PATCH" && provCredentials?.[1]) {
    const providerId = decodeURIComponent(provCredentials[1]);
    const idx = state.providers.findIndex((p) => p.id === providerId);
    const cur = state.providers[idx];
    if (!cur)
      return {
        status: 404,
        body: { error: { code: "NOT_FOUND", message: "Provider not found." } },
      };
    const { authError: _dropErr, ...rest } = cur;
    const updated = {
      ...rest,
      hasSecret: true,
      authStatus: "valid" as const,
      authCheckedAt: nowIso,
      updatedAt: nowIso,
    };
    state.providers[idx] = updated;
    return { body: { provider: updated } };
  }
  if (method === "GET" && pathname === "/v1/git/credentials") {
    return { body: { credentials: state.gitCredentials } };
  }
  if (method === "POST" && pathname === "/v1/git/credentials") {
    const id = `gcred_${++state.nextSeq}`;
    const cred: GitCredentialSummary = {
      id,
      name: str(b.name, "Git Credential"),
      kind: b.kind === "ssh_key" ? "ssh_key" : "https_pat",
      forge: (b.forge as GitCredentialSummary["forge"]) ?? "github",
      host: str(b.host, "github.com"),
      pathPrefix: null,
      username: null,
      sshPublicKey: null,
      fingerprint: null,
      knownHosts: null,
      apiBase: null,
      isDefault: Boolean(b.isDefault),
      hasSecret: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    state.gitCredentials.unshift(cred);
    return { body: { credential: cred } };
  }
  if (method === "POST" && pathname === "/v1/git/credentials/test") {
    return {
      body: { ok: true, latencyMs: 68, defaultBranch: "main", headCommit: "a82f4e1", refCount: 4 },
    };
  }
  const gitCredId = /^\/v1\/git\/credentials\/([^/]+)$/.exec(pathname);
  if (gitCredId?.[1]) {
    const id = decodeURIComponent(gitCredId[1]);
    if (method === "DELETE") {
      state.gitCredentials = state.gitCredentials.filter((c) => c.id !== id);
      return { body: { deleted: true, id } };
    }
    if (method === "PATCH") {
      const idx = state.gitCredentials.findIndex((c) => c.id === id);
      const cur = state.gitCredentials[idx];
      if (!cur)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "Credential not found." } },
        };
      const updated = {
        ...cur,
        ...(typeof b.name === "string" ? { name: b.name } : {}),
        ...(typeof b.host === "string" ? { host: b.host } : {}),
        updatedAt: nowIso,
      };
      state.gitCredentials[idx] = updated;
      return { body: { credential: updated } };
    }
  }
  if (method === "POST" && pathname === "/v1/plugins/git-sync/push-to-remote") {
    return {
      body: { ok: true, branch: str(b.branch, "thermite/frontier"), commit: "a82f4e1" },
    };
  }
  if (pathname.startsWith("/v1/plugins/thermy/")) {
    const sub = pathname.slice("/v1/plugins/thermy/".length);
    const nowMs = Date.parse(nowIso) || Date.now();
    const activeRuns = Object.values(state.runs).filter(
      (r) => r.status === "running" || r.status === "paused",
    );
    const openNeeds = state.needs.filter((n) => n.status === "open");
    const defaultProvider = state.providers.find((p) => p.enabled !== false);
    const ready = Boolean(defaultProvider);
    const activeModel =
      state.thermyConfig.model || defaultProvider?.defaultModel || "claude-sonnet-4-6";
    const activeBriefEffort = state.thermyConfig.autoBriefEffort || "low";
    const inboxItems = openNeeds.map((n, idx) => {
      const run = state.runs[n.runId];
      const campName = run?.campaignName ?? n.runId;
      const summary = n.summary || `${campName}: ${n.kind.replace(/_/g, " ")}`;
      const kindLabel =
        n.kind === "audit_hold"
          ? "Audit hold"
          : n.kind === "research_oscillation"
            ? "Oscillation"
            : n.kind === "build_loop"
              ? "Build loop"
              : n.kind === "infra_paused"
                ? "Infra paused"
                : n.kind.replace(/_/g, " ");
      const actions =
        n.kind === "audit_hold"
          ? [
              { resolution: "approve", label: "Override hold & allow attempt", primary: true },
              { resolution: "decline", label: "Decline attempt & continue" },
            ]
          : n.kind === "research_oscillation"
            ? [
                { resolution: "resume", label: "Keep researching", primary: true },
                { resolution: "dismiss", label: "Accept grade & settle" },
              ]
            : [{ resolution: "resume", label: "Resume run", primary: true }];
      const steHeadline =
        n.kind === "audit_hold"
          ? `Candidate passed checks, but the Auditor flagged a diff on ${campName}`
          : `${kindLabel} paused ${campName} and needs review`;
      const steBody =
        n.kind === "audit_hold"
          ? `The candidate on **${campName}** cleared deterministic checks, but the Auditor paused promotion for human review.\n\n### What is wrong\n\n- ${summary}\n\n### What each button does\n\n- If you click **Override hold & allow attempt**, Control clears the hold and releases the candidate for promotion.\n- If you click **Decline attempt & continue**, Control rejects the candidate and resumes the lane.\n\n### Recommendation\n\nReview the diff excerpt below, then choose **Override hold & allow attempt** or **Decline attempt & continue**.`
          : `Control paused **${campName}** after a ${kindLabel.toLowerCase()} trigger.\n\n### What is wrong\n\n- ${summary}\n\n### What each button does\n\n- If you click **${actions[0]?.label ?? "Resume run"}**, Control clears this hold and resumes work.`;
      const itemId = `inbox_${n.needId}`;
      const sessionId = `sess_inbox_${n.needId}`;
      const turnId = `turn_brief_${n.needId}`;
      const briefing = ready
        ? {
            status: "ready" as const,
            headline: steHeadline,
            bodyMarkdown: steBody,
            sessionId,
            turnId,
            toolStepsCount: 4,
            durationMs: 3100,
            model: activeModel,
            effort: activeBriefEffort,
            updatedAt: new Date(nowMs - (idx + 1) * 18 * 60_000).toISOString(),
          }
        : {
            status: "skipped" as const,
            skipReason: "no_provider",
            updatedAt: nowIso,
          };
      return {
        id: itemId,
        needId: n.needId,
        needKind: n.kind,
        runId: n.runId,
        campaignName: campName,
        kindLabel,
        subject: ready ? steHeadline : summary,
        preview: summary.slice(0, 140),
        body: ready ? steBody : summary,
        rawSummary: summary,
        ...(n.kind === "audit_hold"
          ? {
              evidenceLabel: `Flagged diff excerpt · ${campName}`,
              evidenceCode:
                "@@ -139,4 +139,6 @@\n-  float acc = prev + a_val * b_val;\n+  // Keep FP32 accumulation below 1e-3 tol\n+  float acc = __fmaf_rn(a_val, b_val, prev);",
            }
          : {}),
        footnote: `${campName} · ${n.kind}`,
        createdAt: new Date(nowMs - (idx + 1) * 18 * 60_000).toISOString(),
        unread: true,
        starred: idx === 0,
        archived: false,
        status: "open",
        ...(ready ? { sessionId } : {}),
        actions,
        briefing,
      };
    });
    const baseSessions =
      state.scenario === "fresh-install"
        ? []
        : [
            {
              id: "sess_morning_01",
              title: "Morning lab check-in",
              updatedAt: new Date(nowMs - 14 * 60_000).toISOString(),
              current: true,
              scopeKind: "general",
              turnCount: 2,
              lastPreview:
                "matmul-cpu is up +66.7% vs baseline; cuda-kernel-port has 1 audit hold awaiting your decision.",
              turns: [
                {
                  id: "t_m1",
                  userText: "Give me a quick status on overnight campaigns.",
                  reply:
                    "Two runs made clean progress overnight:\n\n- **matmul-cpu** reached **6.12 time_ms** (+66.7% vs baseline) with all guards passing.\n- **cuda-kernel-port** passed 3 of 4 goals and has 1 **Audit hold** waiting in your Inbox.\n- **kv-cache-quant-survey** finished 2 research rounds on Control.",
                  done: true,
                  createdAt: new Date(nowMs - 14 * 60_000).toISOString(),
                },
              ],
            },
            {
              id: "sess_cuda_01",
              title: "cuda-kernel-port",
              updatedAt: new Date(nowMs - 48 * 60_000).toISOString(),
              current: false,
              scopeKind: "campaign",
              scopeId: "cmp_goal_cuda",
              campaignName: "cuda-kernel-port",
              runId: "run_goal_cuda",
              turnCount: 1,
              lastPreview: "Checked g_accuracy hold diff on kernels/fp8_gemm.cu.",
              turns: [
                {
                  id: "t_c1",
                  userText: "Why is cuda-kernel-port held?",
                  reply:
                    "The auditor flagged a small rounding tolerance note on `g_accuracy` (`max_rel_err = 0.0008 <= 0.001`). Deterministic tests and accuracy bounds passed cleanly.",
                  done: true,
                  createdAt: new Date(nowMs - 48 * 60_000).toISOString(),
                },
              ],
            },
          ];

    if (method === "GET" && sub === "status") {
      return {
        body: {
          enabled: true,
          backend: "fxbot",
          ready,
          ...(!ready ? { degradedReason: "Connect a model provider in Setup › Providers." } : {}),
          ...(defaultProvider
            ? {
                providerId: defaultProvider.id,
                model: defaultProvider.defaultModel || "claude-sonnet-4-6",
                effort: "medium",
              }
            : {}),
          permissionMode: "ask",
          pendingAsksCount: 0,
          unreadInboxCount: inboxItems.length,
          activeSessionId: baseSessions[0]?.id,
          commands: [
            { name: "compact", description: "Compact this conversation thread" },
            { name: "fresh", description: "Start a fresh thread in this scope" },
          ],
        },
      };
    }
    if (method === "GET" && sub === "briefing") {
      const isQuiet = state.scenario === "fresh-install";
      const useThermyBrief = !isQuiet && ready && state.thermyConfig.autoBriefHome;
      const headline = isQuiet
        ? "All quiet across your lab."
        : useThermyBrief
          ? openNeeds.length > 0
            ? "One audit hold needs review; matmul is climbing"
            : "All active campaigns are progressing cleanly"
          : openNeeds.length > 0
            ? `${openNeeds.length} ${openNeeds.length === 1 ? "decision waits" : "decisions wait"} in Inbox`
            : "Campaigns are running steadily";
      const narrative = isQuiet
        ? "No campaigns are running and your Inbox is clear. Describe what you want to optimize below, or start a new campaign."
        : useThermyBrief
          ? "Overnight, **matmul-cpu** improved +66.7% vs baseline down to **6.12 ms**, and **cuda-kernel-port** cleared 3 of 4 campaign goals. **kv-cache-quant-survey** completed two research rounds cleanly.\n\nStart in Inbox with the Auditor hold on **cuda-kernel-port** — deterministic tests and accuracy bounds passed cleanly."
          : "`matmul-cpu`, `cuda-kernel-port`, and `kv-cache-quant-survey` are active across your online machines. Open any item in the panels on the right or click **Refresh** for a written brief.";
      return {
        body: {
          generatedAt: nowIso,
          headline,
          summary: narrative,
          narrative,
          source: useThermyBrief ? "thermy" : "deterministic",
          status: useThermyBrief ? "ready" : "fallback",
          ...(useThermyBrief
            ? {
                updatedAt: new Date(nowMs - 2 * 60_000).toISOString(),
                model: activeModel,
                effort: activeBriefEffort,
              }
            : {}),
          stale: false,
          activeRunsCount: activeRuns.length,
          openNeedsCount: openNeeds.length,
          unreadInboxCount: inboxItems.length,
          pendingAsksCount: 0,
          highlights: [
            ...inboxItems.slice(0, 2).map((it) => ({
              kind: "need" as const,
              id: it.id,
              title: it.subject.slice(0, 90),
              detail: `${it.campaignName} · ${it.kindLabel}`,
              href: `#/plugins/inbox?item=${encodeURIComponent(it.id)}`,
            })),
            ...activeRuns.slice(0, 2).map((r) => ({
              kind: "run" as const,
              id: r.runId,
              title: (r.campaignName ?? r.runId).slice(0, 90),
              detail: `${r.mode} · ${r.status}`,
              href: `#/runs/${encodeURIComponent(r.runId)}`,
            })),
          ],
        },
      };
    }
    if (method === "POST" && sub === "briefing/refresh") {
      if (!ready) {
        return {
          body: { status: "fallback", alreadyRunning: false, skippedReason: "no_provider" },
        };
      }
      if (state.scenario === "fresh-install") {
        return {
          body: { status: "fallback", alreadyRunning: false, skippedReason: "quiet_lab" },
        };
      }
      return { body: { status: "ready", alreadyRunning: false } };
    }
    if (method === "GET" && sub === "sessions") {
      return {
        body: {
          sessions: baseSessions.map(({ turns: _t, ...summary }) => summary),
          next: null,
        },
      };
    }
    if (method === "GET" && sub.startsWith("sessions/")) {
      const sid = decodeURIComponent(sub.slice("sessions/".length));
      const found = baseSessions.find((s) => s.id === sid) ?? baseSessions[0];
      if (!found) {
        return {
          body: {
            id: sid,
            title: "New chat",
            updatedAt: nowIso,
            current: true,
            turns: [],
          },
        };
      }
      return { body: found };
    }
    if (method === "POST" && sub === "sessions/new") {
      return {
        body: {
          id: `sess_${nowMs.toString(36)}`,
          title: str(b.title, "New chat"),
          updatedAt: nowIso,
          current: true,
          ...(typeof b.scopeKind === "string" ? { scopeKind: b.scopeKind } : {}),
          ...(typeof b.scopeId === "string" ? { scopeId: b.scopeId } : {}),
          turns: [],
        },
      };
    }
    if (method === "POST" && (sub === "send" || sub === "stop")) {
      return {
        body: {
          ok: true,
          sessionId: str(b.sessionId, baseSessions[0]?.id ?? "sess_morning_01"),
          turnId: `turn_${nowMs.toString(36)}`,
        },
      };
    }
    if (method === "GET" && sub === "inbox") {
      return {
        body: { items: inboxItems, unreadCount: inboxItems.length, totalCount: inboxItems.length },
      };
    }
    if (method === "GET" && sub.startsWith("inbox/")) {
      const rest = sub.slice("inbox/".length);
      if (rest && !rest.includes("/")) {
        const rawRef = decodeURIComponent(rest);
        const itemId = normalizeInboxItemRef(rawRef);
        const found = inboxItems.find((it) => it.id === itemId || it.needId === itemId);
        if (!found) {
          return {
            status: 404,
            body: { error: { code: "NOT_FOUND", message: `Inbox item "${itemId}" not found.` } },
          };
        }
        return {
          body: {
            item: found,
            investigationSteps:
              found.briefing.status === "ready"
                ? [
                    {
                      tool: "runs_get",
                      summary: `Checked run ${found.runId}`,
                      ok: true,
                      durationMs: 36,
                    },
                    {
                      tool: "needs_list",
                      summary: `Read open hold ${found.needId}`,
                      ok: true,
                      durationMs: 22,
                    },
                    {
                      tool: "attempts_diff",
                      summary: `Inspected diff for ${found.campaignName}`,
                      ok: true,
                      durationMs: 61,
                    },
                    {
                      tool: "attempts_logs",
                      summary: "Verified deterministic check outputs",
                      ok: true,
                      durationMs: 48,
                    },
                  ]
                : [],
            replies: [],
          },
        };
      }
    }
    if (method === "POST" && sub.startsWith("inbox/") && sub.endsWith("/briefing/refresh")) {
      const itemId = decodeURIComponent(sub.slice("inbox/".length, -"/briefing/refresh".length));
      return {
        body: {
          itemId,
          status: ready ? "ready" : "skipped",
          ...(ready ? { sessionId: `sess_inbox_${itemId}` } : {}),
          alreadyRunning: false,
        },
      };
    }
    if (method === "POST" && sub === "inbox/update") {
      return { body: { ok: true, items: inboxItems } };
    }
    if (method === "POST" && sub.startsWith("inbox/") && sub.endsWith("/reply")) {
      const itemId = decodeURIComponent(sub.slice("inbox/".length, -"/reply".length));
      return {
        body: {
          itemId,
          sessionId: `sess_inbox_${itemId}`,
          messageId: `msg_${nowMs.toString(36)}`,
        },
      };
    }
    if (method === "GET" && sub === "permissions") {
      return { body: { mode: "ask", asks: [], rules: [] } };
    }
    if (method === "PATCH" && sub === "permissions/mode") {
      return { body: { mode: str(b.mode, "ask"), asks: [], rules: [] } };
    }
    if (method === "GET" && sub === "config") {
      return {
        body: {
          ...(defaultProvider
            ? {
                providerId: state.thermyConfig.providerId || defaultProvider.id,
                model: activeModel,
                effort: state.thermyConfig.effort,
              }
            : {}),
          instructions: state.thermyConfig.instructions,
          dailySpendCapUsd: state.thermyConfig.dailySpendCapUsd,
          soulOverride: state.thermyConfig.soulOverride,
          idleCompactMinutes: state.thermyConfig.idleCompactMinutes,
          idleCompactTokens: state.thermyConfig.idleCompactTokens,
          autoBriefInbox: state.thermyConfig.autoBriefInbox,
          autoBriefHome: state.thermyConfig.autoBriefHome,
          autoBriefEffort: state.thermyConfig.autoBriefEffort,
          autoBriefKinds: state.thermyConfig.autoBriefKinds,
          effectiveSoulSource: "default",
          soulCustomized: false,
          bundledSkillsCount: 7,
          docsCount: 65,
        },
      };
    }
    if (method === "PATCH" && sub === "config") {
      if (typeof b.providerId === "string") state.thermyConfig.providerId = b.providerId;
      if (typeof b.model === "string") state.thermyConfig.model = b.model;
      if (
        b.effort === "default" ||
        b.effort === "low" ||
        b.effort === "medium" ||
        b.effort === "high"
      ) {
        state.thermyConfig.effort = b.effort;
      }
      if (typeof b.instructions === "string") state.thermyConfig.instructions = b.instructions;
      if (typeof b.idleCompactMinutes === "number") {
        state.thermyConfig.idleCompactMinutes = b.idleCompactMinutes;
      }
      if (typeof b.idleCompactTokens === "number") {
        state.thermyConfig.idleCompactTokens = b.idleCompactTokens;
      }
      if (typeof b.autoBriefInbox === "boolean") {
        state.thermyConfig.autoBriefInbox = b.autoBriefInbox;
      }
      if (typeof b.autoBriefHome === "boolean") {
        state.thermyConfig.autoBriefHome = b.autoBriefHome;
      }
      if (
        b.autoBriefEffort === "default" ||
        b.autoBriefEffort === "low" ||
        b.autoBriefEffort === "medium" ||
        b.autoBriefEffort === "high"
      ) {
        state.thermyConfig.autoBriefEffort = b.autoBriefEffort;
      }
      if (Array.isArray(b.autoBriefKinds)) {
        state.thermyConfig.autoBriefKinds = b.autoBriefKinds.filter(
          (k): k is string => typeof k === "string" && k.length > 0,
        );
      }
      return {
        body: {
          ...state.thermyConfig,
          ...b,
        },
      };
    }
    if (method === "GET" && sub === "memories") {
      return { body: { memories: [] } };
    }
    if (method === "GET" && sub === "library") {
      return { body: { items: [] } };
    }
    if (method === "POST" && sub === "library/upload") {
      const name = str(b.name, "pasted-image.png");
      const rawType = str(b.contentType, "application/octet-stream");
      const baseType = (rawType.split(";")[0] ?? "").trim().toLowerCase();
      const type =
        baseType === "image/jpg"
          ? "image/jpeg"
          : baseType.startsWith("image/")
            ? baseType
            : rawType;
      const b64 = str(b.contentBase64, "");
      const sizeBytes = b64 ? Math.floor((b64.length * 3) / 4) : str(b.text, "").length;
      return {
        status: 201,
        body: {
          item: {
            id: `lib_${nowMs.toString(36)}`,
            name,
            type,
            sizeBytes,
            updatedAt: nowIso,
          },
        },
      };
    }
    if (method === "DELETE" && sub.startsWith("library/")) {
      return { body: { deleted: true } };
    }
    if (method === "GET" && sub === "bot-plugins") {
      return {
        body: {
          plugins: [
            {
              id: "thermite-skill:campaign-setup",
              name: "campaign-setup",
              kind: "skill",
              summary: "Inspect a repository, check lab hardware, and draft thermite.yaml.",
              enabled: true,
              core: false,
              installed: true,
              allowed: true,
              status: "active",
            },
            {
              id: "thermite-skill:inspect-run",
              name: "inspect-run",
              kind: "skill",
              summary: "Inspect run progress, frontier attempts, diffs, and logs.",
              enabled: true,
              core: false,
              installed: true,
              allowed: true,
              status: "active",
            },
            {
              id: "routines",
              name: "Routines",
              kind: "code",
              summary: "Scheduled check-ins and morning briefs.",
              enabled: true,
              core: false,
              installed: true,
              allowed: true,
              status: "active",
            },
          ],
        },
      };
    }
    if (method === "POST" && (sub === "ui/context" || sub === "ui/command-result")) {
      return { body: { ok: true } };
    }
  }
  if (method === "GET" && pathname === "/v1/plugins/dashboards/items") {
    return {
      body: {
        editable: false,
        dashboards: [
          {
            id: "builtin-token-llm-analytics",
            name: "Token & LLM Request Analytics",
            description: "LLM spend, token volume over time, and p95 latency across runs.",
            builtin: true,
            scope: "workspace",
            scopeId: null,
            scopeRunIds: null,
            scopeCampaignIds: null,
            version: 4,
            defaultWindow: "24h",
            createdBy: "system",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            widgets: [
              {
                id: "w-llm-total-cost",
                title: "Total LLM Spend",
                subtitle: "Estimated spend & request volume",
                type: "stat",
                colSpan: 4,
                dataset: "llm_requests",
                measures: [
                  { agg: "sum", field: "cost_usd", alias: "cost_usd" },
                  { agg: "count", alias: "requests" },
                ],
                groupBy: [],
                filters: [],
                orderBy: [],
                limit: 1,
                unit: "usd",
              },
              {
                id: "w-llm-total-tokens",
                title: "Total Tokens",
                subtitle: "Prompt + completion & cache reads",
                type: "stat",
                colSpan: 4,
                dataset: "llm_requests",
                measures: [
                  { agg: "sum", field: "total_tokens", alias: "total_tokens" },
                  { agg: "sum", field: "cache_read_tokens", alias: "cache_read_tokens" },
                ],
                groupBy: [],
                filters: [],
                orderBy: [],
                limit: 1,
                unit: "tokens",
              },
              {
                id: "w-llm-p95-latency",
                title: "p95 Request Latency",
                subtitle: "End-to-end model response duration",
                type: "stat",
                colSpan: 4,
                dataset: "llm_requests",
                measures: [{ agg: "p95", field: "duration_ms", alias: "p95_ms" }],
                groupBy: [],
                filters: [],
                orderBy: [],
                limit: 1,
                unit: "ms",
              },
              {
                id: "w-llm-tokens-over-time",
                title: "Token Usage Over Time",
                subtitle: "Token volume over time grouped by model",
                type: "line",
                colSpan: 12,
                dataset: "llm_requests",
                measures: [{ agg: "sum", field: "total_tokens", alias: "total_tokens" }],
                groupBy: ["model"],
                timeBucketSec: 3600,
                filters: [],
                orderBy: [{ field: "bucket_ms", dir: "asc" }],
                limit: 500,
                unit: "tokens",
              },
            ],
          },
        ],
      },
    };
  }
  if (method === "GET" && pathname === "/v1/plugins/notebooks/items") {
    return { body: { notebooks: [] } };
  }
  if (method === "GET" && pathname === "/v1/plugins/notebooks/sessions") {
    return { body: { sessions: [] } };
  }
  if (method === "GET" && pathname === "/v1/plugins/nats/overview") {
    return {
      body: {
        collectedAt: nowIso,
        mode: "live",
        degradedReason: null,
        server: {
          serverId: "nats_mock_01",
          version: "2.15.1",
          uptime: "4d 11h",
          connections: Math.max(1, state.machines.length + 1),
          totalConnections: 18,
          subscriptions: 24,
          inMsgs: 14_820,
          outMsgs: 19_410,
          inBytes: 8_420_000,
          outBytes: 11_900_000,
          memBytes: 42_000_000,
          cpuPct: 0.4,
          slowConsumers: 0,
        },
        jetstream: {
          enabled: true,
          streams: 3,
          consumers: 6,
          messages: 1_240,
          bytes: 4_850_000,
          maxMemoryBytes: 268_435_456,
          maxStorageBytes: 10_737_418_240,
        },
      },
    };
  }
  if (method === "GET" && pathname === "/v1/plugins/nats/streams") {
    return {
      body: {
        collectedAt: nowIso,
        mode: "live",
        degradedReason: null,
        streams: [
          {
            name: "THERMITE_JOBS",
            subjects: ["thermite.jobs.>"],
            messages: 642,
            bytes: 2_410_000,
            consumerCount: 3,
            retention: "workqueue",
            storage: "file",
          },
          {
            name: "THERMITE_EVENTS",
            subjects: ["thermite.events.>"],
            messages: 598,
            bytes: 2_440_000,
            consumerCount: 3,
            retention: "limits",
            storage: "file",
          },
        ],
      },
    };
  }
  if (method === "GET" && pathname === "/v1/plugins/web/providers") {
    return {
      body: {
        offlineMode: state.settings.registries.offlineMode,
        searchOrder: ["parallel-free"],
        fetchOrder: ["direct-fetch"],
        parallelFreeEnabled: false,
        allowNonAirGappedWorkers: false,
        maxCallsPerTurn: 20,
        requestTimeoutMs: 15_000,
        maxBodyBytes: 2_097_152,
        allowDomains: [],
        blockDomains: [],
        providers: [
          {
            id: "direct-fetch",
            name: "Direct Fetch",
            category: "builtin",
            capabilities: ["fetch"],
            authKind: "none",
            summary: "SSRF-safe built-in HTTP(S) reader with zero external API keys.",
            requiresSecret: false,
            allowHttpLan: false,
            alwaysEnabled: true,
            configured: true,
            enabled: true,
            baseUrl: "",
            hasSecret: false,
            secretHint: "",
            health: "ready",
            healthDetail: "Ready",
            lastTestedAt: nowIso,
            options: {},
          },
        ],
      },
    };
  }
  if (method === "POST" && pathname === "/v1/explorer/export") {
    const parsed = ExplorerExportRequestSchema.safeParse(b);
    if (!parsed.success) {
      return {
        status: 400,
        body: {
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid explorer export request.",
            details: parsed.error.issues,
          },
        },
      };
    }
    const req = parsed.data;
    const filterInput: Record<string, unknown> = {
      ...(req.sources ? { sources: req.sources } : req.source ? { sources: [req.source] } : {}),
      ...(req.streams ? { streams: req.streams } : req.stream ? { streams: [req.stream] } : {}),
      ...(req.levels ? { levels: req.levels } : req.level ? { levels: [req.level] } : {}),
      ...(req.runId ? { runId: req.runId } : {}),
      ...(req.campaignId ? { campaignId: req.campaignId } : {}),
      ...(req.attemptId ? { attemptId: req.attemptId } : {}),
      ...(req.jobId ? { jobId: req.jobId } : {}),
      ...(req.stepId ? { stepId: req.stepId } : {}),
      ...(req.machineId ? { machineId: req.machineId } : {}),
      ...(req.laneId ? { laneId: req.laneId } : {}),
      ...(req.modelId ? { modelId: req.modelId } : {}),
      ...(req.providerId ? { providerId: req.providerId } : {}),
      ...(req.outcome ? { outcome: req.outcome } : {}),
      ...(req.exclude ? { exclude: req.exclude } : {}),
      ...((req.query ?? req.q) ? { q: req.query ?? req.q } : {}),
      ...((req.sinceMs ?? req.fromMs) ? { fromMs: req.sinceMs ?? req.fromMs } : {}),
      ...((req.untilMs ?? req.toMs) ? { toMs: req.untilMs ?? req.toMs } : {}),
      order: req.order,
    };
    const matched = filterMockLogs(state, filterInput).slice(0, req.maxRows);
    const reqById = new Map(state.llmRequests.map((r) => [r.requestId, r]));
    const capturePayloads =
      req.includePayloads && state.settings.observability.captureLlmPayloads !== "metadata_only";

    let text: string;
    let contentType: string;
    if (req.format === "csv") {
      contentType = "text/csv; charset=utf-8";
      const cols = req.includePayloads
        ? EXPLORER_EXPORT_CSV_COLUMNS_WITH_PAYLOADS
        : EXPLORER_EXPORT_CSV_COLUMNS;
      const lines = [formatCsvRow(cols)];
      for (const e of matched) {
        const llm = e.requestId ? reqById.get(e.requestId) : undefined;
        const clonePath = e.runId ? buildPlane1GitClonePath(e.runId) : "";
        const base = [
          e.id,
          e.atMs,
          e.seq,
          e.source,
          e.stream,
          e.level,
          e.runId ?? "",
          e.campaignId ?? "",
          e.attemptId ?? "",
          e.jobId ?? "",
          e.stepId ?? "",
          e.machineId ?? "",
          e.laneId ?? "",
          e.modelId ?? "",
          e.providerId ?? "",
          e.requestId ?? "",
          e.outcome ?? "",
          llm?.durationMs ?? "",
          e.message,
          clonePath,
        ];
        if (req.includePayloads) {
          base.push(
            capturePayloads && llm?.requestBody ? JSON.stringify(llm.requestBody) : "",
            capturePayloads && llm?.responseBody ? JSON.stringify(llm.responseBody) : "",
          );
        }
        lines.push(formatCsvRow(base));
      }
      text = lines.join("");
    } else {
      contentType = "application/x-ndjson; charset=utf-8";
      text = matched
        .map((e) => {
          const llm = e.requestId ? reqById.get(e.requestId) : undefined;
          const row: Record<string, unknown> = {
            ...e,
            ...(llm ? { durationMs: llm.durationMs } : {}),
            ...(e.runId ? { gitClonePath: buildPlane1GitClonePath(e.runId) } : {}),
            ...(req.includePayloads
              ? {
                  requestBody: capturePayloads ? (llm?.requestBody ?? null) : null,
                  responseBody: capturePayloads ? (llm?.responseBody ?? null) : null,
                }
              : {}),
          };
          return JSON.stringify(row);
        })
        .join("\n")
        .concat(matched.length > 0 ? "\n" : "");
    }
    return {
      status: 200,
      body: text,
      headers: {
        "content-type": contentType,
        "content-disposition": `attachment; filename="thermite-explorer-export.${req.format}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-thermite-export-max-rows": String(MAX_EXPORT_ROWS),
        "x-thermite-export-max-bytes": String(MAX_EXPORT_BYTES),
      },
    };
  }
  return null;
}

export function createMockControlHandler(options: MockControlOptions = {}): MockControlController {
  let scenario: MockupScenarioId = options.scenario ?? "active-lab";
  const now = options.now ?? (() => Date.now());
  let state = createMockState(scenario, now());
  seedMockWaveBState(state);
  let overrides: readonly MockRouteOverride[] = options.routeOverrides ?? [];

  return {
    getState: () => state,
    getScenario: () => scenario,
    reset: (nextScenario) => {
      scenario = nextScenario ?? scenario;
      state = createMockState(scenario, now());
      seedMockWaveBState(state);
    },
    setRouteOverrides: (next) => {
      overrides = next;
    },
    handleRequest: async (rawUrl: string, init?: RequestInit): Promise<MockRouteResult | null> => {
      const url = normalizeUrl(rawUrl);
      if (!url?.pathname.startsWith("/v1/")) return null;
      const method = (init?.method ?? "GET").toUpperCase();
      let body: unknown;
      if (typeof init?.body === "string" && init.body.trim()) {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const ctx: MockRequestContext = {
        method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        body,
        state,
      };
      for (const override of overrides) {
        const res = override(ctx);
        if (res) return res;
      }
      const nowMs = now();
      const nonAction = handleNonActionRoute(ctx, new Date(nowMs).toISOString());
      if (nonAction) return nonAction;

      const matched = matchRoute(method, url.pathname);
      if (!matched) {
        return {
          status: 404,
          body: {
            error: { code: "NOT_FOUND", message: `Unmocked route: ${method} ${url.pathname}` },
          },
        };
      }
      const input = {
        ...parseQueryRecord(url.searchParams),
        ...rec(body),
        ...matched.params,
      };
      return handleCoreAction(matched.name, input, state, nowMs);
    },
  };
}

class MockEventSource extends EventTarget {
  readonly url: string;
  readonly withCredentials = false;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    this.timer = setTimeout(() => {
      this.readyState = 1;
      const openEv = new Event("open");
      this.dispatchEvent(openEv);
      this.onopen?.(openEv);
      this.dispatchEvent(new MessageEvent("connected", { data: "{}" }));
      const m = /\/v1\/runs\/([^/]+)\/live/.exec(this.url);
      if (m?.[1]) {
        const runId = decodeURIComponent(m[1]);
        this.dispatchEvent(
          new MessageEvent("snapshot", {
            data: JSON.stringify({
              runId,
              lastSeq: 1,
              truncated: false,
              bytes: 128,
              entries: [
                {
                  seq: 1,
                  subject: `t.run.${runId}.live.agent`,
                  at: Date.now(),
                  data: {
                    role: "worker",
                    laneId: "lane-0",
                    kind: "assistant_text",
                    text: "Mockup live stream connected — inspect real React components directly.",
                  },
                },
              ],
            }),
          }),
        );
      }
    }, 10);
  }

  close(): void {
    this.readyState = 2;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export function installMockControlRuntime(options: MockControlOptions = {}): MockControlController {
  const controller = createMockControlHandler(options);
  const origFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const handled = await controller.handleRequest(rawUrl, init);
    if (handled) {
      const status = handled.status ?? 200;
      const contentType = handled.headers?.["content-type"] ?? "application/json";
      const payload =
        handled.body === undefined
          ? ""
          : typeof handled.body === "string" && !contentType.includes("application/json")
            ? handled.body
            : JSON.stringify(handled.body);
      return new Response(payload, {
        status,
        headers: { "content-type": contentType, ...handled.headers },
      });
    }
    return origFetch(input, init);
  };

  if (typeof globalThis !== "undefined") {
    (globalThis as unknown as { EventSource: typeof EventSource }).EventSource =
      MockEventSource as unknown as typeof EventSource;
  }

  return controller;
}
