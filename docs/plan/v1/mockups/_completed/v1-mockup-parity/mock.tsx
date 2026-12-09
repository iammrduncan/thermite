import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileTextIcon,
  FolderIcon,
  GripVerticalIcon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  LockIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  Trash2Icon,
  WifiOffIcon,
  WrenchIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useState, useSyncExternalStore } from "react";
import { registerSlot, registerTab, unregisterPlugin } from "../app/plugin-bridge.ts";
import type { MockupPhaseMockModule } from "./phase-types.ts";

interface TemplateSeed {
  readonly id: string;
  readonly name: string;
  readonly mode: "goal" | "hill_climb" | "research";
  readonly category: "gpu-kernels" | "cpu-systems" | "ml-research" | "compilers";
  readonly device: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly path: string;
  readonly yaml: string;
}

const CURATED_TEMPLATES: readonly TemplateSeed[] = [
  {
    id: "matmul-cpu",
    name: "Matrix Multiply (CPU)",
    mode: "hill_climb",
    category: "cpu-systems",
    device: "cpu",
    tags: ["cpu", "c", "simd"],
    summary: "Optimize C GEMM inner loop for lower time_ms under a strict max_abs_err guard.",
    path: "examples/cpu-systems/matmul-cpu/thermite.yaml",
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
    id: "cuda-fp8-gemm",
    name: "FP8 CUDA GEMM Kernel",
    mode: "goal",
    category: "gpu-kernels",
    device: "cuda",
    tags: ["cuda", "fp8", "gemm"],
    summary:
      "Multi-goal kernel port: compile, unit tests, accuracy <= 1e-3, and >= 420 TFLOP/s target.",
    path: "examples/gpu-kernels/cuda-fp8-gemm/thermite.yaml",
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
    category: "ml-research",
    device: "auto",
    tags: ["llm", "quantization", "survey"],
    summary:
      "Long-horizon literature and hypothesis run comparing sub-4-bit KV quantization schemes.",
    path: "examples/ml-research/kv-cache-survey/thermite.yaml",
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
    id: "triton-flash-attn",
    name: "Triton FlashAttention",
    mode: "hill_climb",
    category: "gpu-kernels",
    device: "cuda",
    tags: ["triton", "cuda", "attention"],
    summary: "Reduce forward+backward kernel latency with numerical equivalence guard.",
    path: "examples/gpu-kernels/triton-flash-attn/thermite.yaml",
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
  {
    id: "rust-json-parser",
    name: "Zero-Copy Rust JSON Parser",
    mode: "hill_climb",
    category: "cpu-systems",
    device: "cpu",
    tags: ["rust", "cpu", "parser"],
    summary: "Maximize MB/s parse throughput while passing RFC 8259 conformance tests.",
    path: "examples/cpu-systems/rust-json-parser/thermite.yaml",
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
    id: "llvm-pass-goal",
    name: "LLVM Loop Vectorizer Pass",
    mode: "goal",
    category: "compilers",
    device: "cpu",
    tags: ["llvm", "ir", "vectorize"],
    summary: "Reach deterministic codegen and benchmark speedup goals across IR fixtures.",
    path: "examples/compilers/llvm-pass-goal/thermite.yaml",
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
    id: "rag-eval-synthesis",
    name: "Retrieval Reranking Study",
    mode: "research",
    category: "ml-research",
    device: "auto",
    tags: ["retrieval", "rerank", "eval"],
    summary: "Structured hypothesis testing over hybrid BM25 + dense reranker recall trade-offs.",
    path: "examples/ml-research/rag-eval-synthesis/thermite.yaml",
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
];

const PLUGIN_UPDATE_CATALOG: Record<
  string,
  { readonly latestVersion: string; readonly updateSummary: string; readonly multiFile: boolean }
> = {
  "p2p-webrtc": {
    latestVersion: "1.1.0",
    updateSummary: "Faster ICE restart recovery and DTLS reconnect telemetry.",
    multiFile: true,
  },
  "knowledge-semantic": {
    latestVersion: "1.0.2",
    updateSummary: "Fixes chunk boundary split on fenced Markdown code blocks.",
    multiFile: false,
  },
  "machinelearning-models": {
    latestVersion: "1.2.0",
    updateSummary: "Adds resumable range download retries for multi-shard weights.",
    multiFile: true,
  },
};

type AgentRoleId = "worker_code" | "worker_research" | "teacher" | "reviewer" | "auditor";

const AGENT_ROLES: readonly { readonly id: AgentRoleId; readonly label: string }[] = [
  { id: "worker_code", label: "Worker" },
  { id: "worker_research", label: "Researcher" },
  { id: "teacher", label: "Teacher" },
  { id: "reviewer", label: "Reviewer" },
  { id: "auditor", label: "Auditor" },
];

interface SkillPackageFile {
  readonly path: string;
  readonly size: string;
}

interface InstalledSkill {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly description: string;
  readonly totalSize: string;
  readonly files: readonly SkillPackageFile[];
  readonly roles: Record<AgentRoleId, boolean>;
}

interface McpToolItem {
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly writes?: boolean;
}

interface InstalledMcpServer {
  readonly id: string;
  readonly name: string;
  readonly transport: "http" | "stdio";
  readonly endpoint: string;
  readonly usesSecret: boolean;
  readonly tools: readonly McpToolItem[];
  readonly roles: Record<AgentRoleId, boolean>;
}

interface SkillsMcpStoreState {
  readonly skills: readonly InstalledSkill[];
  readonly mcps: readonly InstalledMcpServer[];
}

function isMcpRoleBlocked(server: InstalledMcpServer, role: AgentRoleId): boolean {
  if (role === "worker_code" || role === "reviewer" || role === "auditor") return true;
  if ((server.transport === "stdio" || server.usesSecret) && role !== "teacher") return true;
  return false;
}

function mcpBlockReason(server: InstalledMcpServer, role: AgentRoleId): string {
  if (server.transport === "stdio" || server.usesSecret) {
    return "Local Stdio and secret-authenticated MCP servers can only be enabled on Teacher.";
  }
  return `${role === "worker_code" ? "Worker" : role === "reviewer" ? "Reviewer" : "Auditor"} stays air-gapped from external MCP servers.`;
}

const INITIAL_STORE: SkillsMcpStoreState = {
  skills: [
    {
      id: "skill-cuda-ptx",
      name: "cuda-ptx-checklist",
      source: "Built-in",
      description: "Occupancy, bank-conflict & warp-specialization rules with reference templates.",
      totalSize: "28 KiB",
      files: [
        { path: "SKILL.md", size: "9.4 KiB" },
        { path: "references/occupancy-rules.md", size: "8.1 KiB" },
        { path: "references/warp-specialization.md", size: "6.8 KiB" },
        { path: "templates/kernel_bench.cu", size: "3.7 KiB" },
      ],
      roles: {
        worker_code: true,
        worker_research: false,
        teacher: true,
        reviewer: true,
        auditor: false,
      },
    },
    {
      id: "skill-bench-rigor",
      name: "statistical-benchmark-rigor",
      source: "skills.sh/thermite/statistical-benchmark-rigor",
      description: "Paired AB/BA variance checks, bootstrap CI scripts, and reporting guidelines.",
      totalSize: "19 KiB",
      files: [
        { path: "SKILL.md", size: "7.2 KiB" },
        { path: "references/paired-ab-ba.md", size: "6.5 KiB" },
        { path: "scripts/check_ci.py", size: "5.3 KiB" },
      ],
      roles: {
        worker_code: true,
        worker_research: true,
        teacher: true,
        reviewer: true,
        auditor: true,
      },
    },
    {
      id: "skill-triton-playbook",
      name: "triton-kernel-playbook",
      source: "github.com/org/triton-skills/playbook",
      description: "Autotuning search grids, shared-memory tiling heuristics, and fusion patterns.",
      totalSize: "34 KiB",
      files: [
        { path: "SKILL.md", size: "11.0 KiB" },
        { path: "references/autotune-grids.md", size: "9.8 KiB" },
        { path: "references/shared-memory.md", size: "8.4 KiB" },
        { path: "examples/flash_fwd.py", size: "4.8 KiB" },
      ],
      roles: {
        worker_code: true,
        worker_research: false,
        teacher: true,
        reviewer: false,
        auditor: false,
      },
    },
  ],
  mcps: [
    {
      id: "mcp-arxiv",
      name: "arxiv-paper-search",
      transport: "http",
      endpoint: "https://mcp.arxiv-tools.example/v1",
      usesSecret: false,
      tools: [
        {
          name: "search_papers",
          description: "Search arXiv papers by query, category, and date range",
          enabled: true,
        },
        {
          name: "get_bibtex",
          description: "Return formatted BibTeX citation for an arXiv ID",
          enabled: true,
        },
        {
          name: "fetch_full_pdf",
          description: "Download full paper text (off by default to save context tokens)",
          enabled: false,
        },
      ],
      roles: {
        worker_code: false,
        worker_research: true,
        teacher: true,
        reviewer: false,
        auditor: false,
      },
    },
    {
      id: "mcp-tavily",
      name: "tavily-search",
      transport: "http",
      endpoint: "https://mcp.tavily.example/v1",
      usesSecret: true,
      tools: [
        {
          name: "web_search",
          description: "Search technical documentation, blogs, and benchmarks",
          enabled: true,
        },
        {
          name: "extract_page",
          description: "Extract clean markdown text from a single URL",
          enabled: true,
        },
        {
          name: "crawl_site",
          description: "Recursive multi-page site crawl",
          enabled: false,
        },
      ],
      roles: {
        worker_code: false,
        worker_research: false,
        teacher: true,
        reviewer: false,
        auditor: false,
      },
    },
    {
      id: "mcp-roofline",
      name: "local-roofline-mcp",
      transport: "stdio",
      endpoint: "npx -y @org/roofline-mcp --read-only",
      usesSecret: false,
      tools: [
        {
          name: "query_roofline_db",
          description: "Look up theoretical FLOP/s and memory bandwidth specs per GPU",
          enabled: true,
        },
        {
          name: "export_trace_csv",
          description: "Write local profiler summary CSV to disk",
          enabled: false,
          writes: true,
        },
      ],
      roles: {
        worker_code: false,
        worker_research: false,
        teacher: false,
        reviewer: false,
        auditor: false,
      },
    },
  ],
};

let sharedStore: SkillsMcpStoreState = INITIAL_STORE;
const storeListeners = new Set<() => void>();

function updateSkillsMcpStore(updater: (prev: SkillsMcpStoreState) => SkillsMcpStoreState) {
  sharedStore = updater(sharedStore);
  for (const fn of storeListeners) fn();
}

function useSkillsMcpStore(): SkillsMcpStoreState {
  return useSyncExternalStore(
    (cb) => {
      storeListeners.add(cb);
      return () => storeListeners.delete(cb);
    },
    () => sharedStore,
    () => sharedStore,
  );
}

function AddSkillDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (skill: InstalledSkill) => void;
}) {
  const [installVia, setInstallVia] = useState<"source" | "upload">("source");
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [description, setDescription] = useState("");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;
    const files: readonly SkillPackageFile[] =
      installVia === "upload"
        ? [
            { path: "SKILL.md", size: "6.4 KiB" },
            { path: "references/notes.md", size: "4.2 KiB" },
          ]
        : [
            { path: "SKILL.md", size: "8.1 KiB" },
            { path: "references/guide.md", size: "5.4 KiB" },
            { path: "templates/starter.txt", size: "1.9 KiB" },
          ];
    onAdd({
      id: `skill-${Date.now()}`,
      name: cleanName,
      source:
        installVia === "upload"
          ? "Uploaded package (.zip)"
          : source.trim() || `skills.sh/local/${cleanName}`,
      description: description.trim() || "Custom skill package installed locally.",
      totalSize: installVia === "upload" ? "10.6 KiB" : "15.4 KiB",
      files,
      roles: {
        worker_code: true,
        worker_research: false,
        teacher: true,
        reviewer: false,
        auditor: false,
      },
    });
    setName("");
    setSource("");
    setDescription("");
    onOpenChange(false);
  };

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add skill"
      description="Install a skill directory or archive containing SKILL.md and any supporting references, templates, or scripts."
    >
      <form onSubmit={handleSubmit} data-testid="add-skill-form" className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-foreground">Source</span>
          <M.Segmented
            small
            label="Skill install method"
            chosen={installVia}
            onChoose={(v) => setInstallVia(v as "source" | "upload")}
            options={[
              { value: "source", label: "Git / Registry URL" },
              { value: "upload", label: "Upload folder / .zip" },
            ]}
          />
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="add-skill-name" className="text-xs font-medium text-foreground">
            Skill name
          </label>
          <P.Input
            id="add-skill-name"
            data-testid="add-skill-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. kernel-profiling"
            className="h-8 font-mono text-base sm:text-xs"
          />
        </div>

        {installVia === "source" ? (
          <div className="flex flex-col gap-1">
            <label htmlFor="add-skill-url" className="text-xs font-medium text-foreground">
              Repository path or skills.sh slug
            </label>
            <P.Input
              id="add-skill-url"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="skills.sh/org/skill or https://github.com/org/repo/tree/main/skills/..."
              className="h-8 font-mono text-base sm:text-xs"
            />
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-border bg-sidebar/40 px-3 py-4 text-center text-xs text-muted-foreground">
            <FolderIcon className="mx-auto mb-1.5 size-4 text-quiet" aria-hidden="true" />
            Drop a skill directory or <code className="font-mono">.zip</code> archive containing{" "}
            <code className="font-mono">SKILL.md</code> and supporting files.
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label htmlFor="add-skill-desc" className="text-xs font-medium text-foreground">
            Description (optional)
          </label>
          <P.Input
            id="add-skill-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Short summary of when agents should use this skill"
            className="h-8 text-base sm:text-xs"
          />
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <P.Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </P.Button>
          <P.Button type="submit" size="sm" data-testid="add-skill-submit" disabled={!name.trim()}>
            Install skill
          </P.Button>
        </div>
      </form>
    </M.ResponsiveDialog>
  );
}

function AddMcpServerDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (server: InstalledMcpServer) => void;
}) {
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [endpoint, setEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;
    const usesSecret = transport === "http" && apiKey.trim().length > 0;
    const isTeacherOnly = transport === "stdio" || usesSecret;
    onAdd({
      id: `mcp-${Date.now()}`,
      name: cleanName,
      transport,
      endpoint:
        endpoint.trim() ||
        (transport === "stdio" ? `npx -y @org/${cleanName}` : `https://mcp.example/${cleanName}`),
      usesSecret,
      tools: [
        { name: "search", description: `Search records via ${cleanName}`, enabled: true },
        { name: "get_item", description: `Fetch full details for one record`, enabled: true },
        { name: "list_recent", description: `List recently updated items`, enabled: false },
      ],
      roles: {
        worker_code: false,
        worker_research: !isTeacherOnly,
        teacher: true,
        reviewer: false,
        auditor: false,
      },
    });
    setName("");
    setEndpoint("");
    setApiKey("");
    onOpenChange(false);
  };

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add MCP server"
      description="Connect a remote HTTP or local Stdio MCP server, then enable or disable individual tools."
    >
      <form onSubmit={handleSubmit} data-testid="add-mcp-form" className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="add-mcp-name" className="text-xs font-medium text-foreground">
            Server name
          </label>
          <P.Input
            id="add-mcp-name"
            data-testid="add-mcp-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. github-docs"
            className="h-8 font-mono text-base sm:text-xs"
          />
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-foreground">Transport</span>
          <M.Segmented
            small
            label="MCP transport"
            chosen={transport}
            onChoose={(v) => setTransport(v as "http" | "stdio")}
            options={[
              { value: "http", label: "Remote HTTP" },
              { value: "stdio", label: "Local Stdio" },
            ]}
          />
        </div>

        {transport === "http" ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="add-mcp-url" className="text-xs font-medium text-foreground">
                Endpoint URL
              </label>
              <P.Input
                id="add-mcp-url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://mcp.example.com/v1"
                className="h-8 font-mono text-base sm:text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="add-mcp-key" className="text-xs font-medium text-foreground">
                API key / Bearer token (optional)
              </label>
              <P.Input
                id="add-mcp-key"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Stored sealed (AES-256-GCM)"
                className="h-8 font-mono text-base sm:text-xs"
              />
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-1">
            <label htmlFor="add-mcp-cmd" className="text-xs font-medium text-foreground">
              Command &amp; arguments
            </label>
            <P.Input
              id="add-mcp-cmd"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="npx -y @org/my-mcp --read-only"
              className="h-8 font-mono text-base sm:text-xs"
            />
          </div>
        )}

        {(transport === "stdio" || apiKey.trim().length > 0) && (
          <p className="text-[11px] text-muted-foreground">
            Local Stdio and secret-authenticated MCP servers can only be enabled on{" "}
            <strong className="text-foreground">Teacher</strong>.
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <P.Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </P.Button>
          <P.Button type="submit" size="sm" data-testid="add-mcp-submit" disabled={!name.trim()}>
            Add server
          </P.Button>
        </div>
      </form>
    </M.ResponsiveDialog>
  );
}

let liveOfflineMode = false;
const offlineListeners = new Set<() => void>();

function setLiveOfflineMode(next: boolean) {
  if (liveOfflineMode === next) return;
  liveOfflineMode = next;
  for (const fn of offlineListeners) fn();
}

function useLiveOfflineMode(): boolean {
  return useSyncExternalStore(
    (cb) => {
      offlineListeners.add(cb);
      return () => offlineListeners.delete(cb);
    },
    () => liveOfflineMode,
    () => liveOfflineMode,
  );
}

function SkillsMcpSetupSection() {
  const offline = useLiveOfflineMode();
  const { skills, mcps } = useSkillsMcpStore();
  const [addSkillOpen, setAddSkillOpen] = useState(false);
  const [addMcpOpen, setAddMcpOpen] = useState(false);
  const [expandedSkills, setExpandedSkills] = useState<Record<string, boolean>>({});
  const [expandedMcps, setExpandedMcps] = useState<Record<string, boolean>>({
    "mcp-arxiv": true,
  });
  const [testedMcp, setTestedMcp] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");

  const toggleSkillRole = (skillId: string, role: AgentRoleId) => {
    updateSkillsMcpStore((prev) => ({
      ...prev,
      skills: prev.skills.map((s) =>
        s.id === skillId ? { ...s, roles: { ...s.roles, [role]: !s.roles[role] } } : s,
      ),
    }));
  };

  const toggleMcpRole = (mcpId: string, role: AgentRoleId) => {
    const target = mcps.find((m) => m.id === mcpId);
    if (!target || isMcpRoleBlocked(target, role)) return;
    updateSkillsMcpStore((prev) => ({
      ...prev,
      mcps: prev.mcps.map((m) =>
        m.id === mcpId ? { ...m, roles: { ...m.roles, [role]: !m.roles[role] } } : m,
      ),
    }));
  };

  const toggleMcpTool = (mcpId: string, toolName: string) => {
    updateSkillsMcpStore((prev) => ({
      ...prev,
      mcps: prev.mcps.map((m) =>
        m.id === mcpId
          ? {
              ...m,
              tools: m.tools.map((t) =>
                t.name === toolName && !t.writes ? { ...t, enabled: !t.enabled } : t,
              ),
            }
          : m,
      ),
    }));
  };

  const setAllMcpTools = (mcpId: string, enabled: boolean) => {
    updateSkillsMcpStore((prev) => ({
      ...prev,
      mcps: prev.mcps.map((m) =>
        m.id === mcpId
          ? { ...m, tools: m.tools.map((t) => (t.writes ? t : { ...t, enabled })) }
          : m,
      ),
    }));
  };

  return (
    <div className="space-y-6" data-testid="wave-c-skills-mcp-section">
      <div className="border-b border-border pb-3">
        <h2 className="text-base font-semibold text-foreground">Skills &amp; MCP</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Manage installed skill packages and MCP servers, choose which MCP tools are active, and
          set default access per agent role.
        </p>
      </div>

      {offline && (
        <M.Callout tone="needs" className="py-2">
          <span className="inline-flex items-center gap-2 text-xs text-foreground">
            <WifiOffIcon className="size-3.5 shrink-0 text-needs" aria-hidden="true" />
            <span>
              Offline mode is on — remote MCP servers are paused (0 outbound calls). Installed local
              skill packages stay active.
            </span>
          </span>
        </M.Callout>
      )}

      {notice && (
        <M.Callout tone="good" className="py-2">
          <span className="text-xs font-medium text-good">{notice}</span>
        </M.Callout>
      )}

      {/* 1. Skills (multi-file packages) */}
      <section className="space-y-2.5" data-testid="skills-list-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Skills ({skills.length})</h3>
            <p className="text-xs text-muted-foreground">
              Pinned skill directories (<code className="font-mono">SKILL.md</code> plus references,
              templates, and helper files).
            </p>
          </div>
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="add-skill-btn"
            onClick={() => setAddSkillOpen(true)}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            Add skill
          </P.Button>
        </div>

        <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
          {skills.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-muted-foreground">
              No skills installed yet.
            </div>
          ) : (
            skills.map((skill) => {
              const expanded = Boolean(expandedSkills[skill.id]);
              return (
                <div key={skill.id} data-testid={`skill-item-${skill.id}`}>
                  <div className="flex flex-col gap-2.5 px-4 py-3 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="font-mono text-[13px] font-semibold text-foreground">
                          {skill.name}
                        </strong>
                        <span className="font-mono text-[11px] text-quiet">
                          {skill.files.length} files · {skill.totalSize}
                        </span>
                      </div>
                      <p className="mt-0.5 text-muted-foreground">{skill.description}</p>
                      <div className="mt-0.5 font-mono text-[10.5px] break-all text-quiet">
                        {skill.source}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`skill-files-toggle-${skill.id}`}
                        onClick={() =>
                          setExpandedSkills((prev) => ({ ...prev, [skill.id]: !expanded }))
                        }
                      >
                        <FolderIcon className="size-3" aria-hidden="true" />
                        <span>Files ({skill.files.length})</span>
                        <ChevronDownIcon
                          className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
                          aria-hidden="true"
                        />
                      </P.Button>
                      <P.Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Remove ${skill.name}`}
                        onClick={() => {
                          updateSkillsMcpStore((prev) => ({
                            ...prev,
                            skills: prev.skills.filter((s) => s.id !== skill.id),
                          }));
                          setNotice(`Removed skill "${skill.name}".`);
                        }}
                        className="size-7 text-muted-foreground hover:text-wrong"
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </div>
                  </div>

                  {expanded && (
                    <div
                      data-testid={`skill-files-list-${skill.id}`}
                      className="border-t border-border bg-sidebar/40 px-4 py-2.5"
                    >
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                        {skill.files.map((f) => (
                          <div
                            key={f.path}
                            className="flex items-center justify-between gap-2 font-mono text-[11px]"
                          >
                            <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground">
                              <FileTextIcon
                                className="size-3 shrink-0 text-quiet"
                                aria-hidden="true"
                              />
                              <span className="truncate">{f.path}</span>
                            </span>
                            <span className="shrink-0 text-quiet tabular-nums">{f.size}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 2. MCP Servers (with per-tool editing) */}
      <section className="space-y-2.5" data-testid="mcp-list-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">MCP Servers ({mcps.length})</h3>
            <p className="text-xs text-muted-foreground">
              Installed MCP servers. Expand any server to toggle individual tools on or off.
            </p>
          </div>
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="add-mcp-btn"
            onClick={() => setAddMcpOpen(true)}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            Add MCP server
          </P.Button>
        </div>

        <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
          {mcps.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-muted-foreground">
              No MCP servers configured.
            </div>
          ) : (
            mcps.map((server) => {
              const expanded = Boolean(expandedMcps[server.id]);
              const activeTools = server.tools.filter((t) => t.enabled).length;
              const pausedOffline = offline && server.transport === "http";
              return (
                <div key={server.id} data-testid={`mcp-item-${server.id}`}>
                  <div className="flex flex-col gap-2.5 px-4 py-3 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <PlugIcon className="size-3.5 text-quiet" aria-hidden="true" />
                        <strong className="font-mono text-[13px] font-semibold text-foreground">
                          {server.name}
                        </strong>
                        <span className="font-mono text-[11px] text-quiet">
                          {server.transport === "stdio"
                            ? "Stdio"
                            : server.usesSecret
                              ? "HTTP · API key"
                              : "HTTP"}
                        </span>
                        <M.Status tone={pausedOffline ? "needs" : "good"}>
                          {pausedOffline
                            ? "Offline paused"
                            : `${activeTools}/${server.tools.length} tools active`}
                        </M.Status>
                      </div>
                      <div className="mt-1 font-mono text-[11px] break-all text-quiet sm:truncate">
                        {server.endpoint}
                      </div>
                      {testedMcp[server.id] && (
                        <div className="mt-1 font-mono text-[11px] text-good">
                          {testedMcp[server.id]}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                      <P.Button
                        type="button"
                        size="xs"
                        variant={expanded ? "secondary" : "outline"}
                        data-testid={`mcp-tools-toggle-${server.id}`}
                        onClick={() =>
                          setExpandedMcps((prev) => ({ ...prev, [server.id]: !expanded }))
                        }
                      >
                        <WrenchIcon className="size-3" aria-hidden="true" />
                        <span>
                          Tools ({activeTools}/{server.tools.length})
                        </span>
                        <ChevronDownIcon
                          className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
                          aria-hidden="true"
                        />
                      </P.Button>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={pausedOffline}
                        onClick={() =>
                          setTestedMcp((prev) => ({
                            ...prev,
                            [server.id]: `Connected · ${server.tools.length} tools verified`,
                          }))
                        }
                      >
                        <RefreshCwIcon className="size-3" aria-hidden="true" />
                        Test
                      </P.Button>
                      <P.Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Remove ${server.name}`}
                        onClick={() => {
                          updateSkillsMcpStore((prev) => ({
                            ...prev,
                            mcps: prev.mcps.filter((m) => m.id !== server.id),
                          }));
                          setNotice(`Removed MCP server "${server.name}".`);
                        }}
                        className="size-7 text-muted-foreground hover:text-wrong"
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </div>
                  </div>

                  {expanded && (
                    <div
                      data-testid={`mcp-tools-panel-${server.id}`}
                      className="border-t border-border bg-sidebar/40 px-4 py-2.5"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold text-foreground">
                          Active tools on {server.name}
                        </span>
                        <div className="flex items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => setAllMcpTools(server.id, true)}
                            className="text-muted-foreground hover:text-foreground hover:underline"
                          >
                            Enable all
                          </button>
                          <button
                            type="button"
                            onClick={() => setAllMcpTools(server.id, false)}
                            className="text-muted-foreground hover:text-foreground hover:underline"
                          >
                            Disable all
                          </button>
                        </div>
                      </div>

                      <div className="divide-y divide-border/70">
                        {server.tools.map((tool) => (
                          <div
                            key={tool.name}
                            className="flex items-center justify-between gap-3 py-2 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono font-semibold text-foreground">
                                  {tool.name}
                                </span>
                                {tool.writes && (
                                  <span className="font-mono text-[10.5px] text-muted-foreground">
                                    Blocked · read-only tools only
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {tool.description}
                              </div>
                            </div>
                            <P.Switch
                              size="sm"
                              aria-label={`Toggle ${tool.name} on ${server.name}`}
                              data-testid={`mcp-tool-switch-${server.id}-${tool.name}`}
                              checked={tool.enabled}
                              disabled={Boolean(tool.writes)}
                              onCheckedChange={() => toggleMcpTool(server.id, tool.name)}
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 3. Agent × Skill / MCP Access Matrix */}
      <section className="space-y-2.5" data-testid="agent-access-matrix-section">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Agent Access Matrix</h3>
          <p className="text-xs text-muted-foreground">
            Default skills and MCP servers enabled for each agent role. Campaigns inherit these
            unless overridden in <strong className="text-foreground">Campaigns › Advanced</strong>.
          </p>
        </div>

        <div className="overflow-x-auto rounded-md border border-border bg-card">
          <table
            aria-label="Agent role access matrix for skills and MCP servers"
            className="w-full min-w-[640px] border-collapse text-left text-xs"
          >
            <thead>
              <tr className="border-b border-border bg-surface-header text-[11px] text-muted-foreground">
                <th scope="col" className="px-4 py-2 font-semibold">
                  Skill / MCP server
                </th>
                {AGENT_ROLES.map((r) => (
                  <th key={r.id} scope="col" className="w-24 px-2 py-2 text-center font-semibold">
                    {r.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              <tr className="bg-sidebar/50">
                <td
                  colSpan={AGENT_ROLES.length + 1}
                  className="px-4 py-1.5 font-mono text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
                >
                  Skills
                </td>
              </tr>
              {skills.map((skill) => (
                <tr key={skill.id} data-testid={`matrix-row-${skill.id}`}>
                  <td className="px-4 py-2">
                    <span className="font-mono font-medium text-foreground">{skill.name}</span>
                    <span className="ml-2 font-mono text-[10.5px] text-quiet">
                      {skill.files.length} files
                    </span>
                  </td>
                  {AGENT_ROLES.map((role) => (
                    <td key={role.id} className="px-2 py-2 text-center">
                      <div className="inline-flex items-center justify-center">
                        <P.Checkbox
                          aria-label={`Enable ${skill.name} for ${role.label}`}
                          data-testid={`bind-${skill.id}-${role.id}`}
                          checked={Boolean(skill.roles[role.id])}
                          onCheckedChange={() => toggleSkillRole(skill.id, role.id)}
                        />
                      </div>
                    </td>
                  ))}
                </tr>
              ))}

              <tr className="bg-sidebar/50">
                <td
                  colSpan={AGENT_ROLES.length + 1}
                  className="px-4 py-1.5 font-mono text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
                >
                  MCP Servers
                </td>
              </tr>
              {mcps.map((server) => {
                const activeCount = server.tools.filter((t) => t.enabled).length;
                return (
                  <tr key={server.id} data-testid={`matrix-row-${server.id}`}>
                    <td className="px-4 py-2">
                      <span className="font-mono font-medium text-foreground">{server.name}</span>
                      <span className="ml-2 font-mono text-[10.5px] text-quiet">
                        {activeCount}/{server.tools.length} tools
                      </span>
                    </td>
                    {AGENT_ROLES.map((role) => {
                      const blocked = isMcpRoleBlocked(server, role.id);
                      return (
                        <td key={role.id} className="px-2 py-2 text-center">
                          {blocked ? (
                            <span
                              title={mcpBlockReason(server, role.id)}
                              className="inline-flex items-center justify-center text-muted-foreground/60"
                            >
                              <LockIcon className="size-3.5" aria-hidden="true" />
                              <span className="sr-only">Blocked for {role.label}</span>
                            </span>
                          ) : (
                            <div className="inline-flex items-center justify-center">
                              <P.Checkbox
                                aria-label={`Enable ${server.name} for ${role.label}`}
                                data-testid={`bind-${server.id}-${role.id}`}
                                checked={Boolean(server.roles[role.id])}
                                onCheckedChange={() => toggleMcpRole(server.id, role.id)}
                              />
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <AddSkillDialog
        open={addSkillOpen}
        onOpenChange={setAddSkillOpen}
        onAdd={(skill) => {
          updateSkillsMcpStore((prev) => ({ ...prev, skills: [...prev.skills, skill] }));
          setNotice(`Installed skill "${skill.name}" (${skill.files.length} files).`);
        }}
      />

      <AddMcpServerDialog
        open={addMcpOpen}
        onOpenChange={setAddMcpOpen}
        onAdd={(server) => {
          updateSkillsMcpStore((prev) => ({ ...prev, mcps: [...prev.mcps, server] }));
          setExpandedMcps((prev) => ({ ...prev, [server.id]: true }));
          setNotice(`Added MCP server "${server.name}". Toggle active tools below.`);
        }}
      />
    </div>
  );
}

function SkillsMcpCampaignOverrideCard() {
  const { skills, mcps } = useSkillsMcpStore();
  const [overrideMode, setOverrideMode] = useState(false);
  const [customOverrides, setCustomOverrides] = useState<
    Record<string, Partial<Record<AgentRoleId, boolean>>>
  >({});

  const effectiveSkill = (skill: InstalledSkill, role: AgentRoleId) => {
    if (!overrideMode) return skill.roles[role];
    const ov = customOverrides[skill.id]?.[role];
    return ov !== undefined ? ov : skill.roles[role];
  };

  const effectiveMcp = (server: InstalledMcpServer, role: AgentRoleId) => {
    if (isMcpRoleBlocked(server, role)) return false;
    if (!overrideMode) return server.roles[role];
    const ov = customOverrides[server.id]?.[role];
    return ov !== undefined ? ov : server.roles[role];
  };

  const summaryItems = [
    ...skills
      .map((s) => {
        const roles = AGENT_ROLES.filter((r) => effectiveSkill(s, r.id)).map((r) => r.label);
        return roles.length > 0 ? `${s.name} (${roles.join(", ")})` : null;
      })
      .filter(Boolean),
    ...mcps
      .map((m) => {
        const roles = AGENT_ROLES.filter((r) => effectiveMcp(m, r.id)).map((r) => r.label);
        const activeTools = m.tools.filter((t) => t.enabled).length;
        return roles.length > 0
          ? `${m.name} [${activeTools}/${m.tools.length} tools] (${roles.join(", ")})`
          : null;
      })
      .filter(Boolean),
  ];

  return (
    <div
      data-testid="wave-c-campaign-advanced-slot"
      className="space-y-2.5 rounded-md border border-border bg-card p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-foreground">Skills &amp; MCP access</div>
          <div className="mt-0.5 text-muted-foreground">
            {overrideMode
              ? "Overriding workspace defaults for this campaign."
              : "Inheriting workspace defaults from Setup › Skills & MCP."}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <M.Act href="#/setup/skills-mcp" look="plain" className="h-7 px-2 text-xs">
            Edit defaults
          </M.Act>
          <div className="inline-flex items-center gap-1.5">
            <P.Switch
              aria-label="Override workspace Skills and MCP defaults for this campaign"
              checked={overrideMode}
              onCheckedChange={setOverrideMode}
            />
            <span className="text-[11px] font-medium text-foreground">Override</span>
          </div>
        </div>
      </div>

      {!overrideMode ? (
        <div className="font-mono text-[11px] text-muted-foreground">
          {summaryItems.length > 0
            ? summaryItems.join(" · ")
            : "None enabled in Setup › Skills & MCP"}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-sm border border-border">
          <table className="w-full min-w-[540px] border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-border bg-surface-header text-[10.5px] text-muted-foreground">
                <th scope="col" className="px-2.5 py-1.5 font-semibold">
                  Skill / MCP server
                </th>
                {AGENT_ROLES.map((r) => (
                  <th key={r.id} scope="col" className="px-1.5 py-1.5 text-center font-semibold">
                    {r.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {skills.map((skill) => (
                <tr key={skill.id}>
                  <td className="px-2.5 py-1.5 font-mono font-medium text-foreground">
                    {skill.name}
                  </td>
                  {AGENT_ROLES.map((role) => {
                    const checked = effectiveSkill(skill, role.id);
                    return (
                      <td key={role.id} className="px-1.5 py-1.5 text-center">
                        <P.Checkbox
                          aria-label={`Campaign override ${skill.name} for ${role.label}`}
                          checked={checked}
                          onCheckedChange={() =>
                            setCustomOverrides((prev) => ({
                              ...prev,
                              [skill.id]: { ...prev[skill.id], [role.id]: !checked },
                            }))
                          }
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
              {mcps.map((server) => (
                <tr key={server.id}>
                  <td className="px-2.5 py-1.5 font-mono font-medium text-foreground">
                    {server.name}
                  </td>
                  {AGENT_ROLES.map((role) => {
                    const blocked = isMcpRoleBlocked(server, role.id);
                    const checked = effectiveMcp(server, role.id);
                    return (
                      <td key={role.id} className="px-1.5 py-1.5 text-center">
                        {blocked ? (
                          <LockIcon
                            className="mx-auto size-3 text-muted-foreground/60"
                            aria-label={`Blocked for ${role.label}`}
                          />
                        ) : (
                          <P.Checkbox
                            aria-label={`Campaign override ${server.name} for ${role.label}`}
                            checked={checked}
                            onCheckedChange={() =>
                              setCustomOverrides((prev) => ({
                                ...prev,
                                [server.id]: { ...prev[server.id], [role.id]: !checked },
                              }))
                            }
                          />
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Bundled Core Plugin: Dashboards (nav.item · #/plugins/dashboards) ─────────

type DashboardWidgetSpan = 4 | 6 | 12;
type DashboardDataset = "llm_requests" | "attempts" | "logs" | "events" | "machines";
type DashboardChartType = "bar" | "line" | "stat" | "table";
type DashboardAgg = "count" | "sum" | "avg" | "p50" | "p95" | "min" | "max";
type TableSourceMode = "query" | "rollup";
type TableSortOrder = "newest" | "oldest" | "slowest";
type TableColumnId = "time" | "source" | "run" | "metrics" | "content";

const TABLE_COLUMN_OPTIONS: readonly { readonly id: TableColumnId; readonly label: string }[] = [
  { id: "time", label: "Time" },
  { id: "source", label: "Model / Source" },
  { id: "run", label: "Run" },
  { id: "metrics", label: "Tokens / Latency" },
  { id: "content", label: "Content preview" },
];

const DASHBOARD_SAVED_VIEW_PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly query: string;
}[] = [
  { id: "custom", label: "Custom query", query: "" },
  { id: "llm-spend", label: "LLM requests & spend", query: "source:llm_request" },
  { id: "errors-24h", label: "Errors & warnings", query: "level:error,warn" },
  { id: "cuda-builds", label: "CUDA compile failures", query: "warp_tile" },
  { id: "all", label: "All activity", query: "" },
];

interface ExplorerDashboardWidget {
  readonly id: string;
  readonly title: string;
  readonly dataset: DashboardDataset;
  readonly chartType: DashboardChartType;
  readonly agg: DashboardAgg;
  readonly metric: string;
  readonly groupBy: string;
  readonly span: DashboardWidgetSpan;
  readonly tableMode?: TableSourceMode;
  readonly explorerQuery?: string;
  readonly savedViewId?: string;
  readonly rowLimit?: 10 | 20 | 50 | 100;
  readonly rowSort?: TableSortOrder;
  readonly columns?: readonly TableColumnId[];
}

function formatWidgetSubtitle(w: ExplorerDashboardWidget): string {
  if (w.chartType === "table" && (w.tableMode ?? "query") === "query") {
    const q = w.explorerQuery?.trim() || "all activity";
    const limit = w.rowLimit ?? 20;
    const sortLabel =
      w.rowSort === "oldest" ? "oldest" : w.rowSort === "slowest" ? "slowest" : "newest";
    return `Explorer query · ${q} · limit ${limit} (${sortLabel})`;
  }
  return `${w.dataset} · ${w.agg}(${w.metric})${w.groupBy !== "none" ? ` by ${w.groupBy}` : ""}`;
}

interface ExplorerDashboard {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
  readonly updatedAt: string;
  readonly widgets: readonly ExplorerDashboardWidget[];
}

const DATASET_METRICS: Record<DashboardDataset, readonly { value: string; label: string }[]> = {
  llm_requests: [
    { value: "cost_usd", label: "Cost (USD)" },
    { value: "tokens_total", label: "Total tokens" },
    { value: "duration_ms", label: "Latency (ms)" },
    { value: "ttft_ms", label: "TTFT (ms)" },
  ],
  attempts: [
    { value: "count", label: "Attempt count" },
    { value: "metric_delta", label: "Metric delta" },
  ],
  logs: [{ value: "count", label: "Log line count" }],
  events: [{ value: "count", label: "Event count" }],
  machines: [
    { value: "gpu_util_pct", label: "GPU utilization (%)" },
    { value: "gpu_mem_gib", label: "VRAM allocated (GiB)" },
    { value: "gpu_temp_c", label: "GPU temperature (°C)" },
  ],
};

const DATASET_GROUP_BYS: Record<DashboardDataset, readonly { value: string; label: string }[]> = {
  llm_requests: [
    { value: "model", label: "Model" },
    { value: "run_id", label: "Run" },
    { value: "role", label: "Agent role" },
    { value: "none", label: "None (overall)" },
  ],
  attempts: [
    { value: "run_id", label: "Campaign / run" },
    { value: "outcome", label: "Outcome" },
    { value: "none", label: "None (overall)" },
  ],
  logs: [
    { value: "stream", label: "Stream" },
    { value: "level", label: "Level" },
    { value: "run_id", label: "Run" },
    { value: "none", label: "None (overall)" },
  ],
  events: [
    { value: "event_type", label: "Event type" },
    { value: "run_id", label: "Run" },
    { value: "none", label: "None (overall)" },
  ],
  machines: [
    { value: "machine_id", label: "Machine" },
    { value: "device", label: "Device" },
    { value: "none", label: "None (overall)" },
  ],
};

const INITIAL_DASHBOARDS: readonly ExplorerDashboard[] = [
  {
    id: "dash-llm-analytics",
    name: "Token & LLM Request Analytics",
    description: "Token spend, latency percentiles, and heaviest LLM requests across active runs.",
    builtin: true,
    updatedAt: "Built-in starter",
    widgets: [
      {
        id: "w-llm-cost",
        title: "Token Usage & Spend by Model",
        dataset: "llm_requests",
        chartType: "bar",
        agg: "sum",
        metric: "cost_usd",
        groupBy: "model",
        span: 6,
      },
      {
        id: "w-llm-latency",
        title: "p50 / p95 Request Latency",
        dataset: "llm_requests",
        chartType: "line",
        agg: "p95",
        metric: "duration_ms",
        groupBy: "role",
        span: 6,
      },
      {
        id: "w-llm-table",
        title: "Last 20 LLM Requests",
        dataset: "llm_requests",
        chartType: "table",
        agg: "count",
        metric: "duration_ms",
        groupBy: "none",
        span: 12,
        tableMode: "query",
        savedViewId: "llm-spend",
        explorerQuery: "source:llm_request",
        rowLimit: 20,
        rowSort: "newest",
        columns: ["time", "source", "run", "metrics", "content"],
      },
    ],
  },
  {
    id: "dash-reliability",
    name: "Run Reliability & Failure Triage",
    description: "Promotion rate, stderr spikes, and outcome breakdowns across campaigns.",
    builtin: true,
    updatedAt: "Built-in starter",
    widgets: [
      {
        id: "w-rel-promo",
        title: "Promotion Rate",
        dataset: "attempts",
        chartType: "stat",
        agg: "avg",
        metric: "count",
        groupBy: "outcome",
        span: 4,
      },
      {
        id: "w-rel-errors",
        title: "Error & Stderr Lines",
        dataset: "logs",
        chartType: "stat",
        agg: "count",
        metric: "count",
        groupBy: "level",
        span: 4,
      },
      {
        id: "w-rel-events",
        title: "Frontier Promotions",
        dataset: "events",
        chartType: "stat",
        agg: "count",
        metric: "count",
        groupBy: "event_type",
        span: 4,
      },
      {
        id: "w-rel-outcomes",
        title: "Attempt Outcomes by Campaign",
        dataset: "attempts",
        chartType: "bar",
        agg: "count",
        metric: "count",
        groupBy: "run_id",
        span: 6,
      },
      {
        id: "w-rel-streams",
        title: "Log Volume by Stream",
        dataset: "logs",
        chartType: "bar",
        agg: "count",
        metric: "count",
        groupBy: "stream",
        span: 6,
      },
      {
        id: "w-rel-recent-errors",
        title: "Recent Errors & Stderr",
        dataset: "logs",
        chartType: "table",
        agg: "count",
        metric: "count",
        groupBy: "none",
        span: 12,
        tableMode: "query",
        savedViewId: "errors-24h",
        explorerQuery: "level:error,warn",
        rowLimit: 20,
        rowSort: "newest",
        columns: ["time", "source", "run", "content"],
      },
    ],
  },
  {
    id: "dash-compute",
    name: "Compute & GPU Utilization",
    description: "Fleet GPU utilization trends, VRAM allocation, and machine thermal health.",
    builtin: true,
    updatedAt: "Built-in starter",
    widgets: [
      {
        id: "w-gpu-util",
        title: "Fleet GPU Utilization (%)",
        dataset: "machines",
        chartType: "line",
        agg: "avg",
        metric: "gpu_util_pct",
        groupBy: "machine_id",
        span: 6,
      },
      {
        id: "w-gpu-vram",
        title: "VRAM Allocated by Machine",
        dataset: "machines",
        chartType: "bar",
        agg: "max",
        metric: "gpu_mem_gib",
        groupBy: "machine_id",
        span: 6,
      },
      {
        id: "w-gpu-table",
        title: "Machine Telemetry Snapshot",
        dataset: "machines",
        chartType: "table",
        tableMode: "rollup",
        agg: "avg",
        metric: "gpu_util_pct",
        groupBy: "machine_id",
        span: 12,
      },
    ],
  },
  {
    id: "dash-cuda-watchlist",
    name: "CUDA Port — Watchlist",
    description: "Custom dashboard tracking FP8 GEMM kernel latency and agent spend.",
    builtin: false,
    updatedAt: "Updated 12m ago",
    widgets: [
      {
        id: "w-cuda-roles",
        title: "Token Spend by Agent Role",
        dataset: "llm_requests",
        chartType: "bar",
        agg: "sum",
        metric: "cost_usd",
        groupBy: "role",
        span: 6,
      },
      {
        id: "w-cuda-outcomes",
        title: "Attempt Progress by Run",
        dataset: "attempts",
        chartType: "bar",
        agg: "count",
        metric: "count",
        groupBy: "run_id",
        span: 6,
      },
    ],
  },
];

interface ResolvedWidgetData {
  readonly headline: string;
  readonly subtext: string;
  readonly bars?: readonly {
    readonly label: string;
    readonly value: string;
    readonly pct: number;
    readonly drill?: { readonly key: string; readonly value: string };
  }[];
  readonly series?: {
    readonly labels: readonly string[];
    readonly primary: readonly number[];
    readonly secondary?: readonly number[];
    readonly primaryLabel: string;
    readonly secondaryLabel?: string;
    readonly unit: string;
  };
  readonly table?: {
    readonly headers: readonly string[];
    readonly rows: readonly {
      readonly cells: readonly string[];
      readonly drill?: { readonly key: string; readonly value: string };
    }[];
  };
}

function resolveWidgetData(w: ExplorerDashboardWidget): ResolvedWidgetData {
  if (w.chartType === "stat") {
    if (w.dataset === "attempts") {
      return { headline: "68.8%", subtext: "11 promoted · 1 held · 4 discarded" };
    }
    if (w.dataset === "logs") {
      return { headline: "14", subtext: "Error & stderr lines across 3 active runs" };
    }
    if (w.dataset === "events") {
      return { headline: "11", subtext: "Frontier promotions · 0 rollback incidents" };
    }
    if (w.dataset === "machines") {
      return { headline: "74%", subtext: "Mean GPU utilization across 4 active GPUs" };
    }
    return { headline: "$5.57", subtext: "640k tokens · 94% prompt cache hit rate" };
  }

  if (w.chartType === "line") {
    if (w.dataset === "machines") {
      return {
        headline: "74% avg · 92% peak",
        subtext: "1-minute rollups across gpu-node-a and gpu-node-b",
        series: {
          labels: ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"],
          primary: [64, 72, 85, 92, 78, 81],
          secondary: [42, 48, 56, 61, 52, 58],
          primaryLabel: "gpu-node-a",
          secondaryLabel: "gpu-node-b",
          unit: "%",
        },
      };
    }
    return {
      headline: "p50 1.42s · p95 2.41s",
      subtext: "End-to-end model response duration across worker & teacher turns",
      series: {
        labels: ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"],
        primary: [2150, 2380, 2610, 2490, 2240, 2410],
        secondary: [1280, 1390, 1510, 1460, 1340, 1420],
        primaryLabel: "p95",
        secondaryLabel: "p50",
        unit: "ms",
      },
    };
  }

  if (w.chartType === "table") {
    const mode: TableSourceMode = w.tableMode ?? "query";
    if (mode === "query") {
      const q = (w.explorerQuery ?? "").toLowerCase();
      const limit = w.rowLimit ?? 20;
      const cols: readonly TableColumnId[] =
        w.columns && w.columns.length > 0
          ? w.columns
          : ["time", "source", "run", "metrics", "content"];
      const isErrQuery = q.includes("stderr") || q.includes("error") || q.includes("warp_tile");
      const isAllQuery = !q.trim();

      const rawRows: readonly {
        readonly time: string;
        readonly source: string;
        readonly run: string;
        readonly metrics: string;
        readonly content: string;
        readonly durationMs?: number;
        readonly drill: { readonly key: string; readonly value: string };
      }[] = isErrQuery
        ? [
            {
              time: "17:51:00",
              source: "attempt·stderr",
              run: "cuda-kernel-port",
              metrics: "exit 1",
              content: "bench_fp8: measured 404.8 TFLOP/s (target >= 420.0 TFLOP/s)",
              durationMs: 12_900,
              drill: { key: "stream", value: "stderr" },
            },
            {
              time: "17:44:12",
              source: "attempt·stderr",
              run: "cuda-kernel-port",
              metrics: "nvcc error",
              content:
                "kernels/fp8_gemm.cu(184): error: register spill 24 bytes in epilogue warp_tile",
              durationMs: 4_300,
              drill: { key: "run", value: "run_goal_cuda" },
            },
            {
              time: "17:31:05",
              source: "prepare·stderr",
              run: "matmul-cpu",
              metrics: "warn",
              content: "cc: vectorization hint ignored on fallback loop (-O3 -march=native)",
              durationMs: 1_200,
              drill: { key: "run", value: "run_hc_matmul" },
            },
          ]
        : isAllQuery
          ? [
              {
                time: "17:51:00",
                source: "attempt·stderr",
                run: "cuda-kernel-port",
                metrics: "g_throughput",
                content: "bench_fp8: measured 404.8 TFLOP/s (target >= 420.0 TFLOP/s)",
                durationMs: 12_900,
                drill: { key: "run", value: "run_goal_cuda" },
              },
              {
                time: "17:48:00",
                source: "attempt·stdout",
                run: "matmul-cpu",
                metrics: "6.120 ms",
                content: "bench: time_ms=6.120 max_abs_err=2.1e-7 (promoted champion)",
                durationMs: 14_200,
                drill: { key: "run", value: "run_hc_matmul" },
              },
              {
                time: "17:45:00",
                source: "claude-sonnet-4-6",
                run: "cuda-kernel-port",
                metrics: "14.4k tok · 2.41s",
                content:
                  "Inspect epilogue register usage in kernels/fp8_gemm.cu → Spotted 24-byte spill; vectorizing STG.128",
                durationMs: 2_410,
                drill: { key: "request", value: "llm_req_01" },
              },
            ]
          : [
              {
                time: "17:47:00",
                source: "claude-sonnet-4-6",
                run: "cuda-kernel-port",
                metrics: "14.4k tok · 2,410 ms",
                content:
                  "USER: Inspect epilogue register usage in kernels/fp8_gemm.cu → Spotted 24-byte spill; vectorizing STG.128 stores.",
                durationMs: 2_410,
                drill: { key: "request", value: "llm_req_01" },
              },
              {
                time: "17:39:18",
                source: "gpt-5.2",
                run: "kv-cache-quant-survey",
                metrics: "19.1k tok · 3,180 ms",
                content:
                  "TEACHER: Compare 2-bit asymmetric key quantization with FP8 attention sinks across 128k context lengths.",
                durationMs: 3_180,
                drill: { key: "request", value: "llm_req_02" },
              },
              {
                time: "17:34:04",
                source: "claude-sonnet-4-6",
                run: "matmul-cpu",
                metrics: "11.2k tok · 1,420 ms",
                content:
                  "USER: Unroll 8x8 AVX/NEON micro-kernel and add L1 prefetch → Reduced time_ms from 6.80 to 6.12.",
                durationMs: 1_420,
                drill: { key: "request", value: "llm_req_03" },
              },
              {
                time: "17:28:12",
                source: "claude-opus-4-6",
                run: "cuda-kernel-port",
                metrics: "20.2k tok · 2,890 ms",
                content:
                  "REVIEWER: Confirmed 128B swizzle removes bank conflicts and holds max_rel_err <= 4.2e-4.",
                durationMs: 2_890,
                drill: { key: "request", value: "llm_req_04" },
              },
              {
                time: "17:21:51",
                source: "qwen3-coder-32b",
                run: "matmul-cpu",
                metrics: "6.4k tok · 610 ms",
                content:
                  "AUDITOR: Checked diff against editable_paths and benchmark harness integrity — clean.",
                durationMs: 610,
                drill: { key: "request", value: "llm_req_05" },
              },
            ];

      const ordered =
        w.rowSort === "oldest"
          ? [...rawRows].reverse()
          : w.rowSort === "slowest"
            ? [...rawRows].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
            : rawRows;
      const headerMap: Record<TableColumnId, string> = {
        time: "Time",
        source: isErrQuery ? "Source" : "Model / Source",
        run: "Run",
        metrics: isErrQuery ? "Status" : "Tokens / Latency",
        content: "Content preview",
      };
      return {
        headline: `${ordered.length} matching rows (limit ${limit})`,
        subtext: "Live Explorer query — click any row to open its full payload in Explorer",
        table: {
          headers: cols.map((c) => headerMap[c]),
          rows: ordered.map((r) => ({
            cells: cols.map((c) => r[c]),
            drill: r.drill,
          })),
        },
      };
    }

    if (w.dataset === "machines") {
      return {
        headline: "3 online machines",
        subtext: "Aggregated rollup — click any machine row to filter Explorer",
        table: {
          headers: ["Machine", "Devices", "GPU util", "Peak temp", "Active"],
          rows: [
            {
              cells: ["gpu-node-a", "2× H100 80GB", "84%", "67°C", "1 job"],
              drill: { key: "machine", value: "m_gpu_a" },
            },
            {
              cells: ["gpu-node-b", "1× A100 80GB", "58%", "59°C", "Idle"],
              drill: { key: "machine", value: "m_gpu_b" },
            },
            {
              cells: ["mac-studio-01", "M3 Ultra GPU", "41%", "52°C", "Idle"],
              drill: { key: "machine", value: "m_mac_01" },
            },
          ],
        },
      };
    }
    return {
      headline: "3 grouped buckets",
      subtext: "Aggregated rollup — click any row to filter Explorer",
      table: {
        headers: ["Group", "Requests", "Total tokens", "Est. cost", "p95 latency"],
        rows: [
          {
            cells: ["claude-sonnet-4-6", "184", "390k", "$3.26", "2,410 ms"],
            drill: { key: "model", value: "claude-sonnet-4-6" },
          },
          {
            cells: ["gpt-5.2", "89", "195k", "$2.31", "3,180 ms"],
            drill: { key: "model", value: "gpt-5.2" },
          },
          {
            cells: ["qwen3-coder-32b", "39", "55k", "$0.00", "610 ms"],
            drill: { key: "model", value: "qwen3-coder-32b" },
          },
        ],
      },
    };
  }

  // Bar charts
  if (w.dataset === "machines") {
    return {
      headline: "194 / 336 GiB",
      subtext: "Click a bar to filter Logs & Events by machine",
      bars: [
        {
          label: "gpu-node-a (2× H100)",
          value: "112 / 160 GiB",
          pct: 70,
          drill: { key: "machine", value: "m_gpu_a" },
        },
        {
          label: "gpu-node-b (1× A100)",
          value: "48 / 80 GiB",
          pct: 60,
          drill: { key: "machine", value: "m_gpu_b" },
        },
        {
          label: "mac-studio-01 (M3 Ultra)",
          value: "34 / 96 GiB",
          pct: 35,
          drill: { key: "machine", value: "m_mac_01" },
        },
      ],
    };
  }
  if (w.dataset === "attempts") {
    return {
      headline: "11 promoted · 1 held",
      subtext: "Click a campaign bar to inspect its logs",
      bars: [
        {
          label: "matmul-cpu (Hill-Climb)",
          value: "8 / 16 promoted",
          pct: 84,
          drill: { key: "run", value: "run_hc_matmul" },
        },
        {
          label: "cuda-kernel-port (Goal)",
          value: "3 / 4 goals met",
          pct: 75,
          drill: { key: "run", value: "run_goal_cuda" },
        },
        {
          label: "kv-cache-quant-survey",
          value: "2 questions active",
          pct: 48,
          drill: { key: "run", value: "run_res_attention" },
        },
      ],
    };
  }
  if (w.dataset === "logs") {
    return {
      headline: "1,482 lines",
      subtext: "Click a stream bar to filter Logs & Events",
      bars: [
        { label: "stdout", value: "914 lines", pct: 86, drill: { key: "stream", value: "stdout" } },
        { label: "llm", value: "312 requests", pct: 52, drill: { key: "stream", value: "llm" } },
        { label: "event", value: "242 events", pct: 40, drill: { key: "stream", value: "event" } },
        { label: "stderr", value: "14 errors", pct: 12, drill: { key: "stream", value: "stderr" } },
      ],
    };
  }
  if (w.dataset === "events") {
    return {
      headline: "242 domain events",
      subtext: "Click a row to filter Logs & Events",
      bars: [
        {
          label: "attempt.completed",
          value: "118",
          pct: 82,
          drill: { key: "source", value: "domain_event" },
        },
        {
          label: "run.frontier_updated",
          value: "11",
          pct: 38,
          drill: { key: "source", value: "domain_event" },
        },
        {
          label: "teacher.triggered",
          value: "6",
          pct: 20,
          drill: { key: "source", value: "domain_event" },
        },
      ],
    };
  }
  if (w.groupBy === "role") {
    return {
      headline: "$5.57 total",
      subtext: "Click a role bar to filter LLM requests",
      bars: [
        {
          label: "worker",
          value: "$3.82 (69%)",
          pct: 80,
          drill: { key: "source", value: "llm_request" },
        },
        {
          label: "teacher",
          value: "$1.41 (25%)",
          pct: 42,
          drill: { key: "source", value: "llm_request" },
        },
        {
          label: "auditor",
          value: "$0.34 (6%)",
          pct: 14,
          drill: { key: "source", value: "llm_request" },
        },
      ],
    };
  }
  return {
    headline: "640k tok · $5.57",
    subtext: "Click a model bar to drill into Logs & Events",
    bars: [
      {
        label: "claude-sonnet-4-6",
        value: "$3.26 · 390k tok",
        pct: 78,
        drill: { key: "model", value: "claude-sonnet-4-6" },
      },
      {
        label: "gpt-5.2",
        value: "$2.31 · 195k tok",
        pct: 54,
        drill: { key: "model", value: "gpt-5.2" },
      },
      {
        label: "qwen3-coder-32b (local)",
        value: "$0.00 · 55k tok",
        pct: 16,
        drill: { key: "model", value: "qwen3-coder-32b" },
      },
    ],
  };
}

function DashboardLineChart({ series }: { series: NonNullable<ResolvedWidgetData["series"]> }) {
  const allVals = [...series.primary, ...(series.secondary ?? [])];
  const maxVal = Math.max(1, ...allVals);
  const minVal = Math.min(0, ...allVals);
  const span = Math.max(1, maxVal - minVal);
  const w = 420;
  const h = 116;
  const padX = 14;
  const padY = 12;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;

  const toPoints = (vals: readonly number[]) =>
    vals
      .map((v, i) => {
        const x = padX + (vals.length <= 1 ? plotW / 2 : (i / (vals.length - 1)) * plotW);
        const y = padY + plotH - ((v - minVal) / span) * plotH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div className="flex flex-col gap-1.5">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="h-28 w-full overflow-visible"
        role="img"
        aria-label={`${series.primaryLabel} trend chart`}
      >
        {[0, 0.5, 1].map((frac) => {
          const y = padY + frac * plotH;
          return (
            <line
              key={frac}
              x1={padX}
              x2={w - padX}
              y1={y}
              y2={y}
              stroke="var(--border)"
              strokeDasharray="2 3"
              strokeWidth="1"
            />
          );
        })}
        {series.secondary && (
          <polyline
            fill="none"
            stroke="var(--muted-foreground)"
            strokeWidth="1.75"
            strokeLinejoin="round"
            strokeLinecap="round"
            points={toPoints(series.secondary)}
          />
        )}
        <polyline
          fill="none"
          stroke="var(--brand-accent)"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={toPoints(series.primary)}
        />
      </svg>
      <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-quiet">
        <span>{series.labels[0]}</span>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span className="h-0.5 w-3 bg-brand-accent" aria-hidden="true" />
            {series.primaryLabel} ({series.primary[series.primary.length - 1]}
            {series.unit})
          </span>
          {series.secondary && series.secondaryLabel && (
            <span className="inline-flex items-center gap-1.5 text-quiet">
              <span className="h-0.5 w-3 bg-muted-foreground" aria-hidden="true" />
              {series.secondaryLabel} ({series.secondary[series.secondary.length - 1]}
              {series.unit})
            </span>
          )}
        </div>
        <span>{series.labels[series.labels.length - 1]}</span>
      </div>
    </div>
  );
}

function DashboardWidgetBody({
  widget,
  interactive,
  onDrillDown,
}: {
  widget: ExplorerDashboardWidget;
  interactive: boolean;
  onDrillDown?: (key: string, value: string) => void;
}) {
  const data = resolveWidgetData(widget);
  return (
    <div className="flex flex-1 flex-col gap-3">
      <div className="font-mono text-lg font-semibold text-foreground tabular-nums">
        {data.headline}
      </div>

      {data.bars && (
        <div className="space-y-2">
          {data.bars.map((b) => {
            const clickable = Boolean(interactive && b.drill && onDrillDown);
            const inner = (
              <>
                <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span className="truncate text-foreground">{b.label}</span>
                  <span className="shrink-0 text-quiet tabular-nums">{b.value}</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-xs bg-muted">
                  <div className="h-full bg-brand-accent" style={{ width: `${b.pct}%` }} />
                </div>
              </>
            );
            const drill = b.drill;
            return clickable && drill ? (
              <button
                key={b.label}
                type="button"
                onClick={() => onDrillDown?.(drill.key, drill.value)}
                title={`Filter Logs & Events by ${drill.key}:${drill.value}`}
                className="block w-full space-y-1 rounded-xs p-0.5 text-left transition-colors hover:bg-muted/60"
              >
                {inner}
              </button>
            ) : (
              <div key={b.label} className="space-y-1">
                {inner}
              </div>
            );
          })}
        </div>
      )}

      {data.series && <DashboardLineChart series={data.series} />}

      {data.table && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b text-[10.5px] font-semibold text-quiet">
                {data.table.headers.map((h) => (
                  <th key={h} scope="col" className="py-1.5 pr-3 first:pl-0 last:pr-0">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y font-mono text-[11px]">
              {data.table.rows.map((row, idx) => {
                const drill = row.drill;
                return (
                  <tr
                    // biome-ignore lint/suspicious/noArrayIndexKey: static telemetry rows
                    key={idx}
                    onClick={
                      interactive && drill && onDrillDown
                        ? () => onDrillDown(drill.key, drill.value)
                        : undefined
                    }
                    className={
                      interactive && drill
                        ? "cursor-pointer transition-colors hover:bg-muted/50"
                        : undefined
                    }
                  >
                    {row.cells.map((cell, ci) => {
                      const isContentCol = data.table?.headers[ci] === "Content preview";
                      return (
                        <td
                          // biome-ignore lint/suspicious/noArrayIndexKey: table columns
                          key={ci}
                          title={isContentCol ? cell : undefined}
                          className={`py-1.5 pr-3 first:pl-0 last:pr-0 ${
                            isContentCol
                              ? "max-w-[380px] truncate font-sans text-foreground"
                              : ci === 0
                                ? "font-semibold whitespace-nowrap text-foreground"
                                : "whitespace-nowrap text-soft tabular-nums"
                          }`}
                        >
                          {cell}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-auto pt-1 text-[11px] text-quiet">{data.subtext}</div>
    </div>
  );
}

function WidgetBuilderDialog({
  open,
  onOpenChange,
  initialWidget,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialWidget: ExplorerDashboardWidget | null;
  onSave: (widget: ExplorerDashboardWidget) => void;
}) {
  const [title, setTitle] = useState(initialWidget?.title ?? "");
  const [dataset, setDataset] = useState<DashboardDataset>(
    initialWidget?.dataset ?? "llm_requests",
  );
  const [chartType, setChartType] = useState<DashboardChartType>(initialWidget?.chartType ?? "bar");
  const [tableMode, setTableMode] = useState<TableSourceMode>(initialWidget?.tableMode ?? "query");
  const [savedViewId, setSavedViewId] = useState(initialWidget?.savedViewId ?? "llm-spend");
  const [explorerQuery, setExplorerQuery] = useState(
    initialWidget?.explorerQuery ?? "source:llm_request",
  );
  const [rowLimit, setRowLimit] = useState<10 | 20 | 50 | 100>(initialWidget?.rowLimit ?? 20);
  const [rowSort, setRowSort] = useState<TableSortOrder>(initialWidget?.rowSort ?? "newest");
  const [columns, setColumns] = useState<readonly TableColumnId[]>(
    initialWidget?.columns ?? ["time", "source", "run", "metrics", "content"],
  );
  const [agg, setAgg] = useState<DashboardAgg>(initialWidget?.agg ?? "sum");
  const [metric, setMetric] = useState(initialWidget?.metric ?? "cost_usd");
  const [groupBy, setGroupBy] = useState(initialWidget?.groupBy ?? "model");
  const [span, setSpan] = useState<DashboardWidgetSpan>(initialWidget?.span ?? 6);

  useEffect(() => {
    if (!open) return;
    setTitle(initialWidget?.title ?? "");
    const ds = initialWidget?.dataset ?? "llm_requests";
    setDataset(ds);
    setChartType(initialWidget?.chartType ?? "bar");
    setTableMode(initialWidget?.tableMode ?? "query");
    setSavedViewId(initialWidget?.savedViewId ?? "llm-spend");
    setExplorerQuery(initialWidget?.explorerQuery ?? "source:llm_request");
    setRowLimit(initialWidget?.rowLimit ?? 20);
    setRowSort(initialWidget?.rowSort ?? "newest");
    setColumns(initialWidget?.columns ?? ["time", "source", "run", "metrics", "content"]);
    setAgg(initialWidget?.agg ?? "sum");
    setMetric(initialWidget?.metric ?? DATASET_METRICS[ds][0]?.value ?? "count");
    setGroupBy(initialWidget?.groupBy ?? DATASET_GROUP_BYS[ds][0]?.value ?? "none");
    setSpan(initialWidget?.span ?? 6);
  }, [open, initialWidget]);

  const metricOptions = DATASET_METRICS[dataset];
  const groupOptions = DATASET_GROUP_BYS[dataset];
  const isExplorerQueryTable = chartType === "table" && tableMode === "query";

  const handleDatasetChange = (nextDs: DashboardDataset) => {
    setDataset(nextDs);
    setMetric(DATASET_METRICS[nextDs][0]?.value ?? "count");
    setGroupBy(DATASET_GROUP_BYS[nextDs][0]?.value ?? "none");
  };

  const toggleColumn = (col: TableColumnId) => {
    setColumns((prev) => {
      if (prev.includes(col)) {
        return prev.length > 1 ? prev.filter((c) => c !== col) : prev;
      }
      return TABLE_COLUMN_OPTIONS.map((o) => o.id).filter((id) => id === col || prev.includes(id));
    });
  };

  const previewWidget: ExplorerDashboardWidget = {
    id: initialWidget?.id ?? "preview",
    title:
      title.trim() ||
      (isExplorerQueryTable ? `Last ${rowLimit} matching rows` : `${dataset} (${agg})`),
    dataset,
    chartType,
    agg,
    metric,
    groupBy,
    span,
    ...(chartType === "table"
      ? {
          tableMode,
          ...(tableMode === "query"
            ? { savedViewId, explorerQuery, rowLimit, rowSort, columns }
            : {}),
        }
      : {}),
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSave({
      ...previewWidget,
      id: initialWidget?.id ?? `w-${Date.now()}`,
      title:
        title.trim() ||
        (isExplorerQueryTable
          ? `Last ${rowLimit} ${explorerQuery.trim() || "logs"}`
          : `${dataset} · ${agg}(${metric})`),
    });
    onOpenChange(false);
  };

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={initialWidget ? "Edit widget" : "Add widget"}
      description="Plot aggregated metrics or embed a live Explorer query table (e.g. last 20 LLM requests with prompt/response content)."
      className="sm:max-w-[680px]"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 sm:col-span-2">
            <label htmlFor="wb-title" className="text-xs font-medium text-foreground">
              Widget title
            </label>
            <P.Input
              id="wb-title"
              data-testid="widget-builder-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                isExplorerQueryTable ? "e.g. Last 20 LLM Requests" : "e.g. Token Spend by Model"
              }
              className="h-8 text-base sm:text-xs"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-foreground">Visualization</span>
            <M.Segmented
              small
              label="Widget visualization type"
              chosen={chartType}
              onChoose={(v) => {
                const next = v as DashboardChartType;
                setChartType(next);
                if (next === "table" && !initialWidget) {
                  setSpan(12);
                }
              }}
              options={[
                { value: "bar", label: "Bar" },
                { value: "line", label: "Line" },
                { value: "stat", label: "Stat" },
                { value: "table", label: "Table" },
              ]}
            />
          </div>

          {chartType === "table" ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">Table source</span>
              <M.Segmented
                small
                label="Table data source"
                chosen={tableMode}
                onChoose={(v) => setTableMode(v as TableSourceMode)}
                options={[
                  { value: "query", label: "Explorer query (rows)" },
                  { value: "rollup", label: "Aggregated rollup" },
                ]}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <label htmlFor="wb-dataset" className="text-xs font-medium text-foreground">
                Dataset
              </label>
              <P.NativeSelect
                id="wb-dataset"
                data-testid="widget-builder-dataset"
                size="sm"
                value={dataset}
                onChange={(e) => handleDatasetChange(e.target.value as DashboardDataset)}
                className="w-full [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="llm_requests">LLM requests</P.NativeSelectOption>
                <P.NativeSelectOption value="attempts">Attempts</P.NativeSelectOption>
                <P.NativeSelectOption value="logs">Logs</P.NativeSelectOption>
                <P.NativeSelectOption value="events">Domain events</P.NativeSelectOption>
                <P.NativeSelectOption value="machines">Machines &amp; GPUs</P.NativeSelectOption>
              </P.NativeSelect>
            </div>
          )}

          {isExplorerQueryTable ? (
            <>
              <div className="flex flex-col gap-1">
                <label htmlFor="wb-saved-view" className="text-xs font-medium text-foreground">
                  Saved view preset
                </label>
                <P.NativeSelect
                  id="wb-saved-view"
                  data-testid="widget-builder-saved-view"
                  size="sm"
                  value={savedViewId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSavedViewId(nextId);
                    const found = DASHBOARD_SAVED_VIEW_PRESETS.find((p) => p.id === nextId);
                    if (found && nextId !== "custom") {
                      setExplorerQuery(found.query);
                    }
                  }}
                  className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                >
                  {DASHBOARD_SAVED_VIEW_PRESETS.map((preset) => (
                    <P.NativeSelectOption key={preset.id} value={preset.id}>
                      {preset.label}
                    </P.NativeSelectOption>
                  ))}
                </P.NativeSelect>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="wb-limit" className="text-xs font-medium text-foreground">
                  Row limit &amp; sort
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <P.NativeSelect
                    id="wb-limit"
                    data-testid="widget-builder-row-limit"
                    size="sm"
                    value={String(rowLimit)}
                    onChange={(e) => setRowLimit(Number(e.target.value) as 10 | 20 | 50 | 100)}
                    className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    <P.NativeSelectOption value="10">Last 10 rows</P.NativeSelectOption>
                    <P.NativeSelectOption value="20">Last 20 rows</P.NativeSelectOption>
                    <P.NativeSelectOption value="50">Last 50 rows</P.NativeSelectOption>
                    <P.NativeSelectOption value="100">Last 100 rows</P.NativeSelectOption>
                  </P.NativeSelect>
                  <P.NativeSelect
                    aria-label="Row sort order"
                    size="sm"
                    value={rowSort}
                    onChange={(e) => setRowSort(e.target.value as TableSortOrder)}
                    className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    <P.NativeSelectOption value="newest">Newest first</P.NativeSelectOption>
                    <P.NativeSelectOption value="oldest">Oldest first</P.NativeSelectOption>
                    <P.NativeSelectOption value="slowest">Slowest first</P.NativeSelectOption>
                  </P.NativeSelect>
                </div>
              </div>

              <div className="flex flex-col gap-1 sm:col-span-2">
                <label htmlFor="wb-explorer-query" className="text-xs font-medium text-foreground">
                  Explorer query
                </label>
                <P.Input
                  id="wb-explorer-query"
                  data-testid="widget-builder-explorer-query"
                  value={explorerQuery}
                  onChange={(e) => {
                    setExplorerQuery(e.target.value);
                    setSavedViewId("custom");
                  }}
                  placeholder="source:llm_request, stream:stderr, run:cuda-kernel-port, model:claude-sonnet-4-6…"
                  className="h-8 font-mono text-base sm:text-xs"
                />
              </div>

              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <span className="text-xs font-medium text-foreground">Columns</span>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  {TABLE_COLUMN_OPTIONS.map((col) => {
                    const colInputId = `wb-col-${col.id}`;
                    return (
                      <div key={col.id} className="inline-flex items-center gap-1.5 text-xs">
                        <P.Checkbox
                          id={colInputId}
                          data-testid={`widget-col-${col.id}`}
                          checked={columns.includes(col.id)}
                          onCheckedChange={() => toggleColumn(col.id)}
                        />
                        <label
                          htmlFor={colInputId}
                          className="cursor-pointer text-foreground select-none"
                        >
                          {col.label}
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            <>
              {chartType === "table" && (
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <label
                    htmlFor="wb-dataset-rollup"
                    className="text-xs font-medium text-foreground"
                  >
                    Dataset
                  </label>
                  <P.NativeSelect
                    id="wb-dataset-rollup"
                    data-testid="widget-builder-dataset"
                    size="sm"
                    value={dataset}
                    onChange={(e) => handleDatasetChange(e.target.value as DashboardDataset)}
                    className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    <P.NativeSelectOption value="llm_requests">LLM requests</P.NativeSelectOption>
                    <P.NativeSelectOption value="attempts">Attempts</P.NativeSelectOption>
                    <P.NativeSelectOption value="logs">Logs</P.NativeSelectOption>
                    <P.NativeSelectOption value="events">Domain events</P.NativeSelectOption>
                    <P.NativeSelectOption value="machines">
                      Machines &amp; GPUs
                    </P.NativeSelectOption>
                  </P.NativeSelect>
                </div>
              )}

              <div className="flex flex-col gap-1">
                <label htmlFor="wb-agg" className="text-xs font-medium text-foreground">
                  Aggregation &amp; metric
                </label>
                <div className="grid grid-cols-[90px_1fr] gap-2">
                  <P.NativeSelect
                    id="wb-agg"
                    size="sm"
                    value={agg}
                    onChange={(e) => setAgg(e.target.value as DashboardAgg)}
                    className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    <P.NativeSelectOption value="sum">sum</P.NativeSelectOption>
                    <P.NativeSelectOption value="count">count</P.NativeSelectOption>
                    <P.NativeSelectOption value="avg">avg</P.NativeSelectOption>
                    <P.NativeSelectOption value="p50">p50</P.NativeSelectOption>
                    <P.NativeSelectOption value="p95">p95</P.NativeSelectOption>
                    <P.NativeSelectOption value="min">min</P.NativeSelectOption>
                    <P.NativeSelectOption value="max">max</P.NativeSelectOption>
                  </P.NativeSelect>
                  <P.NativeSelect
                    aria-label="Metric field"
                    size="sm"
                    value={metric}
                    onChange={(e) => setMetric(e.target.value)}
                    className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    {metricOptions.map((opt) => (
                      <P.NativeSelectOption key={opt.value} value={opt.value}>
                        {opt.label}
                      </P.NativeSelectOption>
                    ))}
                  </P.NativeSelect>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="wb-groupby" className="text-xs font-medium text-foreground">
                  Group by
                </label>
                <P.NativeSelect
                  id="wb-groupby"
                  size="sm"
                  value={groupBy}
                  onChange={(e) => setGroupBy(e.target.value)}
                  className="w-full [&_select]:text-base sm:[&_select]:text-xs"
                >
                  {groupOptions.map((opt) => (
                    <P.NativeSelectOption key={opt.value} value={opt.value}>
                      {opt.label}
                    </P.NativeSelectOption>
                  ))}
                </P.NativeSelect>
              </div>
            </>
          )}

          <div className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-xs font-medium text-foreground">Column width</span>
            <M.Segmented
              small
              label="Widget width"
              chosen={String(span)}
              onChoose={(v) => setSpan(Number(v) as DashboardWidgetSpan)}
              options={[
                { value: "4", label: "⅓ (4 cols)" },
                { value: "6", label: "½ (6 cols)" },
                { value: "12", label: "Full (12 cols)" },
              ]}
            />
          </div>
        </div>

        <div className="border-t pt-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-quiet">
            <span className="font-semibold text-foreground">Live preview</span>
            <span className="truncate font-mono">{formatWidgetSubtitle(previewWidget)}</span>
          </div>
          <div className="rounded-md border bg-background p-3">
            <DashboardWidgetBody widget={previewWidget} interactive={false} />
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <P.Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </P.Button>
          <P.Button type="submit" size="sm" data-testid="widget-builder-submit">
            {initialWidget ? "Save widget" : "Add widget"}
          </P.Button>
        </div>
      </form>
    </M.ResponsiveDialog>
  );
}

function SaveDashboardDialog({
  open,
  mode,
  initialName,
  initialDescription,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  mode: "new" | "save_as";
  initialName: string;
  initialDescription: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: (payload: { name: string; description: string; blank: boolean }) => void;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [startBlank, setStartBlank] = useState(mode === "new");

  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setDescription(initialDescription);
    setStartBlank(mode === "new");
  }, [open, initialName, initialDescription, mode]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) return;
    onConfirm({
      name: clean,
      description: description.trim(),
      blank: mode === "new" && startBlank,
    });
    onOpenChange(false);
  };

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={mode === "new" ? "New dashboard" : "Save as new dashboard"}
      description={
        mode === "new"
          ? "Create a custom dashboard scoped to your workspace."
          : "Save a copy of the current layout under a new name."
      }
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="dash-name" className="text-xs font-medium text-foreground">
            Name
          </label>
          <P.Input
            id="dash-name"
            data-testid="save-dashboard-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. FP8 Kernel Throughput"
            className="h-8 text-base sm:text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="dash-desc" className="text-xs font-medium text-foreground">
            Description
          </label>
          <P.Input
            id="dash-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Optional summary shown under the title"
            className="h-8 text-base sm:text-xs"
          />
        </div>
        {mode === "new" && (
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-foreground">Starting layout</span>
            <M.Segmented
              small
              label="Starting layout"
              chosen={startBlank ? "blank" : "copy"}
              onChoose={(v) => setStartBlank(v === "blank")}
              options={[
                { value: "blank", label: "Blank canvas" },
                { value: "copy", label: "Copy current widgets" },
              ]}
            />
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <P.Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </P.Button>
          <P.Button
            type="submit"
            size="sm"
            data-testid="save-dashboard-submit"
            disabled={!name.trim()}
          >
            {mode === "new" ? "Create dashboard" : "Save copy"}
          </P.Button>
        </div>
      </form>
    </M.ResponsiveDialog>
  );
}

function DashboardsDirectoryDialog({
  open,
  onOpenChange,
  dashboards,
  activeId,
  onSelect,
  onDuplicate,
  onEdit,
  onDelete,
  onNew,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dashboards: readonly ExplorerDashboard[];
  activeId: string;
  onSelect: (id: string) => void;
  onDuplicate: (dash: ExplorerDashboard) => void;
  onEdit: (id: string) => void;
  onDelete: (dash: ExplorerDashboard) => void;
  onNew: () => void;
}) {
  const builtins = dashboards.filter((d) => d.builtin);
  const customs = dashboards.filter((d) => !d.builtin);

  const renderGroup = (title: string, items: readonly ExplorerDashboard[]) => (
    <div className="flex flex-col gap-2">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-quiet">{title}</div>
      {items.length === 0 ? (
        <p className="text-xs text-quiet">No custom dashboards yet.</p>
      ) : (
        <div className="divide-y overflow-hidden rounded-md border bg-background">
          {items.map((d) => {
            const isCurrent = d.id === activeId;
            return (
              <div
                key={d.id}
                data-testid={`dashboard-dir-row-${d.id}`}
                className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs ${
                  isCurrent ? "bg-muted/40 shadow-[inset_2px_0_0_var(--brand-accent)]" : ""
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onSelect(d.id);
                        onOpenChange(false);
                      }}
                      className="truncate font-semibold text-foreground hover:text-brand-accent"
                    >
                      {d.name}
                    </button>
                    <span className="font-mono text-[10.5px] text-quiet">
                      {d.widgets.length} {d.widgets.length === 1 ? "widget" : "widgets"}
                    </span>
                    {d.builtin && (
                      <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-quiet">
                        <LockIcon className="size-2.5" aria-hidden="true" />
                        Built-in
                      </span>
                    )}
                  </div>
                  {d.description && (
                    <div className="mt-0.5 truncate text-[11px] text-quiet">{d.description}</div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <P.Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      onSelect(d.id);
                      onOpenChange(false);
                    }}
                  >
                    Open
                  </P.Button>
                  {d.builtin ? (
                    <P.Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        onDuplicate(d);
                        onOpenChange(false);
                      }}
                    >
                      Duplicate
                    </P.Button>
                  ) : (
                    <>
                      <P.Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          onEdit(d.id);
                          onOpenChange(false);
                        }}
                      >
                        Edit
                      </P.Button>
                      <P.Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onDelete(d)}
                        className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                      >
                        Delete
                      </P.Button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <M.ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Dashboards (${dashboards.length})`}
      description="Built-in starters are read-only; duplicate any starter or create a custom dashboard."
      className="sm:max-w-[660px]"
    >
      <div className="flex flex-col gap-4" data-testid="dashboards-directory">
        {renderGroup("Built-in starters", builtins)}
        {renderGroup("Custom dashboards", customs)}
        <div className="flex justify-end gap-2 pt-1">
          <P.Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Close
          </P.Button>
          <P.Button
            type="button"
            size="sm"
            onClick={() => {
              onOpenChange(false);
              onNew();
            }}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            New dashboard
          </P.Button>
        </div>
      </div>
    </M.ResponsiveDialog>
  );
}

function ExplorerDashboardsInline({
  dashboards,
  activeDashboardId,
  onSelectDashboard,
  onUpdateDashboard,
  onCreateDashboard,
  onDeleteDashboard,
  onDrillDown,
}: {
  dashboards: readonly ExplorerDashboard[];
  activeDashboardId: string;
  onSelectDashboard: (id: string) => void;
  onUpdateDashboard: (next: ExplorerDashboard) => void;
  onCreateDashboard: (created: ExplorerDashboard, enterEdit: boolean) => void;
  onDeleteDashboard: (id: string) => void;
  onDrillDown: (key: string, value: string) => void;
}) {
  const active = dashboards.find((d) => d.id === activeDashboardId) ?? dashboards[0];
  const [isEditing, setIsEditing] = useState(false);
  const [draftName, setDraftName] = useState(active?.name ?? "");
  const [draftDesc, setDraftDesc] = useState(active?.description ?? "");
  const [draftWidgets, setDraftWidgets] = useState<readonly ExplorerDashboardWidget[]>(
    active?.widgets ?? [],
  );
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [widgetModal, setWidgetModal] = useState<{
    open: boolean;
    editing: ExplorerDashboardWidget | null;
  }>({ open: false, editing: null });
  const [saveDialog, setSaveDialog] = useState<{ open: boolean; mode: "new" | "save_as" }>({
    open: false,
    mode: "new",
  });
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ExplorerDashboard | null>(null);
  const [statusNotice, setStatusNotice] = useState("");

  useEffect(() => {
    if (!active) return;
    setDraftName(active.name);
    setDraftDesc(active.description);
    setDraftWidgets(active.widgets);
    if (active.builtin) setIsEditing(false);
  }, [active]);

  if (!active) return null;

  const widgets = isEditing ? draftWidgets : active.widgets;

  const enterEdit = (target?: ExplorerDashboard) => {
    const d = target ?? active;
    if (d.builtin) return;
    setDraftName(d.name);
    setDraftDesc(d.description);
    setDraftWidgets(d.widgets);
    setIsEditing(true);
    setStatusNotice("");
  };

  const handleDuplicateAndEdit = (source: ExplorerDashboard) => {
    const copy: ExplorerDashboard = {
      id: `dash-custom-${Date.now()}`,
      name: `${source.name} (Copy)`,
      description: source.description,
      builtin: false,
      updatedAt: "Just now",
      widgets: source.widgets.map((w, i) => ({ ...w, id: `${w.id}-c${i}-${Date.now()}` })),
    };
    onCreateDashboard(copy, true);
    setDraftName(copy.name);
    setDraftDesc(copy.description);
    setDraftWidgets(copy.widgets);
    setIsEditing(true);
    setStatusNotice(`Created editable copy "${copy.name}".`);
  };

  const handleMoveWidget = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= draftWidgets.length) return;
    setDraftWidgets((prev) => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      if (moved) next.splice(nextIdx, 0, moved);
      return next;
    });
  };

  const handleDropWidget = (targetId: string) => {
    if (!draggedId || draggedId === targetId) {
      setDraggedId(null);
      setDragOverId(null);
      return;
    }
    setDraftWidgets((prev) => {
      const fromIdx = prev.findIndex((w) => w.id === draggedId);
      const toIdx = prev.findIndex((w) => w.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) next.splice(toIdx, 0, moved);
      return next;
    });
    setDraggedId(null);
    setDragOverId(null);
  };

  const handleSaveWidget = (nextWidget: ExplorerDashboardWidget) => {
    setDraftWidgets((prev) => {
      const exists = prev.some((w) => w.id === nextWidget.id);
      return exists
        ? prev.map((w) => (w.id === nextWidget.id ? nextWidget : w))
        : [...prev, nextWidget];
    });
  };

  const handleSaveChanges = () => {
    const updated: ExplorerDashboard = {
      ...active,
      name: draftName.trim() || active.name,
      description: draftDesc.trim(),
      updatedAt: "Saved just now",
      widgets: draftWidgets,
    };
    onUpdateDashboard(updated);
    setIsEditing(false);
    setStatusNotice(`Saved "${updated.name}".`);
  };

  const handleCancelEdit = () => {
    setDraftName(active.name);
    setDraftDesc(active.description);
    setDraftWidgets(active.widgets);
    setIsEditing(false);
  };

  const handleSaveNewOrCopy = ({
    name,
    description,
    blank,
  }: {
    name: string;
    description: string;
    blank: boolean;
  }) => {
    const sourceWidgets = blank ? [] : isEditing ? draftWidgets : active.widgets;
    const created: ExplorerDashboard = {
      id: `dash-custom-${Date.now()}`,
      name,
      description,
      builtin: false,
      updatedAt: "Just now",
      widgets: sourceWidgets.map((w, i) => ({ ...w, id: `${w.id}-n${i}-${Date.now()}` })),
    };
    onCreateDashboard(created, blank);
    setDraftName(created.name);
    setDraftDesc(created.description);
    setDraftWidgets(created.widgets);
    setIsEditing(blank);
    setStatusNotice(
      blank ? `Created "${created.name}". Add widgets below.` : `Saved copy "${created.name}".`,
    );
  };

  const builtins = dashboards.filter((d) => d.builtin);
  const customs = dashboards.filter((d) => !d.builtin);

  return (
    <div
      data-testid="explorer-inline-dashboards"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* Dedicated Dashboards Control Bar */}
      <div
        data-testid="dashboards-toolbar"
        className="flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2 md:px-5"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <P.NativeSelect
            aria-label="Select dashboard"
            data-testid="dashboard-picker"
            size="sm"
            value={active.id}
            disabled={isEditing}
            onChange={(e) => {
              onSelectDashboard(e.target.value);
              setStatusNotice("");
            }}
            className="w-72 max-w-full [&_select]:pr-8 [&_select]:text-base md:[&_select]:text-xs"
          >
            <P.NativeSelectOptGroup label="Built-in starters">
              {builtins.map((d) => (
                <P.NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </P.NativeSelectOption>
              ))}
            </P.NativeSelectOptGroup>
            {customs.length > 0 && (
              <P.NativeSelectOptGroup label="Custom dashboards">
                {customs.map((d) => (
                  <P.NativeSelectOption key={d.id} value={d.id}>
                    {d.name}
                  </P.NativeSelectOption>
                ))}
              </P.NativeSelectOptGroup>
            )}
          </P.NativeSelect>

          <P.Button
            type="button"
            variant="outline"
            size="xs"
            disabled={isEditing}
            data-testid="dashboards-directory-btn"
            onClick={() => setDirectoryOpen(true)}
          >
            <LayoutGridIcon className="size-3" aria-hidden="true" />
            All dashboards ({dashboards.length})
          </P.Button>

          {active.builtin ? (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-quiet">
              <LockIcon className="size-3" aria-hidden="true" />
              Built-in · Read-only
            </span>
          ) : isEditing ? (
            <M.Status tone="working">Editing</M.Status>
          ) : (
            <span className="font-mono text-[11px] text-quiet">{active.updatedAt}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isEditing ? (
            <>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-add-widget-btn"
                onClick={() => setWidgetModal({ open: true, editing: null })}
              >
                <PlusIcon className="size-3" aria-hidden="true" />
                Add widget
              </P.Button>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-save-as-btn"
                onClick={() => setSaveDialog({ open: true, mode: "save_as" })}
              >
                <CopyIcon className="size-3" aria-hidden="true" />
                Save as…
              </P.Button>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-cancel-edit-btn"
                onClick={handleCancelEdit}
              >
                Cancel
              </P.Button>
              <P.Button
                type="button"
                size="xs"
                data-testid="dashboard-save-changes-btn"
                onClick={handleSaveChanges}
              >
                <CheckIcon className="size-3" aria-hidden="true" />
                Save changes
              </P.Button>
            </>
          ) : active.builtin ? (
            <>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-duplicate-edit-btn"
                onClick={() => handleDuplicateAndEdit(active)}
              >
                <CopyIcon className="size-3" aria-hidden="true" />
                Duplicate &amp; edit
              </P.Button>
              <P.Button
                type="button"
                size="xs"
                data-testid="dashboard-new-btn"
                onClick={() => setSaveDialog({ open: true, mode: "new" })}
              >
                <PlusIcon className="size-3" aria-hidden="true" />
                New dashboard
              </P.Button>
            </>
          ) : (
            <>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-edit-btn"
                onClick={() => enterEdit()}
              >
                <PencilIcon className="size-3" aria-hidden="true" />
                Edit
              </P.Button>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="dashboard-save-as-btn"
                onClick={() => setSaveDialog({ open: true, mode: "save_as" })}
              >
                <CopyIcon className="size-3" aria-hidden="true" />
                Save as…
              </P.Button>
              <M.Menu
                lines={[
                  {
                    label: "Duplicate & edit",
                    icon: CopyIcon,
                    onChoose: () => handleDuplicateAndEdit(active),
                  },
                  {
                    label: "Delete dashboard",
                    icon: Trash2Icon,
                    red: true,
                    onChoose: () => setPendingDelete(active),
                  },
                ]}
              >
                <P.Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  aria-label="More dashboard actions"
                  className="size-7 text-soft hover:text-foreground"
                >
                  <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
                </P.Button>
              </M.Menu>
              <P.Button
                type="button"
                size="xs"
                data-testid="dashboard-new-btn"
                onClick={() => setSaveDialog({ open: true, mode: "new" })}
              >
                <PlusIcon className="size-3" aria-hidden="true" />
                New dashboard
              </P.Button>
            </>
          )}
        </div>
      </div>

      {/* Scrollable Dashboard Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
        <div className="mx-auto flex max-w-[1280px] flex-col gap-4">
          {statusNotice && (
            <M.Callout tone="good" className="px-3 py-2">
              <span className="text-xs font-medium text-good">{statusNotice}</span>
            </M.Callout>
          )}

          {isEditing ? (
            <div className="flex flex-col gap-2.5 border-b pb-3.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor="edit-dash-name" className="text-[11px] font-medium text-quiet">
                    Dashboard title
                  </label>
                  <P.Input
                    id="edit-dash-name"
                    data-testid="edit-dashboard-title-input"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    className="h-8 text-base font-semibold sm:text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="edit-dash-desc" className="text-[11px] font-medium text-quiet">
                    Description
                  </label>
                  <P.Input
                    id="edit-dash-desc"
                    value={draftDesc}
                    onChange={(e) => setDraftDesc(e.target.value)}
                    placeholder="Optional dashboard summary"
                    className="h-8 text-base sm:text-xs"
                  />
                </div>
              </div>
              <p className="text-[11px] text-quiet">
                Drag widget handles or use ← / → to rearrange · Use ⅓ / ½ / Full to resize · Click
                pencil to edit query settings.
              </p>
            </div>
          ) : (
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-foreground">{active.name}</h2>
                {active.description && <p className="text-xs text-quiet">{active.description}</p>}
              </div>
              <span className="font-mono text-[11px] text-quiet">
                {widgets.length} {widgets.length === 1 ? "widget" : "widgets"}
              </span>
            </div>
          )}

          {widgets.length === 0 ? (
            <M.Empty
              action={
                <P.Button
                  type="button"
                  size="sm"
                  onClick={() => setWidgetModal({ open: true, editing: null })}
                >
                  <PlusIcon className="size-3.5" aria-hidden="true" />
                  Add first widget
                </P.Button>
              }
            >
              This dashboard has no widgets yet. Add a bar chart, time-series line, KPI stat, or
              table backed by your telemetry datasets.
            </M.Empty>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
              {widgets.map((w, idx) => {
                const spanClass =
                  w.span === 4
                    ? "md:col-span-4"
                    : w.span === 6
                      ? "md:col-span-6"
                      : "md:col-span-12";
                const isDropTarget = isEditing && dragOverId === w.id && draggedId !== w.id;
                return (
                  <section
                    key={w.id}
                    aria-label={w.title}
                    data-testid={`dashboard-widget-${w.id}`}
                    draggable={isEditing}
                    onDragStart={() => {
                      if (isEditing) setDraggedId(w.id);
                    }}
                    onDragOver={(e) => {
                      if (!isEditing) return;
                      e.preventDefault();
                      setDragOverId(w.id);
                    }}
                    onDragLeave={() => {
                      if (dragOverId === w.id) setDragOverId(null);
                    }}
                    onDrop={(e) => {
                      if (!isEditing) return;
                      e.preventDefault();
                      handleDropWidget(w.id);
                    }}
                    onDragEnd={() => {
                      setDraggedId(null);
                      setDragOverId(null);
                    }}
                    className={`flex flex-col gap-3 rounded-md border bg-card p-4 transition-colors ${spanClass} ${
                      isDropTarget ? "border-brand-accent bg-brand-accent-tint/20" : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-1.5">
                        {isEditing && (
                          <span
                            title="Drag to rearrange"
                            className="mt-0.5 cursor-grab text-quiet hover:text-foreground active:cursor-grabbing"
                          >
                            <GripVerticalIcon className="size-3.5" aria-hidden="true" />
                          </span>
                        )}
                        <div className="min-w-0">
                          <h3 className="truncate text-xs font-semibold text-foreground">
                            {w.title}
                          </h3>
                          <div className="truncate font-mono text-[10.5px] text-quiet">
                            {formatWidgetSubtitle(w)}
                          </div>
                        </div>
                      </div>

                      {isEditing && (
                        <div className="flex flex-wrap items-center gap-1">
                          <P.Button
                            type="button"
                            variant="outline"
                            size="icon-xs"
                            disabled={idx === 0}
                            aria-label={`Move ${w.title} earlier`}
                            data-testid={`widget-move-prev-${w.id}`}
                            onClick={() => handleMoveWidget(idx, -1)}
                            className="size-6"
                          >
                            <ArrowLeftIcon className="size-3" aria-hidden="true" />
                          </P.Button>
                          <P.Button
                            type="button"
                            variant="outline"
                            size="icon-xs"
                            disabled={idx === widgets.length - 1}
                            aria-label={`Move ${w.title} later`}
                            data-testid={`widget-move-next-${w.id}`}
                            onClick={() => handleMoveWidget(idx, 1)}
                            className="size-6"
                          >
                            <ArrowRightIcon className="size-3" aria-hidden="true" />
                          </P.Button>
                          <M.Segmented
                            small
                            label={`Width for ${w.title}`}
                            chosen={String(w.span)}
                            onChoose={(v) =>
                              setDraftWidgets((prev) =>
                                prev.map((item) =>
                                  item.id === w.id
                                    ? { ...item, span: Number(v) as DashboardWidgetSpan }
                                    : item,
                                ),
                              )
                            }
                            options={[
                              { value: "4", label: "⅓" },
                              { value: "6", label: "½" },
                              { value: "12", label: "Full" },
                            ]}
                          />
                          <P.Button
                            type="button"
                            variant="outline"
                            size="icon-xs"
                            aria-label={`Edit ${w.title}`}
                            data-testid={`widget-edit-${w.id}`}
                            onClick={() => setWidgetModal({ open: true, editing: w })}
                            className="size-6"
                          >
                            <PencilIcon className="size-3" aria-hidden="true" />
                          </P.Button>
                          <P.Button
                            type="button"
                            variant="outline"
                            size="icon-xs"
                            aria-label={`Remove ${w.title}`}
                            data-testid={`widget-remove-${w.id}`}
                            onClick={() =>
                              setDraftWidgets((prev) => prev.filter((item) => item.id !== w.id))
                            }
                            className="size-6 border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                          >
                            <Trash2Icon className="size-3" aria-hidden="true" />
                          </P.Button>
                        </div>
                      )}
                    </div>

                    <DashboardWidgetBody
                      widget={w}
                      interactive={!isEditing}
                      onDrillDown={onDrillDown}
                    />
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <WidgetBuilderDialog
        open={widgetModal.open}
        onOpenChange={(open) => setWidgetModal((prev) => ({ ...prev, open }))}
        initialWidget={widgetModal.editing}
        onSave={handleSaveWidget}
      />

      <SaveDashboardDialog
        open={saveDialog.open}
        mode={saveDialog.mode}
        initialName={saveDialog.mode === "save_as" ? `${draftName || active.name} (Copy)` : ""}
        initialDescription={saveDialog.mode === "save_as" ? draftDesc || active.description : ""}
        onOpenChange={(open) => setSaveDialog((prev) => ({ ...prev, open }))}
        onConfirm={handleSaveNewOrCopy}
      />

      <DashboardsDirectoryDialog
        open={directoryOpen}
        onOpenChange={setDirectoryOpen}
        dashboards={dashboards}
        activeId={active.id}
        onSelect={(id) => {
          setIsEditing(false);
          onSelectDashboard(id);
          setStatusNotice("");
        }}
        onDuplicate={handleDuplicateAndEdit}
        onEdit={(id) => {
          onSelectDashboard(id);
          const found = dashboards.find((d) => d.id === id);
          if (found) enterEdit(found);
        }}
        onDelete={(d) => setPendingDelete(d)}
        onNew={() => setSaveDialog({ open: true, mode: "new" })}
      />

      <M.Confirm
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={pendingDelete ? `Delete "${pendingDelete.name}"?` : ""}
        text="This custom dashboard and its widget layout will be permanently removed."
        keep="Cancel"
        lose="Delete"
        onLose={() => {
          if (pendingDelete) {
            onDeleteDashboard(pendingDelete.id);
            setPendingDelete(null);
            setIsEditing(false);
          }
        }}
      />
    </div>
  );
}

interface DashboardsStoreState {
  readonly dashboards: readonly ExplorerDashboard[];
  readonly activeDashboardId: string;
  readonly timeRange: string;
}

const DEFAULT_DASHBOARDS_STATE: DashboardsStoreState = {
  dashboards: INITIAL_DASHBOARDS,
  activeDashboardId: INITIAL_DASHBOARDS[0]?.id ?? "dash-llm-analytics",
  timeRange: "24h",
};

let sharedDashboardsState: DashboardsStoreState = DEFAULT_DASHBOARDS_STATE;
const dashboardsListeners = new Set<() => void>();

function updateDashboardsStore(updater: (prev: DashboardsStoreState) => DashboardsStoreState) {
  sharedDashboardsState = updater(sharedDashboardsState);
  for (const fn of dashboardsListeners) fn();
}

function useDashboardsStore(): DashboardsStoreState {
  return useSyncExternalStore(
    (cb) => {
      dashboardsListeners.add(cb);
      return () => dashboardsListeners.delete(cb);
    },
    () => sharedDashboardsState,
    () => sharedDashboardsState,
  );
}

const DASHBOARD_TIME_RANGES = [
  { value: "15m", label: "Last 15m" },
  { value: "1h", label: "Last 1h" },
  { value: "6h", label: "Last 6h" },
  { value: "24h", label: "Last 24h" },
  { value: "7d", label: "Last 7d" },
  { value: "14d", label: "Last 14d" },
  { value: "all", label: "All time" },
] as const;

function buildExplorerDrillHash(key: string, value: string): string {
  const directKeys = new Set([
    "run",
    "attempt",
    "job",
    "step",
    "source",
    "stream",
    "level",
    "model",
    "provider",
    "request",
  ]);
  if (directKeys.has(key)) {
    return `#/explorer?${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }
  return `#/explorer?q=${encodeURIComponent(`${key}:${value}`)}`;
}

function DashboardsPluginWorkbench({ onNavigate }: { onNavigate?: (hash: string) => void }) {
  const { dashboards, activeDashboardId, timeRange } = useDashboardsStore();
  const active = dashboards.find((d) => d.id === activeDashboardId) ?? dashboards[0];

  const go = (hash: string) => {
    if (onNavigate) onNavigate(hash);
    else window.location.hash = hash;
  };

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Dashboards"
        meta={active ? active.name : "Telemetry dashboards"}
        actions={
          <P.NativeSelect
            aria-label="Dashboard time range"
            data-testid="dashboard-time-range"
            size="sm"
            value={timeRange}
            onChange={(e) =>
              updateDashboardsStore((prev) => ({ ...prev, timeRange: e.target.value }))
            }
            className="w-28 [&_select]:text-base md:[&_select]:text-xs"
          >
            {DASHBOARD_TIME_RANGES.map((opt) => (
              <P.NativeSelectOption key={opt.value} value={opt.value}>
                {opt.label}
              </P.NativeSelectOption>
            ))}
          </P.NativeSelect>
        }
      />

      <ExplorerDashboardsInline
        dashboards={dashboards}
        activeDashboardId={activeDashboardId}
        onSelectDashboard={(id) =>
          updateDashboardsStore((prev) => ({ ...prev, activeDashboardId: id }))
        }
        onUpdateDashboard={(updated) =>
          updateDashboardsStore((prev) => ({
            ...prev,
            dashboards: prev.dashboards.map((d) => (d.id === updated.id ? updated : d)),
          }))
        }
        onCreateDashboard={(created) =>
          updateDashboardsStore((prev) => ({
            ...prev,
            dashboards: [...prev.dashboards, created],
            activeDashboardId: created.id,
          }))
        }
        onDeleteDashboard={(id) =>
          updateDashboardsStore((prev) => {
            const remaining = prev.dashboards.filter((d) => d.id !== id);
            return {
              ...prev,
              dashboards: remaining,
              activeDashboardId:
                prev.activeDashboardId === id && remaining[0]
                  ? remaining[0].id
                  : prev.activeDashboardId,
            };
          })
        }
        onDrillDown={(key, value) => go(buildExplorerDrillHash(key, value))}
      />
    </M.Workbench>
  );
}

function mountSkillsMcpSlots() {
  unregisterPlugin("skills-mcp");
  registerSlot({
    id: "skills-mcp",
    pluginName: "skills-mcp",
    slot: "setup.section",
    label: "Skills & MCP",
    icon: SparklesIcon,
    width: "wide",
    order: 60,
    render: () => <SkillsMcpSetupSection />,
  });
  registerSlot({
    id: "skills-mcp-campaign-override",
    pluginName: "skills-mcp",
    slot: "campaign.advanced.section",
    order: 80,
    render: () => <SkillsMcpCampaignOverrideCard />,
  });
}

function resetModuleStores(offlineMode: boolean) {
  sharedStore = INITIAL_STORE;
  for (const fn of storeListeners) fn();
  sharedDashboardsState = DEFAULT_DASHBOARDS_STATE;
  for (const fn of dashboardsListeners) fn();
  setLiveOfflineMode(offlineMode);
}

const SKILLS_MCP_CATALOG_ENTRY = {
  name: "skills-mcp",
  version: "1.0.0",
  description:
    "Optional multi-file skill packages, MCP servers with per-tool allowlists, and agent role access matrix.",
  source: "skills-mcp",
  installed: false,
};

export const phaseMock: MockupPhaseMockModule = {
  createRouteOverrides: () => {
    const upgradedVersions = new Map<string, string>();
    let skillsMcpInstalled = true;
    let skillsMcpEnabled = true;

    const readOffline = (ctx: {
      state: { settings?: { registries?: { offlineMode?: boolean } } };
    }): boolean => {
      const fromState = Boolean(ctx.state.settings?.registries?.offlineMode);
      setLiveOfflineMode(fromState);
      return fromState;
    };

    return [
      // Wave A: GET /v1/templates (respects real Setup > System > Fully offline mode)
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/templates") {
          const offline = readOffline(ctx);
          return {
            body: {
              templates: CURATED_TEMPLATES,
              offlineMode: offline,
              source: offline ? "bundled" : "registry",
            },
          };
        }
        return null;
      },

      // Sync real Setup > System > Fully offline mode edits into liveOfflineMode store
      (ctx) => {
        if ((ctx.method === "PATCH" || ctx.method === "POST") && ctx.pathname === "/v1/settings") {
          const body = (ctx.body ?? {}) as {
            patch?: { registries?: { offlineMode?: boolean } };
            registries?: { offlineMode?: boolean };
          };
          const nextOffline = body.patch?.registries?.offlineMode ?? body.registries?.offlineMode;
          if (typeof nextOffline === "boolean") {
            setLiveOfflineMode(nextOffline);
          }
        }
        return null;
      },

      // Wave B + Core Dashboards + Optional Skills & MCP in GET /v1/plugins
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/plugins") {
          const offline = readOffline(ctx);
          const plugins = ctx.state.plugins.map((p) => {
            const upgraded = upgradedVersions.get(p.name);
            const currentVer = upgraded ?? p.version;
            const meta = PLUGIN_UPDATE_CATALOG[p.name];
            const updateAvailable = !offline && Boolean(meta && currentVer !== meta.latestVersion);
            return {
              ...p,
              version: currentVer,
              updateAvailable,
              ...(updateAvailable && meta
                ? {
                    latestVersion: meta.latestVersion,
                    updateSummary: meta.updateSummary,
                    multiFile: meta.multiFile,
                  }
                : {}),
            };
          });
          const extra = [
            {
              name: "dashboards",
              version: "1.0.0",
              enabled: true,
              core: true,
              bundled: true,
              kind: "ui",
              description:
                "Core telemetry dashboards (built-in starters, live Explorer query tables, and custom 12-col layouts).",
              capabilities: ["nav.item"],
              updateAvailable: false,
            },
            ...(skillsMcpInstalled
              ? [
                  {
                    name: "skills-mcp",
                    version: "1.0.0",
                    enabled: skillsMcpEnabled,
                    bundled: true,
                    kind: "extension",
                    description:
                      "Optional multi-file skill packages, MCP servers with per-tool allowlists, and agent role access matrix.",
                    capabilities: ["setup.section", "campaign.advanced.section"],
                    updateAvailable: false,
                  },
                ]
              : []),
          ].filter((item) => !plugins.some((p) => p.name === item.name));

          const available = [
            ...(!skillsMcpInstalled ? [SKILLS_MCP_CATALOG_ENTRY] : []),
            ...ctx.state.availablePlugins.filter((a) => a.name !== "skills-mcp"),
          ];

          return { body: { plugins: [...extra, ...plugins], available } };
        }
        return null;
      },

      // Core Dashboards plugin cannot be disabled or uninstalled
      (ctx) => {
        if (
          (ctx.method === "PATCH" || ctx.method === "DELETE") &&
          ctx.pathname === "/v1/plugins/dashboards"
        ) {
          return {
            status: 403,
            body: {
              error: {
                code: "FORBIDDEN",
                message: "dashboards is a core plugin and cannot be disabled or uninstalled.",
              },
            },
          };
        }
        return null;
      },

      // Optional skills-mcp install/enable/disable/uninstall live-mounts or unmounts its slots
      (ctx) => {
        if (ctx.method === "POST" && ctx.pathname === "/v1/plugins/install") {
          const body = (ctx.body ?? {}) as { source?: string };
          const slug = String(body.source ?? "")
            .trim()
            .replace(/^@thermite\/plugin-/, "")
            .toLowerCase();
          if (slug === "skills-mcp") {
            skillsMcpInstalled = true;
            skillsMcpEnabled = true;
            mountSkillsMcpSlots();
            return { body: { name: "skills-mcp", version: "1.0.0", installed: true } };
          }
          return null;
        }
        if (ctx.method === "PATCH" && ctx.pathname === "/v1/plugins/skills-mcp") {
          const body = (ctx.body ?? {}) as { enabled?: boolean };
          skillsMcpEnabled = body.enabled !== false;
          if (skillsMcpEnabled) mountSkillsMcpSlots();
          else unregisterPlugin("skills-mcp");
          return { body: { name: "skills-mcp", enabled: skillsMcpEnabled } };
        }
        if (ctx.method === "DELETE" && ctx.pathname === "/v1/plugins/skills-mcp") {
          skillsMcpInstalled = false;
          skillsMcpEnabled = false;
          unregisterPlugin("skills-mcp");
          return { body: { name: "skills-mcp", uninstalled: true } };
        }
        return null;
      },

      // Wave B: interactive POST /v1/plugins/:name/update (409 when Fully offline mode is enabled)
      (ctx) => {
        const m = /^\/v1\/plugins\/([^/]+)\/update$/.exec(ctx.pathname);
        if (ctx.method === "POST" && m?.[1]) {
          const name = decodeURIComponent(m[1]);
          if (readOffline(ctx)) {
            return {
              status: 409,
              body: {
                error: {
                  code: "CONFLICT",
                  message:
                    "Remote plugin updates are unavailable while Fully offline mode is enabled.",
                },
              },
            };
          }
          const meta = PLUGIN_UPDATE_CATALOG[name];
          const nextVer = meta?.latestVersion ?? "1.0.1";
          upgradedVersions.set(name, nextVer);
          return {
            body: {
              name,
              version: nextVer,
              restartRecommended: Boolean(meta?.multiFile),
            },
          };
        }
        return null;
      },

      // Wave B: GET /v1/system/updates (Control + runner drift + plugin update/core metadata)
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/system/updates") {
          const offline = readOffline(ctx);
          const runners = ctx.state.machines.map((m) => {
            const outdated = m.machineId === "m_gpu_b";
            return {
              machineId: m.machineId,
              name: m.name,
              runnerVersion: outdated ? "0.9.9" : "1.0.0-alpha.0",
              status: outdated ? "outdated" : "current",
            };
          });
          const plugins: Record<
            string,
            {
              core?: boolean;
              updateAvailable: boolean;
              latestVersion?: string;
              updateSummary?: string;
              multiFile?: boolean;
            }
          > = {
            dashboards: { core: true, updateAvailable: false },
          };
          for (const p of ctx.state.plugins) {
            const upgraded = upgradedVersions.get(p.name);
            const currentVer = upgraded ?? p.version;
            const meta = PLUGIN_UPDATE_CATALOG[p.name];
            const updateAvailable = !offline && Boolean(meta && currentVer !== meta.latestVersion);
            plugins[p.name] = {
              updateAvailable,
              ...(updateAvailable && meta
                ? {
                    latestVersion: meta.latestVersion,
                    updateSummary: meta.updateSummary,
                    multiFile: meta.multiFile,
                  }
                : {}),
            };
          }
          return {
            body: {
              offlineMode: offline,
              control: {
                current: "1.0.0-alpha.0",
                latest: offline ? null : "1.0.0-alpha.1",
                updateAvailable: !offline,
              },
              runners,
              plugins,
              upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
            },
          };
        }
        return null;
      },
    ];
  },

  resetRuntime: (ctx) => {
    const initialOffline = Boolean(ctx.controller.getState().settings.registries.offlineMode);
    resetModuleStores(initialOffline);
    mountSkillsMcpSlots();
  },

  installRuntime: (ctx) => {
    const disposers: (() => void)[] = [];
    const initialOffline = Boolean(ctx.controller.getState().settings.registries.offlineMode);
    resetModuleStores(initialOffline);

    // Wave D: mount core Dashboards plugin directly in the real sidebar (nav.item -> #/plugins/dashboards).
    disposers.push(
      registerTab({
        id: "dashboards",
        label: "Dashboards",
        pluginName: "dashboards",
        icon: LayoutDashboardIcon,
        layout: "workbench",
        showInNav: true,
        render: ({ navigate }) => <DashboardsPluginWorkbench onNavigate={navigate} />,
      }),
    );

    // Wave C: mount optional Skills & MCP plugin slots (can be disabled/enabled live inside Setup › Plugins).
    mountSkillsMcpSlots();
    disposers.push(() => unregisterPlugin("skills-mcp"));

    return () => {
      for (const dispose of disposers) dispose();
    };
  },
};

export default phaseMock;
