import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  GlobeIcon,
  KeyRoundIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WifiOffIcon,
} from "lucide-react";
import { useId, useState, useSyncExternalStore } from "react";
import {
  type CampaignExtensions,
  type PluginSlotContext,
  registerSlot,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";
import type {
  MockAttempt,
  MockCampaign,
  MockControlState,
  MockRunDetail,
} from "./scenarios.ts";

// =============================================================================
// Domain Catalog — All 18 Backends (100% public-safe fixtures)
// =============================================================================

type WebProviderCategory = "builtin" | "ai-native" | "serp" | "self-hosted";
type WebCapability = "search" | "fetch" | "research";
type WebAuthKind = "none" | "free_mcp" | "api_key" | "endpoint";

interface WebProviderDef {
  readonly id: string;
  readonly name: string;
  readonly category: WebProviderCategory;
  readonly capabilities: readonly WebCapability[];
  readonly authKind: WebAuthKind;
  readonly defaultUrl?: string;
  readonly summary: string;
  readonly licenseNote?: string;
  readonly sampleLatencyMs: number;
  readonly sampleTitle: string;
  readonly sampleUrl: string;
}

const WEB_PROVIDER_CATALOG: readonly WebProviderDef[] = [
  {
    id: "direct",
    name: "Direct Fetch (Built-in)",
    category: "builtin",
    capabilities: ["fetch"],
    authKind: "none",
    summary:
      "Always-on SSRF-safe HTTP fetch with DNS pre-flight guard, HTML-to-Markdown extraction, and 512 KiB cap.",
    sampleLatencyMs: 142,
    sampleTitle: "CUDA C++ Programming Guide — Warp Matrix Multiply-Accumulate",
    sampleUrl: "https://docs.nvidia.com/cuda/cuda-c-programming-guide/",
  },
  {
    id: "parallel-free",
    name: "Parallel Free MCP",
    category: "builtin",
    capabilities: ["search", "fetch"],
    authKind: "free_mcp",
    defaultUrl: "https://mcp.parallel.ai/mcp",
    summary:
      "Zero-key free web search and fetch via mcp.parallel.ai. OFF by default until opted in or superseded.",
    sampleLatencyMs: 390,
    sampleTitle: "FlashAttention-3: Fast and Accurate Attention with Asynchrony and Low-precision",
    sampleUrl: "https://arxiv.org/abs/2407.08608",
  },
  {
    id: "firecrawl-local",
    name: "Firecrawl Local (Sidecar)",
    category: "self-hosted",
    capabilities: ["fetch", "search"],
    authKind: "endpoint",
    defaultUrl: "http://127.0.0.1:3002",
    summary:
      "Optional local Rust sidecar using host Chromium for JS-rendered pages and PDFs. Thermite runs its own SSRF check before forwarding.",
    licenseNote: "External AGPL-3.0 HTTP process (0 AGPL code in Thermite).",
    sampleLatencyMs: 215,
    sampleTitle: "PTX ISA 8.5 — wgmma.mma_async FP8 Accumulator Scheduling",
    sampleUrl: "https://docs.nvidia.com/cuda/parallel-thread-execution/",
  },
  {
    id: "keiro",
    name: "Keiro Labs",
    category: "ai-native",
    capabilities: ["search", "fetch", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.keirolabs.com/v1",
    summary:
      "AI-native web search, clean Markdown extraction, and multi-source deep research synthesis.",
    sampleLatencyMs: 284,
    sampleTitle: "CUTLASS 3.5 Epilogue Visitor Trees & Shared-Memory Swizzle Layouts",
    sampleUrl: "https://github.com/NVIDIA/cutlass/blob/main/media/docs/efficient_gemm.md",
  },
  {
    id: "exa",
    name: "Exa",
    category: "ai-native",
    capabilities: ["search", "fetch", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.exa.ai",
    summary:
      "Neural and keyword search over papers, GitHub repos, and engineering docs with full text extraction.",
    sampleLatencyMs: 318,
    sampleTitle: "FP8 Formats for Deep Learning — Per-Block Scaling Factors & E4M3 Accumulation",
    sampleUrl: "https://arxiv.org/abs/2209.05433",
  },
  {
    id: "firecrawl",
    name: "Firecrawl Cloud",
    category: "ai-native",
    capabilities: ["search", "fetch"],
    authKind: "api_key",
    defaultUrl: "https://api.firecrawl.dev/v2",
    summary: "Managed JS-rendered scraping, clean Markdown output, and web search API.",
    sampleLatencyMs: 410,
    sampleTitle: "NVIDIA Hopper Tuning Guide — Shared Memory Bank Conflicts",
    sampleUrl: "https://docs.nvidia.com/cuda/hopper-tuning-guide/",
  },
  {
    id: "tavily",
    name: "Tavily",
    category: "ai-native",
    capabilities: ["search", "fetch", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.tavily.com",
    summary: "Agent-oriented web search, URL extraction, and structured research summaries.",
    sampleLatencyMs: 345,
    sampleTitle: "Triton Compiler — Warp Specialization and Shared Memory Pipelining",
    sampleUrl: "https://triton-lang.org/main/index.html",
  },
  {
    id: "perplexity",
    name: "Perplexity Search",
    category: "ai-native",
    capabilities: ["search", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.perplexity.ai",
    summary: "Ranked search results and Sonar grounded research citations.",
    sampleLatencyMs: 460,
    sampleTitle: "Optimizing Tensor Core Epilogues on Hopper GPUs",
    sampleUrl: "https://developer.nvidia.com/blog/",
  },
  {
    id: "parallel",
    name: "Parallel API",
    category: "ai-native",
    capabilities: ["search", "fetch", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.parallel.ai/v1beta",
    summary: "Authenticated high-throughput Parallel Search, Extract, and Deep Research endpoints.",
    sampleLatencyMs: 332,
    sampleTitle: "KV Cache Quantization Benchmarks at 128k Context",
    sampleUrl: "https://arxiv.org/abs/2402.02750",
  },
  {
    id: "jina",
    name: "Jina Search & Reader",
    category: "ai-native",
    capabilities: ["search", "fetch"],
    authKind: "api_key",
    defaultUrl: "https://s.jina.ai",
    summary: "Fast LLM-friendly Markdown reader (r.jina.ai) and search endpoint (s.jina.ai).",
    sampleLatencyMs: 295,
    sampleTitle: "CUDA Cooperative Groups & Asynchronous Barrier Reference",
    sampleUrl: "https://docs.nvidia.com/cuda/cuda-c-programming-guide/",
  },
  {
    id: "linkup",
    name: "Linkup",
    category: "ai-native",
    capabilities: ["search", "fetch", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.linkup.so/v1",
    summary: "Grounded search results, URL fetch, and sourced deep research answers.",
    sampleLatencyMs: 372,
    sampleTitle: "Async Copy & TMA Load Descriptor Alignment Notes",
    sampleUrl: "https://docs.nvidia.com/cuda/cuda-c-programming-guide/",
  },
  {
    id: "brave",
    name: "Brave Search",
    category: "serp",
    capabilities: ["search"],
    authKind: "api_key",
    defaultUrl: "https://api.search.brave.com/res/v1",
    summary: "Independent web search index with clean metadata and generous developer tiers.",
    sampleLatencyMs: 240,
    sampleTitle: "Independent index results for CUDA FP8 GEMM register spilling",
    sampleUrl: "https://search.brave.com/",
  },
  {
    id: "serper",
    name: "Serper.dev",
    category: "serp",
    capabilities: ["search"],
    authKind: "api_key",
    defaultUrl: "https://google.serper.dev",
    summary: "Low-latency Google SERP JSON API with organic snippets and scholar support.",
    sampleLatencyMs: 195,
    sampleTitle: "Google SERP results for Hopper stmatrix swizzle pattern",
    sampleUrl: "https://serper.dev/",
  },
  {
    id: "serpapi",
    name: "SerpApi",
    category: "serp",
    capabilities: ["search"],
    authKind: "api_key",
    defaultUrl: "https://serpapi.com/search.json",
    summary: "Multi-engine SERP API supporting Google, Google Scholar, and arXiv queries.",
    sampleLatencyMs: 520,
    sampleTitle: "Google Scholar results for FP8 matrix accumulation stability",
    sampleUrl: "https://serpapi.com/",
  },
  {
    id: "you",
    name: "You.com",
    category: "serp",
    capabilities: ["search", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.ydc-index.io/search",
    summary: "Web search snippets and LLM-ready grounded research synthesis.",
    sampleLatencyMs: 360,
    sampleTitle: "You.com grounded snippets for warp-specialized GEMM kernels",
    sampleUrl: "https://you.com/",
  },
  {
    id: "kagi",
    name: "Kagi Search",
    category: "serp",
    capabilities: ["search", "research"],
    authKind: "api_key",
    defaultUrl: "https://kagi.com/api/v0",
    summary: "High-signal ad-free search index with FastGPT research mode.",
    sampleLatencyMs: 280,
    sampleTitle: "Kagi search results for PTX stmatrix.sync.aligned",
    sampleUrl: "https://kagi.com/",
  },
  {
    id: "valyu",
    name: "Valyu",
    category: "serp",
    capabilities: ["search", "research"],
    authKind: "api_key",
    defaultUrl: "https://api.valyu.ai/v1",
    summary: "Scientific, academic, and technical web retrieval optimized for research agents.",
    sampleLatencyMs: 390,
    sampleTitle: "Valyu academic search — Sub-8-bit Tensor Core Quantization",
    sampleUrl: "https://arxiv.org/",
  },
  {
    id: "searxng",
    name: "SearXNG (Self-Hosted)",
    category: "self-hosted",
    capabilities: ["search"],
    authKind: "endpoint",
    defaultUrl: "http://127.0.0.1:8888",
    summary: "Self-hosted metasearch engine over your private LAN or loopback with zero external API keys.",
    sampleLatencyMs: 175,
    sampleTitle: "Local SearXNG results across arXiv, GitHub, and NVIDIA docs",
    sampleUrl: "http://127.0.0.1:8888/search?format=json",
  },
] as const;

const PROVIDER_BY_ID: ReadonlyMap<string, WebProviderDef> = new Map(
  WEB_PROVIDER_CATALOG.map((p) => [p.id, p]),
);

// =============================================================================
// Reactive Mock Store for Setup › Web, Campaign › Advanced › Web, and Run Demo
// =============================================================================

interface ConfiguredProviderState {
  readonly id: string;
  readonly enabled: boolean;
  readonly hasSecret: boolean;
  readonly maskedSecret?: string;
  readonly endpointUrl?: string;
  readonly health: "ready" | "unreachable" | "untested";
  readonly healthDetail?: string;
  readonly lastTest?: {
    readonly ok: boolean;
    readonly latencyMs: number;
    readonly detail: string;
    readonly previewTitle?: string;
    readonly previewUrl?: string;
  };
}

interface WebPluginStoreState {
  readonly webState: string;
  readonly offlineMode: boolean;
  readonly parallelFreeEnabled: boolean;
  readonly allowWorkerCodeWeb: boolean;
  readonly campaignWorkerCodeOptIn: boolean;
  readonly campaignWebEnabled: boolean;
  readonly campaignPreferredProvider: string;
  readonly campaignAllowDomains: string;
  readonly campaignBlockDomains: string;
  readonly searchOrder: readonly string[];
  readonly fetchOrder: readonly string[];
  readonly configured: Readonly<Record<string, ConfiguredProviderState>>;
  readonly teacherRoundsTriggered: number;
}

const listeners = new Set<() => void>();

function buildInitialStore(toggles: Readonly<Record<string, string>>): WebPluginStoreState {
  const webState = toggles.webState ?? "configured";
  const workerBreakGlass = toggles.workerBreakGlass ?? "air-gapped";
  const offlineMode = webState === "offline";
  const isFresh = webState === "privacy-fresh";
  const isLocalUnreachable = webState === "local-unreachable";
  const allowWorkerCodeWeb = workerBreakGlass === "non-air-gapped";

  const configured: Record<string, ConfiguredProviderState> = {
    direct: {
      id: "direct",
      enabled: true,
      hasSecret: false,
      health: offlineMode ? "unreachable" : "ready",
      healthDetail: offlineMode
        ? "Blocked by settings.offlineMode (0 outbound fetches)"
        : "Built-in · DNS pre-flight SSRF guard active",
    },
  };

  if (!isFresh) {
    configured.keiro = {
      id: "keiro",
      enabled: true,
      hasSecret: true,
      maskedSecret: "kr_live_••••8a4f",
      endpointUrl: "https://api.keirolabs.com/v1",
      health: offlineMode ? "unreachable" : "ready",
      healthDetail: offlineMode
        ? "Disabled while offlineMode is active"
        : "Sealed key configured · Search + Fetch + Research",
    };
    configured.exa = {
      id: "exa",
      enabled: true,
      hasSecret: true,
      maskedSecret: "exa_••••c391",
      endpointUrl: "https://api.exa.ai",
      health: offlineMode ? "unreachable" : "ready",
      healthDetail: offlineMode
        ? "Disabled while offlineMode is active"
        : "Sealed key configured · Fallback search & papers",
    };
    configured["firecrawl-local"] = {
      id: "firecrawl-local",
      enabled: true,
      hasSecret: false,
      endpointUrl: "http://127.0.0.1:3002",
      health: offlineMode || isLocalUnreachable ? "unreachable" : "ready",
      healthDetail: offlineMode
        ? "Blocked by settings.offlineMode"
        : isLocalUnreachable
          ? "Connection refused on 127.0.0.1:3002 — automatically falling back to Direct Fetch"
          : "Reachable on 127.0.0.1:3002 · v2 /scrape active (FIRECRAWL_CLOUD=off)",
    };
  }

  return {
    webState,
    offlineMode,
    parallelFreeEnabled: false,
    allowWorkerCodeWeb,
    campaignWorkerCodeOptIn: allowWorkerCodeWeb,
    campaignWebEnabled: true,
    campaignPreferredProvider: "",
    campaignAllowDomains: "docs.nvidia.com, arxiv.org, github.com",
    campaignBlockDomains: "",
    searchOrder: isFresh ? ["parallel-free"] : ["keiro", "exa", "parallel-free"],
    fetchOrder: isFresh ? ["direct"] : ["firecrawl-local", "direct", "keiro", "exa"],
    configured,
    teacherRoundsTriggered: 0,
  };
}

let store: WebPluginStoreState = buildInitialStore({});

function emitStore(): void {
  for (const fn of listeners) fn();
}

function updateStore(updater: (prev: WebPluginStoreState) => WebPluginStoreState): void {
  store = updater(store);
  emitStore();
}

function subscribeStore(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function useWebStore(): WebPluginStoreState {
  return useSyncExternalStore(subscribeStore, () => store, () => store);
}

function moveInList(list: readonly string[], id: string, dir: -1 | 1): readonly string[] {
  const idx = list.indexOf(id);
  const nextIdx = idx + dir;
  if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return list;
  const copy = list.slice();
  const [item] = copy.splice(idx, 1);
  if (item !== undefined) copy.splice(nextIdx, 0, item);
  return copy;
}

// =============================================================================
// Tab 1: Setup › Web (setup.section slot)
// =============================================================================

function formatCapabilities(caps: readonly WebCapability[]): string {
  return caps.map((c) => (c === "search" ? "Search" : c === "fetch" ? "Fetch" : "Research")).join(" · ");
}

function formatAuthKind(kind: WebAuthKind): string {
  if (kind === "none") return "Built-in · 0 keys";
  if (kind === "free_mcp") return "Free MCP · 0 keys";
  if (kind === "endpoint") return "Local / LAN URL";
  return "Sealed API key";
}

function PriorityChainList({
  title,
  about,
  order,
  configured,
  parallelFreeEnabled,
  offlineMode,
  onMove,
}: {
  title: string;
  about: string;
  order: readonly string[];
  configured: Readonly<Record<string, ConfiguredProviderState>>;
  parallelFreeEnabled: boolean;
  offlineMode: boolean;
  onMove: (id: string, dir: -1 | 1) => void;
}) {
  const activeIds = order.filter((id) => {
    if (id === "parallel-free") return parallelFreeEnabled;
    const cfg = configured[id];
    return Boolean(cfg && cfg.enabled);
  });

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">{title}</span>
        <span className="font-mono text-[11px] text-quiet">{about}</span>
      </div>
      {activeIds.length === 0 ? (
        <p className="text-xs text-quiet">
          No active search backend configured. Enable Parallel Free MCP below or add a search provider.
        </p>
      ) : (
        <ol className="flex flex-col divide-y divide-border rounded-sm border border-border">
          {activeIds.map((id, idx) => {
            const def = PROVIDER_BY_ID.get(id);
            const cfg = configured[id];
            const isUnreachable =
              offlineMode || (cfg && cfg.health === "unreachable");
            return (
              <li
                key={id}
                className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="w-4 shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                    {idx + 1}.
                  </span>
                  <M.Dot tone={isUnreachable ? "needs" : "good"} className="size-1.5" />
                  <span className="truncate font-medium text-foreground">
                    {def?.name ?? id}
                  </span>
                  {id === "firecrawl-local" && isUnreachable && !offlineMode && (
                    <span
                      title="Unreachable on 127.0.0.1:3002 — automatically falls back to Direct Fetch"
                      className="shrink-0 font-mono text-[11px] text-needs"
                    >
                      fallback
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    aria-label={`Move ${def?.name ?? id} up`}
                    onClick={() => onMove(id, -1)}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-soft hover:bg-chosen hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUpIcon className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === activeIds.length - 1}
                    aria-label={`Move ${def?.name ?? id} down`}
                    onClick={() => onMove(id, 1)}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-soft hover:bg-chosen hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowDownIcon className="size-3" aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function SetupWebSection({
  onSyncWorkerBreakGlass,
}: {
  onSyncWorkerBreakGlass: (enabled: boolean) => void;
}) {
  const s = useWebStore();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftKey, setDraftKey] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [catalogCategory, setCatalogCategory] = useState<"all" | "ai-native" | "serp" | "self-hosted">(
    "all",
  );
  const [catalogSearch, setCatalogSearch] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [addSecret, setAddSecret] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [detectNote, setDetectNote] = useState<string | null>(null);
  const [auditNote, setAuditNote] = useState<string | null>(null);
  const parallelId = useId();
  const breakGlassId = useId();

  const configuredIds = Object.keys(s.configured);
  const availableCatalog = WEB_PROVIDER_CATALOG.filter((def) => {
    if (def.id === "direct" || def.id === "parallel-free") return false;
    if (s.configured[def.id]) return false;
    if (catalogCategory !== "all" && def.category !== catalogCategory) return false;
    const q = catalogSearch.trim().toLowerCase();
    if (q && !def.name.toLowerCase().includes(q) && !def.summary.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  const handleTestProvider = (id: string) => {
    if (s.offlineMode) return;
    const def = PROVIDER_BY_ID.get(id);
    if (!def) return;
    updateStore((prev) => {
      const existing = prev.configured[id];
      if (!existing) return prev;
      const unreachable = id === "firecrawl-local" && prev.webState === "local-unreachable";
      return {
        ...prev,
        configured: {
          ...prev.configured,
          [id]: {
            ...existing,
            health: unreachable ? "unreachable" : "ready",
            lastTest: unreachable
              ? {
                  ok: false,
                  latencyMs: 18,
                  detail:
                    "ECONNREFUSED 127.0.0.1:3002 — Firecrawl Local not running. Fetch requests automatically fall back to Direct Fetch.",
                }
              : {
                  ok: true,
                  latencyMs: def.sampleLatencyMs,
                  detail: `200 OK · ${def.sampleLatencyMs} ms`,
                  previewTitle: def.sampleTitle,
                  previewUrl: def.sampleUrl,
                },
          },
        },
      };
    });
  };

  const handleDetectLocal = () => {
    if (s.offlineMode) return;
    const unreachable = s.webState === "local-unreachable";
    if (unreachable) {
      setDetectNote(
        "No Firecrawl Local listener responded at http://127.0.0.1:3002/health. Start it with the command below or continue using Direct Fetch.",
      );
      return;
    }
    setDetectNote(
      "Detected Firecrawl Local v2 healthy at http://127.0.0.1:3002/health (14 ms · local Chromium ready).",
    );
    updateStore((prev) => {
      const existing = prev.configured["firecrawl-local"];
      const nextFetchOrder = prev.fetchOrder.includes("firecrawl-local")
        ? prev.fetchOrder
        : ["firecrawl-local", ...prev.fetchOrder];
      return {
        ...prev,
        fetchOrder: nextFetchOrder,
        configured: {
          ...prev.configured,
          "firecrawl-local": {
            id: "firecrawl-local",
            enabled: true,
            hasSecret: existing?.hasSecret ?? false,
            maskedSecret: existing?.maskedSecret,
            endpointUrl: existing?.endpointUrl ?? "http://127.0.0.1:3002",
            health: "ready",
            healthDetail: "Reachable on 127.0.0.1:3002 · v2 /scrape active (FIRECRAWL_CLOUD=off)",
            lastTest: {
              ok: true,
              latencyMs: 14,
              detail: "GET /health → 200 OK (14 ms · local mode)",
            },
          },
        },
      };
    });
  };

  const handleSaveEdit = (id: string) => {
    updateStore((prev) => {
      const cur = prev.configured[id];
      if (!cur) return prev;
      const trimmedKey = draftKey.trim();
      const trimmedUrl = draftUrl.trim();
      return {
        ...prev,
        configured: {
          ...prev.configured,
          [id]: {
            ...cur,
            ...(trimmedKey
              ? {
                  hasSecret: true,
                  maskedSecret: `${trimmedKey.slice(0, 3)}••••${trimmedKey.slice(-4)}`,
                }
              : {}),
            ...(trimmedUrl ? { endpointUrl: trimmedUrl } : {}),
            health: prev.offlineMode ? "unreachable" : "ready",
            healthDetail: trimmedKey
              ? "Sealed secret updated (AES-256-GCM)"
              : cur.healthDetail,
          },
        },
      };
    });
    setEditingId(null);
    setDraftKey("");
    setDraftUrl("");
  };

  const handleRemoveProvider = (id: string) => {
    if (id === "direct") return;
    updateStore((prev) => {
      const nextCfg = { ...prev.configured };
      delete nextCfg[id];
      return {
        ...prev,
        configured: nextCfg,
        searchOrder: prev.searchOrder.filter((x) => x !== id),
        fetchOrder: prev.fetchOrder.filter((x) => x !== id),
      };
    });
    if (editingId === id) setEditingId(null);
  };

  const handleAddFromCatalog = (def: WebProviderDef) => {
    const trimmedKey = addSecret.trim();
    const trimmedUrl = addUrl.trim() || def.defaultUrl || "";
    updateStore((prev) => {
      const nextSearch =
        def.capabilities.includes("search") && !prev.searchOrder.includes(def.id)
          ? [...prev.searchOrder.filter((x) => x !== "parallel-free"), def.id, "parallel-free"]
          : prev.searchOrder;
      const nextFetch =
        def.capabilities.includes("fetch") && !prev.fetchOrder.includes(def.id)
          ? def.id === "firecrawl-local"
            ? ["firecrawl-local", ...prev.fetchOrder]
            : [...prev.fetchOrder, def.id]
          : prev.fetchOrder;
      return {
        ...prev,
        searchOrder: nextSearch,
        fetchOrder: nextFetch,
        configured: {
          ...prev.configured,
          [def.id]: {
            id: def.id,
            enabled: true,
            hasSecret: def.authKind === "api_key" || Boolean(trimmedKey),
            ...(trimmedKey
              ? { maskedSecret: `${trimmedKey.slice(0, 3)}••••${trimmedKey.slice(-4)}` }
              : def.authKind === "api_key"
                ? { maskedSecret: "sk_••••demo" }
                : {}),
            ...(trimmedUrl ? { endpointUrl: trimmedUrl } : {}),
            health: prev.offlineMode ? "unreachable" : "ready",
            healthDetail:
              def.authKind === "endpoint"
                ? `Configured at ${trimmedUrl}`
                : "Sealed key saved (AES-256-GCM)",
          },
        },
      };
    });
    setAddingId(null);
    setAddSecret("");
    setAddUrl("");
  };

  const activeSearchCount = s.searchOrder.filter(
    (id) => (id === "parallel-free" ? s.parallelFreeEnabled : Boolean(s.configured[id]?.enabled)),
  ).length;

  return (
    <div data-testid="setup-web-section" className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">Web Search &amp; Fetch</h2>
            <M.Status tone={s.offlineMode ? "needs" : "good"}>
              {s.offlineMode
                ? "Offline mode"
                : activeSearchCount > 0
                  ? `${activeSearchCount} search · ${Object.keys(s.configured).length} configured`
                  : "Direct Fetch only"}
            </M.Status>
          </div>
          <p className="mt-1 text-xs text-soft">
            Core bundled plugin (<span className="font-mono">web</span> · default ON, disableable in
            Setup › Plugins). Gives Teacher and Research agents external search, clean Markdown
            fetch, and curated KB synthesis.
          </p>
        </div>
        <M.Act
          disabled={s.offlineMode}
          onClick={handleDetectLocal}
          className="h-8 px-2.5 text-xs"
          data-testid="detect-firecrawl-local-btn"
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          Detect localhost:3002
        </M.Act>
      </div>

      {s.offlineMode && (
        <M.Callout
          tone="needs"
          eyebrow="AIR-GAPPED WORKSPACE"
          title="Outbound web search and fetch are structurally blocked"
          data-testid="web-offline-callout"
        >
          <div className="flex items-start gap-2 text-xs text-soft">
            <WifiOffIcon className="mt-0.5 size-3.5 shrink-0 text-needs" aria-hidden="true" />
            <span>
              <span className="font-mono">settings.offlineMode</span> is enabled. Every{" "}
              <span className="font-mono">web_search</span>,{" "}
              <span className="font-mono">web_fetch</span>, and{" "}
              <span className="font-mono">web_research</span> call returns{" "}
              <span className="font-mono">OFFLINE_MODE</span> with zero outbound connections.
            </span>
          </div>
        </M.Callout>
      )}

      {detectNote && (
        <M.Callout
          tone={s.webState === "local-unreachable" ? "needs" : "good"}
          className="py-2.5"
          data-testid="firecrawl-detect-note"
        >
          <span className="text-xs text-foreground">{detectNote}</span>
        </M.Callout>
      )}

      <M.Group
        title="Routing & fallback chains"
        about="Providers are attempted in order; unreachable or rate-limited backends fall through cleanly."
      >
        <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
          <PriorityChainList
            title="Search priority"
            about="web_search & web_research"
            order={s.searchOrder}
            configured={s.configured}
            parallelFreeEnabled={s.parallelFreeEnabled}
            offlineMode={s.offlineMode}
            onMove={(id, dir) =>
              updateStore((prev) => ({ ...prev, searchOrder: moveInList(prev.searchOrder, id, dir) }))
            }
          />
          <PriorityChainList
            title="Fetch priority"
            about="web_fetch (JS / PDF / HTML → MD)"
            order={s.fetchOrder}
            configured={s.configured}
            parallelFreeEnabled={s.parallelFreeEnabled}
            offlineMode={s.offlineMode}
            onMove={(id, dir) =>
              updateStore((prev) => ({ ...prev, fetchOrder: moveInList(prev.fetchOrder, id, dir) }))
            }
          />
        </div>

        <div
          data-testid="parallel-free-mcp-row"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-sidebar px-3 py-2.5"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={parallelId} className="text-xs font-semibold text-foreground">
                Parallel Free MCP (zero-key search opt-in)
              </label>
              <span className="font-mono text-[11px] text-quiet">
                https://mcp.parallel.ai/mcp
              </span>
            </div>
            <p className="mt-0.5 text-xs text-soft">
              OFF by default on fresh install so no search queries leave your lab until you opt in
              or add an API-key / SearXNG provider.
            </p>
          </div>
          <P.Switch
            id={parallelId}
            checked={s.parallelFreeEnabled}
            disabled={s.offlineMode}
            onCheckedChange={(checked) =>
              updateStore((prev) => ({
                ...prev,
                parallelFreeEnabled: checked,
                searchOrder: prev.searchOrder.includes("parallel-free")
                  ? prev.searchOrder
                  : [...prev.searchOrder, "parallel-free"],
              }))
            }
          />
        </div>
      </M.Group>

      <M.Group
        title="Configured providers"
        about="Sealed API keys are encrypted at rest with AES-256-GCM and never enter worker containers."
      >
        <div className="flex flex-col divide-y divide-border rounded-md border border-border bg-background">
          {configuredIds.map((id) => {
            const def = PROVIDER_BY_ID.get(id);
            const cfg = s.configured[id];
            if (!def || !cfg) return null;
            const isEditing = editingId === id;
            const isLocal = id === "firecrawl-local";
            const isDirect = id === "direct";

            return (
              <div
                key={id}
                data-testid={`configured-provider-${id}`}
                className="flex min-w-0 flex-col gap-2.5 p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{def.name}</span>
                      <M.Status
                        tone={
                          s.offlineMode
                            ? "none"
                            : cfg.health === "ready"
                              ? "good"
                              : cfg.health === "unreachable"
                                ? "needs"
                                : "none"
                        }
                      >
                        {s.offlineMode
                          ? "Offline"
                          : cfg.health === "ready"
                            ? "Ready"
                            : cfg.health === "unreachable"
                              ? "Unreachable"
                              : "Untested"}
                      </M.Status>
                      <span className="font-mono text-[11px] text-quiet">
                        {formatCapabilities(def.capabilities)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-soft">
                      {cfg.healthDetail ?? def.summary}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-quiet">
                      {cfg.endpointUrl && <span className="truncate">{cfg.endpointUrl}</span>}
                      {cfg.maskedSecret && (
                        <span className="inline-flex items-center gap-1">
                          <KeyRoundIcon className="size-3" aria-hidden="true" />
                          {cfg.maskedSecret}
                        </span>
                      )}
                      {def.licenseNote && <span>{def.licenseNote}</span>}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <M.Act
                      disabled={s.offlineMode}
                      onClick={() => handleTestProvider(id)}
                      className="h-7 px-2.5 text-xs"
                      data-testid={`test-provider-${id}`}
                    >
                      Test
                    </M.Act>
                    {!isDirect && (
                      <M.Act
                        onClick={() => {
                          if (isEditing) {
                            setEditingId(null);
                          } else {
                            setEditingId(id);
                            setDraftKey("");
                            setDraftUrl(cfg.endpointUrl ?? def.defaultUrl ?? "");
                          }
                        }}
                        className="h-7 px-2.5 text-xs"
                      >
                        {isEditing ? "Cancel" : "Configure"}
                      </M.Act>
                    )}
                    {!isDirect && (
                      <button
                        type="button"
                        aria-label={`Remove ${def.name}`}
                        onClick={() => handleRemoveProvider(id)}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-quiet hover:bg-muted hover:text-wrong"
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                {isLocal && (
                  <div className="flex flex-col gap-1.5 rounded-sm border border-border bg-sidebar px-2.5 py-2">
                    <span className="text-[11px] font-medium text-soft">
                      Local sidecar launch (strict local-only, loopback bind):
                    </span>
                    <M.CopyId
                      id="FIRECRAWL_CLOUD=off firecrawl-local serve --host 127.0.0.1 --port 3002"
                      label="firecrawl-local command"
                    />
                  </div>
                )}

                {cfg.lastTest && (
                  <div
                    data-testid={`test-result-${id}`}
                    className={`rounded-sm border px-2.5 py-2 text-xs ${
                      cfg.lastTest.ok
                        ? "border-good-edge bg-good-tint text-foreground"
                        : "border-needs-edge bg-needs-card text-foreground"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                      <span className={cfg.lastTest.ok ? "text-good" : "text-needs"}>
                        {cfg.lastTest.detail}
                      </span>
                    </div>
                    {cfg.lastTest.previewTitle && (
                      <p className="mt-1 truncate text-xs text-soft">
                        Top hit: <span className="font-medium text-foreground">{cfg.lastTest.previewTitle}</span>{" "}
                        <span className="font-mono text-[11px] text-quiet">
                          ({cfg.lastTest.previewUrl})
                        </span>
                      </p>
                    )}
                  </div>
                )}

                {isEditing && (
                  <div className="flex flex-col gap-2.5 rounded-sm border border-border bg-sidebar p-3">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <M.Field
                        label={def.authKind === "endpoint" ? "Endpoint URL" : "Base URL"}
                        help="Loopback/LAN URLs are permitted only for self-hosted backends."
                      >
                        <M.TextInput
                          value={draftUrl}
                          onChange={(e) => setDraftUrl(e.target.value)}
                          placeholder={def.defaultUrl ?? "https://..."}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                      </M.Field>
                      <M.Field
                        label={def.authKind === "endpoint" ? "Bearer token (optional)" : "Replace API key"}
                        help="Sealed with AES-256-GCM; never returned to the browser after save."
                      >
                        <M.TextInput
                          type="password"
                          value={draftKey}
                          onChange={(e) => setDraftKey(e.target.value)}
                          placeholder={cfg.hasSecret ? "Leave blank to keep existing key" : "Paste secret"}
                          className="h-8 max-w-none font-mono text-base sm:text-xs"
                        />
                      </M.Field>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <M.Act onClick={() => setEditingId(null)} className="h-7 px-2.5 text-xs">
                        Cancel
                      </M.Act>
                      <M.Act
                        primary
                        onClick={() => handleSaveEdit(id)}
                        className="h-7 px-3 text-xs"
                      >
                        <CheckIcon className="size-3.5" aria-hidden="true" />
                        Save
                      </M.Act>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </M.Group>

      <M.Group
        title={`Add provider (${WEB_PROVIDER_CATALOG.length} supported backends)`}
        about="Configure any AI-native search/extract API, traditional SERP index, or self-hosted backend."
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <M.Segmented
            small
            label="Filter web provider category"
            chosen={catalogCategory}
            onChoose={setCatalogCategory}
            options={[
              { value: "all", label: `All (${availableCatalog.length})` },
              { value: "ai-native", label: "AI-Native" },
              { value: "serp", label: "Search & SERP" },
              { value: "self-hosted", label: "Self-Hosted" },
            ]}
          />
          <div className="relative w-full sm:w-56">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
              aria-hidden="true"
            />
            <M.TextInput
              aria-label="Filter web providers"
              value={catalogSearch}
              onChange={(e) => setCatalogSearch(e.target.value)}
              placeholder="Filter 18 backends…"
              className="h-8 max-w-none pl-8 text-base sm:h-7 sm:text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {availableCatalog.map((def) => {
            const isOpen = addingId === def.id;
            return (
              <div
                key={def.id}
                data-testid={`catalog-provider-${def.id}`}
                className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-foreground">{def.name}</span>
                      <span className="font-mono text-[10.5px] text-quiet">
                        {formatCapabilities(def.capabilities)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-soft">{def.summary}</p>
                    <p className="mt-1 font-mono text-[10.5px] text-quiet">
                      {formatAuthKind(def.authKind)}
                      {def.licenseNote ? ` · ${def.licenseNote}` : ""}
                    </p>
                  </div>
                  <M.Act
                    onClick={() => {
                      if (isOpen) {
                        setAddingId(null);
                      } else {
                        setAddingId(def.id);
                        setAddSecret("");
                        setAddUrl(def.defaultUrl ?? "");
                      }
                    }}
                    className="h-7 shrink-0 px-2 text-xs"
                  >
                    <PlusIcon className="size-3" aria-hidden="true" />
                    Add
                  </M.Act>
                </div>

                {isOpen && (
                  <div className="flex flex-col gap-2 border-t border-border pt-2">
                    {def.authKind === "endpoint" ? (
                      <M.TextInput
                        aria-label={`${def.name} endpoint URL`}
                        value={addUrl}
                        onChange={(e) => setAddUrl(e.target.value)}
                        placeholder={def.defaultUrl ?? "http://127.0.0.1:8888"}
                        className="h-8 max-w-none font-mono text-base sm:text-xs"
                      />
                    ) : (
                      <M.TextInput
                        type="password"
                        aria-label={`${def.name} API key`}
                        value={addSecret}
                        onChange={(e) => setAddSecret(e.target.value)}
                        placeholder={`Paste ${def.name} API key`}
                        className="h-8 max-w-none font-mono text-base sm:text-xs"
                      />
                    )}
                    <div className="flex justify-end gap-1.5">
                      <M.Act onClick={() => setAddingId(null)} className="h-7 px-2 text-xs">
                        Cancel
                      </M.Act>
                      <M.Act
                        primary
                        onClick={() => handleAddFromCatalog(def)}
                        className="h-7 px-2.5 text-xs"
                      >
                        Save &amp; enable
                      </M.Act>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </M.Group>

      <M.Group
        title="Agent role policy & security"
        about="Research and mentoring agents can browse the web; code-mutating workers and judge-side roles remain air-gapped by default."
      >
        <div className="flex flex-col divide-y divide-border rounded-md border border-border bg-background text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <div className="min-w-0">
              <span className="font-semibold text-foreground">Teacher (advisor + bootstrap)</span>
              <p className="text-soft">
                Runs <span className="font-mono">web_search</span>,{" "}
                <span className="font-mono">web_fetch</span>, and{" "}
                <span className="font-mono">web_research</span>; writes curated{" "}
                <span className="font-mono">research/*.md</span> notes to KB.
              </p>
            </div>
            <M.Status tone="good">Enabled by default</M.Status>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <div className="min-w-0">
              <span className="font-semibold text-foreground">Research workers (worker_research)</span>
              <p className="text-soft">
                Allowed for research-mode campaigns gathering external literature and citations.
              </p>
            </div>
            <M.Status tone="good">Enabled by default</M.Status>
          </div>

          <div
            data-testid="worker-code-breakglass-row"
            className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={breakGlassId} className="font-semibold text-foreground">
                  Allow non-air-gapped web access for code workers (worker_code)
                </label>
                <M.Status tone={s.allowWorkerCodeWeb ? "needs" : "none"}>
                  {s.allowWorkerCodeWeb ? "Break-glass unlocked" : "Air-gapped (default)"}
                </M.Status>
              </div>
              <p className="mt-0.5 text-soft">
                Owner-only workspace key (<span className="font-mono">thermite_audit</span> logged).
                Even when unlocked here, each campaign must also opt in under{" "}
                <span className="font-medium text-foreground">Campaign › Advanced › Web</span>.
              </p>
            </div>
            <P.Switch
              id={breakGlassId}
              checked={s.allowWorkerCodeWeb}
              onCheckedChange={(checked) => {
                updateStore((prev) => ({
                  ...prev,
                  allowWorkerCodeWeb: checked,
                  campaignWorkerCodeOptIn: checked ? prev.campaignWorkerCodeOptIn : false,
                }));
                onSyncWorkerBreakGlass(checked);
                setAuditNote(
                  checked
                    ? "Recorded owner audit event: worker_code break-glass unlocked (campaigns still default to air-gapped)."
                    : "Recorded owner audit event: worker_code break-glass locked (all code workers air-gapped).",
                );
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <div className="min-w-0">
              <span className="font-semibold text-foreground">
                Reviewer · Auditor · Combiner
              </span>
              <p className="text-soft">
                Judge-side roles are structurally denied external web tools regardless of workspace
                or campaign overrides.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-quiet">
              <ShieldCheckIcon className="size-3.5 text-good" aria-hidden="true" />
              Always air-gapped
            </span>
          </div>
        </div>

        {auditNote && (
          <M.Callout tone="neutral" className="py-2" data-testid="worker-breakglass-audit-note">
            <span className="text-xs text-soft">{auditNote}</span>
          </M.Callout>
        )}

        <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-quiet">
          <span>Caps: 20 calls / round</span>
          <span>· 512 KiB max body</span>
          <span>· 15 s request timeout</span>
          <span>· Pre-flight DNS SSRF block</span>
        </div>
      </M.Group>
    </div>
  );
}

// =============================================================================
// Tab 2: Campaign › Advanced › Web (campaign.advanced.section slot)
// =============================================================================

function CampaignWebAdvancedSection({ ctx }: { ctx: PluginSlotContext }) {
  const s = useWebStore();
  const enableId = useId();
  const providerId = useId();
  const allowId = useId();
  const blockId = useId();
  const workerId = useId();

  const applyExtensions = (nextEnabled: boolean, nextWorkerWeb: boolean) => {
    const prevExt: CampaignExtensions = ctx.extensions ?? {};
    const nextExt: CampaignExtensions = {
      ...prevExt,
      web: {
        enabled: nextEnabled,
        inheritWorkspaceDefaults: !nextWorkerWeb,
        ...(nextWorkerWeb
          ? { roleOverrides: { worker_code: { web_search: true, web_fetch: true } } }
          : {}),
      },
    };
    ctx.onChangeExtensions?.(nextExt);
  };

  const configuredSearchOptions = Object.keys(s.configured)
    .filter((id) => PROVIDER_BY_ID.get(id)?.capabilities.includes("search"))
    .map((id) => ({ id, name: PROVIDER_BY_ID.get(id)?.name ?? id }));

  return (
    <div
      data-testid="campaign-web-advanced-section"
      className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-background p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <GlobeIcon className="size-3.5 text-quiet" aria-hidden="true" />
            <span className="text-xs font-semibold text-foreground">Web search &amp; fetch</span>
            <M.Status tone={!s.campaignWebEnabled ? "none" : s.campaignWorkerCodeOptIn && s.allowWorkerCodeWeb ? "needs" : "good"}>
              {!s.campaignWebEnabled
                ? "Disabled for campaign"
                : s.campaignWorkerCodeOptIn && s.allowWorkerCodeWeb
                  ? "Teacher + Code workers (non-air-gapped)"
                  : "Teacher & Research only"}
            </M.Status>
          </div>
          <p className="mt-0.5 text-xs text-quiet">
            Controls external research for this campaign. Inherits workspace provider priority from
            Setup › Web unless overridden below.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor={enableId} className="text-xs text-soft">
            Enabled
          </label>
          <P.Switch
            id={enableId}
            disabled={ctx.disabled}
            checked={s.campaignWebEnabled}
            onCheckedChange={(checked) => {
              updateStore((prev) => ({
                ...prev,
                campaignWebEnabled: checked,
                campaignWorkerCodeOptIn: checked ? prev.campaignWorkerCodeOptIn : false,
              }));
              applyExtensions(checked, checked && s.campaignWorkerCodeOptIn);
            }}
          />
        </div>
      </div>

      {s.campaignWebEnabled && (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <M.Field
              label="Preferred search provider"
              help="Overrides the workspace search chain for this campaign only."
              htmlFor={providerId}
            >
              <M.Select
                id={providerId}
                disabled={ctx.disabled}
                value={s.campaignPreferredProvider}
                onChange={(e) =>
                  updateStore((prev) => ({ ...prev, campaignPreferredProvider: e.target.value }))
                }
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="">
                  Inherit workspace chain ({configuredSearchOptions[0]?.name ?? "Direct Fetch"})
                </P.NativeSelectOption>
                {configuredSearchOptions.map((opt) => (
                  <P.NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.name}
                  </P.NativeSelectOption>
                ))}
                {s.parallelFreeEnabled && (
                  <P.NativeSelectOption value="parallel-free">
                    Parallel Free MCP
                  </P.NativeSelectOption>
                )}
              </M.Select>
            </M.Field>

            <M.Field
              label="Domain allowlist (optional)"
              help="Comma-separated hostnames permitted for web_fetch. Leave blank for any public host."
              htmlFor={allowId}
            >
              <M.TextInput
                id={allowId}
                disabled={ctx.disabled}
                value={s.campaignAllowDomains}
                onChange={(e) =>
                  updateStore((prev) => ({ ...prev, campaignAllowDomains: e.target.value }))
                }
                placeholder="docs.nvidia.com, arxiv.org"
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
            </M.Field>
          </div>

          <M.Field
            label="Domain blocklist (optional)"
            help="Comma-separated hostnames structurally blocked for this campaign."
            htmlFor={blockId}
          >
            <M.TextInput
              id={blockId}
              disabled={ctx.disabled}
              value={s.campaignBlockDomains}
              onChange={(e) =>
                updateStore((prev) => ({ ...prev, campaignBlockDomains: e.target.value }))
              }
              placeholder="pastebin.com, example-benchmark-answers.org"
              className="h-8 max-w-none font-mono text-base sm:text-xs"
            />
          </M.Field>

          <div
            data-testid="campaign-worker-breakglass-box"
            className="flex flex-col gap-2.5 rounded-md border border-border bg-sidebar p-3"
          >
            <div className="flex items-start gap-2.5">
              <P.Checkbox
                id={workerId}
                disabled={ctx.disabled || !s.allowWorkerCodeWeb}
                checked={s.allowWorkerCodeWeb && s.campaignWorkerCodeOptIn}
                onCheckedChange={(checked) => {
                  const nextVal = checked === true;
                  updateStore((prev) => ({ ...prev, campaignWorkerCodeOptIn: nextVal }));
                  applyExtensions(s.campaignWebEnabled, nextVal);
                }}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <label
                  htmlFor={workerId}
                  className={`block text-xs font-semibold ${
                    s.allowWorkerCodeWeb ? "cursor-pointer text-foreground" : "text-quiet"
                  }`}
                >
                  Allow web search &amp; fetch for code workers (non-air-gapped)
                </label>
                {!s.allowWorkerCodeWeb ? (
                  <p className="mt-0.5 text-xs text-quiet">
                    Locked by workspace policy. Code workers remain air-gapped and can still ask
                    Teacher for external research via <span className="font-mono">request_research</span>.{" "}
                    <button
                      type="button"
                      onClick={() => ctx.navigate?.("#/setup/web")}
                      className="cursor-pointer font-medium text-foreground underline underline-offset-2 hover:text-brand-accent"
                    >
                      Unlock in Setup › Web
                    </button>
                  </p>
                ) : (
                  <p className="mt-0.5 text-xs text-soft">
                    Workspace break-glass is unlocked. Opting in grants code-editing worker lanes{" "}
                    <span className="font-mono">web_search</span> and{" "}
                    <span className="font-mono">web_fetch</span> (judge-side Reviewer/Auditor/Combiner
                    remain air-gapped).
                  </p>
                )}
              </div>
            </div>

            {s.allowWorkerCodeWeb && s.campaignWorkerCodeOptIn && (
              <M.Callout
                tone="needs"
                eyebrow="NON-AIR-GAPPED CODE WORKERS"
                title="Code-editing workers on this run will have external web access"
                data-testid="non-airgapped-worker-warning"
              >
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-soft">
                  <li>
                    <span className="font-medium text-foreground">Reproducibility:</span> live web
                    pages can drift between runs and affect future replayability.
                  </li>
                  <li>
                    <span className="font-medium text-foreground">Benchmark hygiene:</span> workers
                    may encounter reference solutions or tuned parameters outside your repository.
                  </li>
                  <li>
                    <span className="font-medium text-foreground">Untrusted content:</span> fetched
                    pages enter worker context wrapped as untrusted text (indirect prompt-injection
                    surface).
                  </li>
                  <li>
                    <span className="font-medium text-foreground">Search credits &amp; provenance:</span>{" "}
                    worker tool calls use your workspace web provider keys and this run displays a{" "}
                    <span className="font-mono text-needs">Workers: web</span> indicator.
                  </li>
                </ul>
              </M.Callout>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Tab 3: Seeded Run & Cohesive Teacher Web-Research SSE Trace
// =============================================================================

const DEMO_RUN_ID = "run_web_teacher_demo";
const DEMO_CAMP_ID = "camp_web_teacher_demo";

const DEMO_CAMPAIGN_YAML = `name: fp8-gemm-hopper
mode: goal
device: cuda
repo: https://github.com/thermite-examples/fp8-gemm-hopper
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
    value: 440
`;

function buildDemoRun(workerWebEnabled: boolean): MockRunDetail {
  const now = Date.now();
  const isoAgo = (mins: number) => new Date(now - mins * 60_000).toISOString();
  const baseConfig: Record<string, unknown> = {
    models: {
      worker: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      teacher: { providerId: "prov_openai", modelId: "gpt-5.2" },
      reviewer: { providerId: "prov_anthropic", modelId: "claude-opus-4-6" },
    },
    parallelism: { workerLanes: 2, judgeConcurrency: 1, experimentDemand: 0.5 },
  };

  return {
    runId: DEMO_RUN_ID,
    campaignId: DEMO_CAMP_ID,
    campaignName: "fp8-gemm-hopper",
    mode: "goal",
    status: "running",
    live: true,
    createdAt: isoAgo(110),
    ...(workerWebEnabled
      ? {
          extensions: {
            web: {
              enabled: true,
              roleOverrides: {
                worker_code: { web_search: true, web_fetch: true },
              },
            },
          },
        }
      : {}),
    metricName: "tflops",
    metricDirection: "max",
    gitOnChampion: "none",
    gitBranch: `thermite/fp8-gemm-hopper/${DEMO_RUN_ID}`,
    attemptsCount: 7,
    promotedCount: 3,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 0,
    baselineMetric: 312.5,
    championMetric: 408.2,
    championDeltaPct: 30.6,
    sparkline: [312.5, 341.0, 368.4, 389.1, 408.2],
    championAttemptId: "att_web_07",
    assignedMachineName: "gpu-lab-01",
    assignedDeviceLabel: "NVIDIA H100 80GB",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: "2/3 goals met · g_throughput 408.2 / 440.0 TFLOP/s",
    hasRepository: true,
    gitMode: "internal_mirror",
    objective:
      "Reach >=440 TFLOP/s on Hopper FP8 GEMM without exceeding 1e-3 max relative error.",
    goalSummary: {
      met: 2,
      total: 3,
      failing: 1,
      measuring: 0,
      reviewPending: false,
    },
    goals: [
      {
        id: "g_compile",
        status: "met",
        kind: "deterministic",
        command: "cmake --build build --target fp8_gemm",
        detail: "Compiled cleanly in 3.8s",
        lastAttemptId: "att_web_07",
      },
      {
        id: "g_accuracy",
        status: "met",
        kind: "deterministic",
        command: "./build/tests/test_accuracy --json",
        metric: "max_rel_err",
        op: "<=",
        target: 0.001,
        actual: 0.00038,
        lastAttemptId: "att_web_07",
      },
      {
        id: "g_throughput",
        status: "failing",
        kind: "deterministic",
        command: "./build/bench/bench_fp8 --json",
        metric: "tflops",
        op: ">=",
        target: 440,
        actual: 408.2,
        detail: "408.2 / 440.0 TFLOP/s (shared-memory bank conflicts in epilogue)",
        lastAttemptId: "att_web_07",
      },
    ],
    goalFrontier: {
      frontierAttemptId: "att_web_07",
      frontierStage: "check_ok_partial_goals",
      frontierMetMask: ["g_compile", "g_accuracy"],
      frontierGeneration: 3,
      wipHeadAttemptId: "att_web_07",
      wipStreak: 1,
      wipLimit: 3,
      noProgressStreak: 0,
      bestFrontierAttemptId: "att_web_07",
      epochBaseCommitRef: "4c8e12a",
    },
    lanes: [
      { laneId: "lane-1", status: "running", activeJobId: "job_web_11" },
      { laneId: "lane-2", status: "idle" },
    ],
    directives: [
      {
        id: "dir_web_01",
        kind: "focus",
        instruction:
          "Apply the 128B swizzle layout documented in kb:research/hopper-stmatrix-swizzle.md before the FP8 epilogue TMA store.",
        laneId: "lane-1",
        sourceRole: "teacher",
        createdAt: now - 4 * 60_000,
      },
      {
        id: "dir_web_02",
        kind: "constraint",
        instruction:
          "Keep FP32 accumulation cadence <= 4 wgmma groups per block-scale rescale so g_accuracy stays <= 0.001.",
        sourceRole: "teacher",
        createdAt: now - 4 * 60_000,
      },
      {
        id: "dir_web_03",
        kind: "idea",
        instruction:
          "Overlap epilogue stmatrix stores with the next K-tile TMA prefetch using warp specialization.",
        sourceRole: "teacher",
        createdAt: now - 4 * 60_000,
      },
    ],
    queuedIdeasCount: 2,
    teacherIntervalMs: 3_600_000,
    config: baseConfig as MockRunDetail["config"],
    activeModel: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
    usage: {
      inputTokens: 142_600,
      outputTokens: 24_800,
      cacheReadTokens: 78_900,
      cacheWriteTokens: 9_400,
      reasoningTokens: 11_200,
      costUsd: 1.42,
      calls: 19,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };
}

function buildDemoAttempts(): MockAttempt[] {
  const now = Date.now();
  const isoAgo = (mins: number) => new Date(now - mins * 60_000).toISOString();
  return [
    {
      attemptId: "att_web_07",
      runId: DEMO_RUN_ID,
      laneId: "lane-1",
      commitRef: "8f31c9a",
      parentId: "att_web_06",
      baseCommitRef: "4c8e12a",
      summary: "Switch epilogue store from scalar st.shared to stmatrix.sync.aligned.x4",
      status: "judged",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 389.1,
      candidatePrimary: 408.2,
      metricDelta: 4.9,
      verdictSummary: "2/3 goals met (accuracy 0.00038 <= 0.001); throughput 408.2 / 440.0 TFLOP/s",
      createdAt: isoAgo(12),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 18_400,
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      targetGoalIds: ["g_throughput"],
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        {
          goalId: "g_accuracy",
          passed: true,
          command: "./build/tests/test_accuracy --json",
          metric: "max_rel_err",
          op: "<=",
          target: 0.001,
          actual: 0.00038,
        },
        {
          goalId: "g_throughput",
          passed: false,
          command: "./build/bench/bench_fp8 --json",
          metric: "tflops",
          op: ">=",
          target: 440,
          actual: 408.2,
        },
      ],
    },
    {
      attemptId: "att_web_06",
      runId: DEMO_RUN_ID,
      laneId: "lane-1",
      commitRef: "4c8e12a",
      baseCommitRef: "1b7a0e2",
      summary: "Double-buffer TMA load stages for K-loop",
      status: "judged",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 368.4,
      candidatePrimary: 389.1,
      metricDelta: 5.6,
      verdictSummary: "Improved throughput 368.4 -> 389.1 TFLOP/s (+5.6%)",
      createdAt: isoAgo(38),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 17_900,
    },
  ];
}

function seedDemoRunIntoState(state: MockControlState, workerWebEnabled: boolean): void {
  const run = buildDemoRun(workerWebEnabled);
  state.runs[DEMO_RUN_ID] = run;
  state.runYaml[DEMO_RUN_ID] = DEMO_CAMPAIGN_YAML;
  state.attemptsByRun[DEMO_RUN_ID] = buildDemoAttempts();
  state.ideasByRun[DEMO_RUN_ID] = [];
  if (!state.campaigns.some((c) => c.campaignId === DEMO_CAMP_ID)) {
    const camp: MockCampaign = {
      campaignId: DEMO_CAMP_ID,
      name: "fp8-gemm-hopper",
      mode: "goal",
      device: "cuda",
      repo: "https://github.com/thermite-examples/fp8-gemm-hopper",
      createdAt: run.createdAt,
      updatedAt: run.createdAt,
      runsCount: 1,
      latestRunId: DEMO_RUN_ID,
      latestRunStatus: "running",
    } as MockCampaign;
    state.campaigns.unshift(camp);
  }
}

interface DemoSseEntry {
  readonly seq: number;
  readonly subject: string;
  readonly at: number;
  readonly data: Record<string, unknown>;
}

function buildTeacherSnapshotEntries(now: number): DemoSseEntry[] {
  const t0 = now - 6 * 60_000;
  const teacherSubject = `t.run.${DEMO_RUN_ID}.live.agent.teacher`;
  const lane1Subject = `t.run.${DEMO_RUN_ID}.live.agent.lane-1`;
  const domainSubject = `t.run.${DEMO_RUN_ID}.events`;
  const teacherSession = "sess_teacher_web_r4";
  const workerSession = "sess_lane1_att08";

  return [
    // Worker lane-1 turn demonstrating non-blocking request_research
    {
      seq: 1,
      subject: lane1Subject,
      at: t0 - 90_000,
      data: {
        type: "turn_start",
        role: "worker",
        laneId: "lane-1",
        sessionId: workerSession,
      },
    },
    {
      seq: 2,
      subject: lane1Subject,
      at: t0 - 82_000,
      data: {
        type: "tool_start",
        role: "worker",
        laneId: "lane-1",
        sessionId: workerSession,
        callId: "call_w_req_1",
        name: "request_research",
        input: {
          topic: "Hopper stmatrix 128B swizzle layout for FP8 epilogue TMA stores",
          urgency: "high",
        },
      },
    },
    {
      seq: 3,
      subject: lane1Subject,
      at: t0 - 81_200,
      data: {
        type: "tool_end",
        role: "worker",
        laneId: "lane-1",
        sessionId: workerSession,
        callId: "call_w_req_1",
        name: "request_research",
        durationMs: 180,
        output:
          '{"queued":true,"teacherTriggered":true,"note":"Teacher researching externally in parallel; results will land in KB research/*.md and directives."}',
      },
    },
    {
      seq: 4,
      subject: lane1Subject,
      at: t0 - 75_000,
      data: {
        type: "text_delta",
        role: "worker",
        laneId: "lane-1",
        sessionId: workerSession,
        delta:
          "Queued an external research request for Teacher on the Hopper 128B `stmatrix` swizzle layout while I profile the current epilogue stall in `kernels/fp8_epilogue.cuh`.",
      },
    },
    {
      seq: 5,
      subject: lane1Subject,
      at: t0 - 74_000,
      data: {
        type: "turn_end",
        role: "worker",
        laneId: "lane-1",
        sessionId: workerSession,
        stopReason: "end_turn",
      },
    },

    // Teacher cohesive external-research round (web_search -> web_fetch -> web_research -> kb_write -> submit_advisor_output)
    {
      seq: 10,
      subject: teacherSubject,
      at: t0,
      data: {
        type: "turn_start",
        role: "teacher",
        sessionId: teacherSession,
      },
    },
    {
      seq: 11,
      subject: teacherSubject,
      at: t0 + 1_200,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_1",
        name: "read_wip_diff",
        input: { attemptId: "att_web_07", path: "kernels/fp8_epilogue.cuh" },
      },
    },
    {
      seq: 12,
      subject: teacherSubject,
      at: t0 + 1_650,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_1",
        name: "read_wip_diff",
        durationMs: 450,
        output:
          "kernels/fp8_epilogue.cuh (+34/-18): stmatrix.sync.aligned.m8n8.x4 writes linear row-major SMEM; Nsight shows 8-way bank conflicts.",
      },
    },
    {
      seq: 13,
      subject: teacherSubject,
      at: t0 + 2_400,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_2",
        name: "web_search",
        input: {
          query: "CUTLASS 3.5 Hopper stmatrix 128B swizzle TMA store epilogue bank conflicts",
          provider: "keiro",
          limit: 5,
        },
      },
    },
    {
      seq: 14,
      subject: teacherSubject,
      at: t0 + 3_180,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_2",
        name: "web_search",
        durationMs: 780,
        output:
          '5 hits via Keiro Labs: (1) CUTLASS Sm90 TMA Epilogue Swizzle<3,4,3> docs, (2) PTX ISA 8.5 stmatrix.sync.aligned, (3) FP8 block-scale accumulation note.',
      },
    },
    {
      seq: 15,
      subject: teacherSubject,
      at: t0 + 4_000,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_3",
        name: "web_fetch",
        input: {
          url: "https://github.com/NVIDIA/cutlass/blob/main/media/docs/efficient_gemm.md",
          provider: "firecrawl-local",
        },
      },
    },
    {
      seq: 16,
      subject: teacherSubject,
      at: t0 + 4_620,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_3",
        name: "web_fetch",
        durationMs: 620,
        output:
          "Fetched 18.4 KiB Markdown via Firecrawl Local (SSRF-checked). Extracted Sm90 Swizzle<3,4,3> 128B atom alignment and TMA box width rules.",
      },
    },
    {
      seq: 17,
      subject: teacherSubject,
      at: t0 + 5_500,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_4",
        name: "web_research",
        input: {
          topic: "FP8 E4M3 wgmma FP32 promotion frequency vs accuracy drift <= 1e-3",
          provider: "exa",
        },
      },
    },
    {
      seq: 18,
      subject: teacherSubject,
      at: t0 + 8_100,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_4",
        name: "web_research",
        durationMs: 2600,
        output:
          "Synthesized 4 sources (Exa): promoting wgmma FP8 accumulators to FP32 every <=4 K-groups bounds relative error below 5e-4 while preserving >96% tensor-core utilization.",
      },
    },
    {
      seq: 19,
      subject: teacherSubject,
      at: t0 + 9_200,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_5",
        name: "kb_write",
        input: {
          path: "research/hopper-stmatrix-swizzle.md",
          title: "Hopper 128B Swizzle Layout for FP8 Epilogue TMA Stores",
        },
      },
    },
    {
      seq: 20,
      subject: teacherSubject,
      at: t0 + 9_440,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_5",
        name: "kb_write",
        durationMs: 240,
        output:
          "Saved curated note kb:research/hopper-stmatrix-swizzle.md (auto-surfaced in worker briefs; 3 citations).",
      },
    },
    {
      seq: 21,
      subject: teacherSubject,
      at: t0 + 10_400,
      data: {
        type: "tool_start",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_6",
        name: "submit_advisor_output",
        input: {
          findingKind: "research_brief",
          directivesCount: 3,
        },
      },
    },
    {
      seq: 22,
      subject: teacherSubject,
      at: t0 + 10_620,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: teacherSession,
        callId: "call_t_6",
        name: "submit_advisor_output",
        durationMs: 220,
        output: "Published 3 directives (lane-1 focus, accuracy constraint, overlap idea).",
      },
    },
    {
      seq: 23,
      subject: teacherSubject,
      at: t0 + 11_100,
      data: {
        type: "text_delta",
        role: "teacher",
        sessionId: teacherSession,
        delta:
          "Confirmed the root cause of the `408.2` vs `440.0 TFLOP/s` gap on `att_web_07`: the linear row-major shared-memory staging buffer triggers 8-way bank conflicts during `stmatrix.sync.aligned.x4`. I pulled CUTLASS 3.5's `Swizzle<3,4,3>` 128B layout and verified FP32 promotion bounds, wrote the curated guide to `kb:research/hopper-stmatrix-swizzle.md`, and issued 3 targeted directives below.",
      },
    },
    {
      seq: 24,
      subject: teacherSubject,
      at: t0 + 11_400,
      data: {
        type: "model_usage",
        role: "teacher",
        sessionId: teacherSession,
        usage: {
          modelId: "gpt-5.2",
          inputTokens: 14_820,
          outputTokens: 1_940,
          cacheReadTokens: 8_200,
          costUsd: 0.084,
        },
      },
    },
    {
      seq: 25,
      subject: teacherSubject,
      at: t0 + 11_600,
      data: {
        type: "turn_end",
        role: "teacher",
        sessionId: teacherSession,
        stopReason: "end_turn",
      },
    },
    {
      seq: 26,
      subject: domainSubject,
      at: t0 + 11_800,
      data: {
        type: "advisor.completed",
        role: "teacher",
        sessionId: teacherSession,
        finding: {
          kind: "research_brief",
          summary:
            "Curated Hopper 128B stmatrix swizzle guide saved to kb:research/hopper-stmatrix-swizzle.md.",
        },
        directives: [
          {
            id: "dir_web_01",
            kind: "focus",
            laneId: "lane-1",
            instruction:
              "Apply the 128B Swizzle<3,4,3> shared-memory layout from kb:research/hopper-stmatrix-swizzle.md before the FP8 epilogue TMA store.",
          },
          {
            id: "dir_web_02",
            kind: "constraint",
            instruction:
              "Keep FP32 accumulator promotion cadence <= 4 wgmma groups per block-scale rescale so g_accuracy stays <= 0.001.",
          },
          {
            id: "dir_web_03",
            kind: "idea",
            instruction:
              "Overlap epilogue stmatrix stores with the next K-tile TMA prefetch via warp specialization to close the remaining ~32 TFLOP/s gap.",
          },
        ],
      },
    },
  ];
}

// Track open EventSource instances for run_web_teacher_demo so clicking "Run Teacher" or toggling
// worker break-glass pushes live events seamlessly!
interface DemoEventSourceHandle {
  readonly runId: string;
  readonly pushLive: (entry: DemoSseEntry) => void;
}

const activeDemoSources = new Set<DemoEventSourceHandle>();
let liveEventSeq = 100;

function pushDemoLiveEvent(entry: Omit<DemoSseEntry, "seq">): void {
  liveEventSeq += 1;
  const full: DemoSseEntry = { seq: liveEventSeq, ...entry };
  for (const src of activeDemoSources) {
    if (src.runId === DEMO_RUN_ID) {
      src.pushLive(full);
    }
  }
}

function triggerDemoTeacherRound(topic?: string): void {
  const now = Date.now();
  const roundNum = store.teacherRoundsTriggered + 1;
  updateStore((prev) => ({ ...prev, teacherRoundsTriggered: roundNum }));
  const sessId = `sess_teacher_manual_${roundNum}`;
  const subj = `t.run.${DEMO_RUN_ID}.live.agent.teacher`;
  const cleanTopic = topic?.trim() || "Hopper TMA store descriptor alignment and warp specialization";

  pushDemoLiveEvent({
    subject: subj,
    at: now,
    data: { type: "turn_start", role: "teacher", sessionId: sessId },
  });
  pushDemoLiveEvent({
    subject: subj,
    at: now + 120,
    data: {
      type: "tool_start",
      role: "teacher",
      sessionId: sessId,
      callId: `call_manual_${roundNum}_1`,
      name: "web_search",
      input: { query: cleanTopic, provider: store.searchOrder[0] ?? "keiro" },
    },
  });
  setTimeout(() => {
    const tEnd = Date.now();
    pushDemoLiveEvent({
      subject: subj,
      at: tEnd,
      data: {
        type: "tool_end",
        role: "teacher",
        sessionId: sessId,
        callId: `call_manual_${roundNum}_1`,
        name: "web_search",
        durationMs: 310,
        output: `3 verified sources found for "${cleanTopic}".`,
      },
    });
    pushDemoLiveEvent({
      subject: subj,
      at: tEnd + 60,
      data: {
        type: "text_delta",
        role: "teacher",
        sessionId: sessId,
        delta: `Completed manual research round #${roundNum} on "${cleanTopic}". Verified descriptor alignment constraints and queued updated guidance for worker lanes.`,
      },
    });
    pushDemoLiveEvent({
      subject: subj,
      at: tEnd + 90,
      data: {
        type: "turn_end",
        role: "teacher",
        sessionId: sessId,
        stopReason: "end_turn",
      },
    });
    pushDemoLiveEvent({
      subject: `t.run.${DEMO_RUN_ID}.events`,
      at: tEnd + 110,
      data: {
        type: "advisor.completed",
        role: "teacher",
        sessionId: sessId,
        finding: {
          kind: "manual_research",
          summary: `Manual Teacher round #${roundNum} completed for "${cleanTopic}".`,
        },
        directives: [
          {
            id: `dir_manual_${roundNum}`,
            kind: "focus",
            laneId: "lane-1",
            instruction: `Verify alignment and benchmark "${cleanTopic}" on the next candidate patch.`,
          },
        ],
      },
    });
  }, 180);
}

// =============================================================================
// Phase Mock Module Export
// =============================================================================

const webPluginMockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles: Readonly<Record<string, string>>): readonly MockRouteOverride[] {
    const workerWebEnabled = (toggles.workerBreakGlass ?? "air-gapped") === "non-air-gapped";
    const offlineMode = (toggles.webState ?? "configured") === "offline";

    return [
      (ctx) => {
        // Ensure demo run exists even on first synchronous request before installRuntime runs.
        if (!ctx.state.runs[DEMO_RUN_ID]) {
          seedDemoRunIntoState(ctx.state, workerWebEnabled);
        }

        // Seed bundled default-on "web" plugin into /v1/plugins list.
        if (ctx.method === "GET" && ctx.pathname === "/v1/plugins") {
          const webEntry = {
            name: "web",
            version: "1.0.0",
            description:
              "Core bundled web search, SSRF-safe fetch, and deep research plugin (18 providers + optional Firecrawl Local sidecar).",
            category: "research",
            enabled: true,
            core: false,
            defaultEnabled: true,
            bundled: true,
            seededByDefault: true,
            provides: ["web.search", "web.fetch", "web.research"],
            uiSlots: ["setup.section", "campaign.advanced.section"],
          };
          const filtered = ctx.state.plugins
            .filter((p) => p.name !== "web")
            .map(({ uiEntry: _ignored, ...rest }) => rest);
          return {
            body: {
              plugins: [webEntry, ...filtered],
              available: ctx.state.availablePlugins,
            },
          };
        }

        // Reflect offlineMode toggle in settings.
        if (ctx.method === "GET" && ctx.pathname === "/v1/settings") {
          return {
            body: {
              ...ctx.state.settings,
              offlineMode,
            },
          };
        }

        // Manual Run Teacher trigger endpoint (runs.trigger_teacher).
        if (ctx.method === "POST" && ctx.pathname === `/v1/runs/${DEMO_RUN_ID}/trigger-teacher`) {
          const bodyObj =
            ctx.body && typeof ctx.body === "object" ? (ctx.body as { topic?: unknown }) : {};
          const topic = typeof bodyObj.topic === "string" ? bodyObj.topic : undefined;
          triggerDemoTeacherRound(topic);
          return {
            body: {
              triggered: true,
              runId: DEMO_RUN_ID,
              ...(topic ? { topic } : {}),
            },
          };
        }

        return null;
      },
    ];
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    store = buildInitialStore(ctx.toggles);
    emitStore();

    const state = ctx.controller.getState();
    seedDemoRunIntoState(state, store.allowWorkerCodeWeb);

    const syncWorkerBreakGlassOnDemoRun = (enabled: boolean) => {
      seedDemoRunIntoState(ctx.controller.getState(), enabled);
      pushDemoLiveEvent({
        subject: `t.run.${DEMO_RUN_ID}.events`,
        at: Date.now(),
        data: { type: "run.config_updated", runId: DEMO_RUN_ID },
      });
    };

    // Wrap global EventSource so run_web_teacher_demo receives the cohesive Teacher web-research SSE snapshot.
    const PrevEventSource = (globalThis as unknown as { EventSource?: typeof EventSource })
      .EventSource;

    class WebDemoEventSource extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 2;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSED = 2;
      readonly url: string;
      readonly withCredentials = false;
      readyState = 0;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      private delegate: EventSource | null = null;
      private timer: ReturnType<typeof setTimeout> | null = null;
      private handle: DemoEventSourceHandle | null = null;

      constructor(url: string | URL, init?: EventSourceInit) {
        super();
        this.url = String(url);
        const match = /\/v1\/runs\/([^/]+)\/live/.exec(this.url);
        const runId = match?.[1] ? decodeURIComponent(match[1]) : "";
        if (runId !== DEMO_RUN_ID && PrevEventSource) {
          const inner = new PrevEventSource(url, init);
          this.delegate = inner;
          inner.addEventListener("open", (e) => {
            this.readyState = 1;
            this.dispatchEvent(new Event("open"));
            this.onopen?.(e);
          });
          inner.addEventListener("connected", (e) => {
            this.dispatchEvent(new MessageEvent("connected", { data: (e as MessageEvent).data }));
          });
          inner.addEventListener("snapshot", (e) => {
            this.dispatchEvent(new MessageEvent("snapshot", { data: (e as MessageEvent).data }));
          });
          inner.addEventListener("message", (e) => {
            const me = new MessageEvent("message", { data: (e as MessageEvent).data });
            this.dispatchEvent(me);
            this.onmessage?.(me);
          });
          return;
        }

        this.handle = {
          runId: DEMO_RUN_ID,
          pushLive: (entry) => {
            if (this.readyState !== 1) return;
            const ev = new MessageEvent("live", { data: JSON.stringify(entry) });
            this.dispatchEvent(ev);
          },
        };
        activeDemoSources.add(this.handle);

        this.timer = setTimeout(() => {
          this.readyState = 1;
          const openEv = new Event("open");
          this.dispatchEvent(openEv);
          this.onopen?.(openEv);
          this.dispatchEvent(new MessageEvent("connected", { data: "{}" }));
          const entries = buildTeacherSnapshotEntries(Date.now());
          this.dispatchEvent(
            new MessageEvent("snapshot", {
              data: JSON.stringify({
                runId: DEMO_RUN_ID,
                lastSeq: entries[entries.length - 1]?.seq ?? 1,
                truncated: false,
                bytes: 4096,
                entries,
              }),
            }),
          );
        }, 12);
      }

      close(): void {
        this.readyState = 2;
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        if (this.handle) {
          activeDemoSources.delete(this.handle);
          this.handle = null;
        }
        this.delegate?.close();
      }
    }

    if (typeof globalThis !== "undefined") {
      (globalThis as unknown as { EventSource: typeof EventSource }).EventSource =
        WebDemoEventSource as unknown as typeof EventSource;
    }

    const disposeSetupSlot = registerSlot({
      id: "web",
      slot: "setup.section",
      label: "Web",
      icon: GlobeIcon,
      pluginName: "web",
      width: "wide",
      order: 15,
      render: () => <SetupWebSection onSyncWorkerBreakGlass={syncWorkerBreakGlassOnDemoRun} />,
    });

    const disposeCampaignSlot = registerSlot({
      id: "web-campaign-advanced",
      slot: "campaign.advanced.section",
      label: "Web",
      pluginName: "web",
      order: 20,
      render: (slotCtx) => <CampaignWebAdvancedSection ctx={slotCtx} />,
    });

    return () => {
      disposeSetupSlot();
      disposeCampaignSlot();
      unregisterPlugin("web");
      activeDemoSources.clear();
      if (typeof globalThis !== "undefined" && PrevEventSource) {
        (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = PrevEventSource;
      }
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    store = buildInitialStore(ctx.toggles);
    emitStore();
    seedDemoRunIntoState(ctx.controller.getState(), store.allowWorkerCodeWeb);
  },
};

export default webPluginMockModule;
