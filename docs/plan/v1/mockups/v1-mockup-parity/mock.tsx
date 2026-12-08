import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ChevronDownIcon,
  FileTextIcon,
  FolderIcon,
  LockIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  Trash2Icon,
  WifiOffIcon,
  WrenchIcon,
} from "lucide-react";
import { type FormEvent, useState, useSyncExternalStore } from "react";
import { registerSlot } from "../app/plugin-bridge.ts";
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
    id: "cpu-systems/matmul-cpu",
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
  direction: lower
  min_effect: 0.02
guards:
  - metric: max_abs_err
    op: "<="
    value: 1e-5
`,
  },
  {
    id: "gpu-kernels/cuda-fp8-gemm",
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
    id: "ml-research/kv-cache-survey",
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
    id: "gpu-kernels/triton-flash-attn",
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
  direction: lower
`,
  },
  {
    id: "cpu-systems/rust-json-parser",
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
  direction: higher
`,
  },
  {
    id: "compilers/llvm-pass-goal",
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
    id: "ml-research/rag-eval-synthesis",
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

function updateSkillsMcpStore(
  updater: (prev: SkillsMcpStoreState) => SkillsMcpStoreState,
) {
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

function SkillsMcpSetupSection({ offline }: { offline: boolean }) {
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
                  <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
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
                      <div className="mt-0.5 font-mono text-[10.5px] text-quiet">{skill.source}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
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
                  <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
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
                      <div className="mt-1 truncate font-mono text-[11px] text-quiet">
                        {server.endpoint}
                      </div>
                      {testedMcp[server.id] && (
                        <div className="mt-1 font-mono text-[11px] text-good">
                          {testedMcp[server.id]}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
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
        return roles.length > 0 ? `${m.name} [${activeTools}/${m.tools.length} tools] (${roles.join(", ")})` : null;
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

export const phaseMock: MockupPhaseMockModule = {
  createRouteOverrides: (toggles) => {
    const offline = toggles.offline === "on";
    const upgradedVersions = new Map<string, string>();

    return [
      // Wave A: GET /v1/templates
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/templates") {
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

      // Sync offline toggle cleanly into settings.get
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/settings") {
          return {
            body: {
              settings: {
                ...ctx.state.settings,
                registries: {
                  ...ctx.state.settings.registries,
                  offlineMode: offline,
                },
              },
            },
          };
        }
        return null;
      },

      // Wave B: enrich GET /v1/plugins with updateAvailable & latestVersion inline
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/plugins") {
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
          return { body: { plugins, available: ctx.state.availablePlugins } };
        }
        return null;
      },

      // Wave B: interactive POST /v1/plugins/:name/update
      (ctx) => {
        const m = /^\/v1\/plugins\/([^/]+)\/update$/.exec(ctx.pathname);
        if (ctx.method === "POST" && m?.[1]) {
          const name = decodeURIComponent(m[1]);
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

      // Wave B: GET /v1/system/updates (Control + runner drift)
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/system/updates") {
          const runners = ctx.state.machines.map((m) => {
            const outdated = m.machineId === "m_gpu_b";
            return {
              machineId: m.machineId,
              name: m.name,
              runnerVersion: outdated ? "0.9.9" : "1.0.0-alpha.0",
              status: outdated ? "outdated" : "current",
            };
          });
          return {
            body: {
              offlineMode: offline,
              control: {
                current: "1.0.0-alpha.0",
                latest: offline ? null : "1.0.0-alpha.1",
                updateAvailable: !offline,
              },
              runners,
              upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
            },
          };
        }
        return null;
      },
    ];
  },

  installRuntime: ({ toggles }) => {
    const disposers: (() => void)[] = [];
    const skillsOn = toggles.skillsMcp !== "off";
    const offline = toggles.offline === "on";

    // Wave C: mount optional Skills & MCP into real SetupView `setup.section` and Campaigns fold ONLY when ON.
    if (skillsOn) {
      disposers.push(
        registerSlot({
          id: "skills-mcp",
          pluginName: "skills-mcp",
          slot: "setup.section",
          label: "Skills & MCP",
          icon: SparklesIcon,
          width: "wide",
          order: 60,
          render: () => <SkillsMcpSetupSection offline={offline} />,
        }),
      );
      disposers.push(
        registerSlot({
          id: "skills-mcp-campaign-override",
          pluginName: "skills-mcp",
          slot: "runtime.artifacts",
          order: 80,
          render: () => <SkillsMcpCampaignOverrideCard />,
        }),
      );
    }

    return () => {
      for (const dispose of disposers) dispose();
    };
  },
};

export default phaseMock;
