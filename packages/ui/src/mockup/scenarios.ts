import type { OutputOf } from "@thermite/core/api";
import type { GitCredentialSummary } from "@thermite/core/git";
import type { IdeaState } from "@thermite/core/machine";
import { DEFAULT_PRICING_SETTINGS, type PricingSettings } from "@thermite/core/providers";
import {
  DEFAULT_SYSTEM_REGISTRIES,
  type SystemRegistriesSettings,
} from "@thermite/core/registries";
import {
  DEFAULT_LLM_PAYLOAD_BYTES,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MAX_JOB_LOG_BYTES,
  type ExplorerView,
  type LlmPayloadCaptureMode,
  type LlmRequestSummary,
  type LogEntry,
} from "@thermite/core/telemetry";

export type MockupScenarioId = "active-lab" | "fresh-install" | "attention-needed";

export interface MockupScenarioMeta {
  readonly id: MockupScenarioId;
  readonly label: string;
  readonly summary: string;
}

export const MOCKUP_SCENARIOS: readonly MockupScenarioMeta[] = [
  {
    id: "active-lab",
    label: "Active lab",
    summary: "Goal, Hill-Climb, and Research runs across GPU/CPU machines with KB & logs.",
  },
  {
    id: "fresh-install",
    label: "Fresh install",
    summary: "Day-1 empty workspace with 0 runs, 0 campaigns, and 1 local host runner.",
  },
  {
    id: "attention-needed",
    label: "Needs attention",
    summary: "Build-blocked Goal run, open audit hold, degraded GPU runner, and error logs.",
  },
] as const;

export const MOCK_MATMUL_YAML = `name: matmul-cpu
mode: hill_climb
device: cpu
repo: https://github.com/thermite-examples/matmul-cpu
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
`;

const MOCK_CUDA_GOAL_YAML = `name: cuda-kernel-port
mode: goal
device: cuda
repo: https://github.com/thermite-examples/cuda-kernel-port
editable_paths:
  - kernels/**
  - include/**
build: cmake --build build -j
check: ctest --test-dir build --output-on-failure
goals:
  - id: g_compile
    run: cmake --build build --target fp8_gemm
  - id: g_unit
    run: ./build/tests/test_fp8_gemm
    watch_paths:
      - kernels/fp8_gemm.cu
  - id: g_accuracy
    run: ./build/tests/test_accuracy --json
    metric: max_rel_err
    op: "<="
    value: 0.001
    review: true
  - id: g_throughput
    run: ./build/bench/bench_fp8 --json
    metric: tflops
    op: ">="
    value: 420
`;

const MOCK_RESEARCH_YAML = `name: kv-cache-quant-survey
mode: research
objective: Compare sub-4-bit KV cache quantization schemes for long-context decoding latency and perplexity drift.
thesis: Group-wise asymmetric 2-bit key quantization with residual FP8 sink tokens preserves >=99% recall at 128k context.
questions:
  - id: q_sink_tokens
    text: How many FP8 attention sink tokens prevent perplexity collapse at 128k context?
    kind: question
    target_grade: thorough
  - id: q_kernel_overhead
    text: Does fused dequantize-in-register beat two-pass INT4 kernels on Hopper/Ampere?
    kind: hypothesis
    target_grade: verified
research:
  min_duration_ms: 3600000
  no_progress_cooldown_ms: 1800000
  target_grade: thorough
  allow_agent_proposed_questions: true
`;

export type MockRunDetail = OutputOf<"runs.get">;
export type MockAttempt = OutputOf<"attempts.list">["attempts"][number];
export type MockAttemptDiff = OutputOf<"attempts.diff">;
export type MockMachine = OutputOf<"machines.list">["machines"][number];
export type MockNeed = OutputOf<"needs.list">["needs"][number];
export type MockKbCollection = OutputOf<"kb.collections_list">["collections"][number];
export type MockKbItem = OutputOf<"kb.item_get">["item"];
export type MockKbGrant = OutputOf<"kb.grants_list">["grants"][number];
export type MockGrant = OutputOf<"tokens.list">["grants"][number];
export type MockPlugin = OutputOf<"plugins.list">["plugins"][number];
export type MockPluginCatalogItem = NonNullable<OutputOf<"plugins.list">["available"]>[number];
export type MockProvider = OutputOf<"providers.list">["providers"][number];
export type MockProviderCatalog = OutputOf<"providers.catalog">["providers"][number];
export type MockCampaign = OutputOf<"campaigns.list">["campaigns"][number];
export type MockCampaignDraft = OutputOf<"campaigns.drafts_get">["draft"] & {
  launchedCampaignId?: string | null;
};
export type MockEvent = OutputOf<"events.list">["events"][number];
export type MockLlmRequest = LlmRequestSummary & {
  requestBody: Record<string, unknown> | null;
  responseBody: Record<string, unknown> | null;
  retainedUntilMs: number;
};

export interface MockControlState {
  scenario: MockupScenarioId;
  version: string;
  owner: {
    ownerId: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    createdAt: string;
    updatedAt: string;
  };
  campaigns: MockCampaign[];
  campaignDrafts: MockCampaignDraft[];
  runs: Record<string, MockRunDetail>;
  runYaml: Record<string, string>;
  attemptsByRun: Record<string, MockAttempt[]>;
  diffsByAttempt: Record<string, MockAttemptDiff>;
  ideasByRun: Record<string, IdeaState[]>;
  needs: MockNeed[];
  machines: MockMachine[];
  kbCollections: MockKbCollection[];
  kbItems: MockKbItem[];
  kbGrants: MockKbGrant[];
  grants: MockGrant[];
  providers: MockProvider[];
  providerCatalog: MockProviderCatalog[];
  gitCredentials: GitCredentialSummary[];
  plugins: MockPlugin[];
  availablePlugins: MockPluginCatalogItem[];
  events: MockEvent[];
  logs: LogEntry[];
  llmRequests: MockLlmRequest[];
  explorerViews: ExplorerView[];
  settings: {
    onboarding: Record<string, unknown>;
    git: { mode: "push" | "pr" | "tag" | "none"; remote: string };
    theme: {
      plugin: string | null;
      surface?: "cozy" | "glass" | "crisp";
      avatar?: Record<string, string> | null;
    };
    registries: SystemRegistriesSettings;
    pricing: PricingSettings;
    observability: {
      retentionDays: number;
      maxJobLogBytes: number;
      captureLlmPayloads: LlmPayloadCaptureMode;
      maxLlmPayloadBytes: number;
    };
  };
  thermyConfig: {
    providerId?: string;
    model?: string;
    effort: "default" | "low" | "medium" | "high";
    instructions: string;
    dailySpendCapUsd: number | null;
    soulOverride: string | null;
    idleCompactMinutes: number;
    idleCompactTokens: number;
    autoBriefInbox: boolean;
    autoBriefHome: boolean;
    autoBriefEffort: "default" | "low" | "medium" | "high";
    autoBriefKinds: string[];
  };
  nextSeq: number;
}

type OffsetIsoFn = (minsAgo: number) => string;

function defaultProviderCatalog(): MockProviderCatalog[] {
  return [
    {
      id: "openai",
      name: "OpenAI",
      about: "GPT-5 and reasoning models via OpenAI API.",
      group: "cloud",
      connect: "api_key",
      authKind: "api_key",
      apiShape: "openai_responses",
      models: "remote",
      order: 10,
      baseUrl: "https://api.openai.com/v1",
      defaultModels: ["gpt-5.2", "gpt-5.2-mini", "o4-mini"],
    },
    {
      id: "anthropic",
      name: "Anthropic",
      about: "Claude Opus and Sonnet models with prompt caching.",
      group: "cloud",
      connect: "api_key",
      authKind: "api_key",
      apiShape: "anthropic_messages",
      models: "remote",
      order: 20,
      baseUrl: "https://api.anthropic.com",
      defaultModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
    },
    {
      id: "llamacpp",
      name: "llama.cpp (Local)",
      about: "OpenAI-compatible local inference server over loopback or LAN.",
      group: "local",
      connect: "endpoint",
      authKind: "none",
      apiShape: "openai_chat",
      models: "remote",
      order: 30,
      keyless: true,
      baseUrl: "http://127.0.0.1:8080/v1",
      defaultModels: ["qwen3-coder-32b", "deepseek-r1-distill-32b"],
    },
  ];
}

function defaultPlugins(): { plugins: MockPlugin[]; available: MockPluginCatalogItem[] } {
  return {
    plugins: [
      {
        name: "thermy",
        version: "1.0.0",
        description:
          "Built-in Thermy research copilot, Morning Desk Home, Gmail-style Inbox, and Guided Campaign Studio.",
        enabled: true,
        core: true,
        bundled: true,
        uiEntry: "/v1/plugins/thermy/ui.js",
      },
      {
        name: "dashboards",
        version: "1.0.0",
        description: "Built-in telemetry and run analytics dashboards.",
        enabled: true,
        core: true,
        bundled: true,
        uiEntry: "/v1/plugins/dashboards/ui.js",
      },
      {
        name: "notebooks",
        version: "1.0.0",
        description: "Built-in remote Jupyter notebooks over NATS JetStream.",
        enabled: true,
        core: true,
        bundled: true,
        uiEntry: "/v1/plugins/notebooks/ui.js",
      },
      {
        name: "web",
        version: "1.0.0",
        description: "Built-in web search and SSRF-safe fetch tools for Teacher & Research.",
        enabled: true,
        core: false,
        bundled: true,
        uiEntry: "/v1/plugins/web/ui.js",
      },
      {
        name: "nats",
        version: "1.0.0",
        description: "Built-in NATS JetStream stream & connection inspector.",
        enabled: true,
        core: true,
        bundled: true,
        uiEntry: "/v1/plugins/nats/ui.js",
      },
      {
        name: "git-sync",
        version: "1.0.0",
        description: "Built-in Git mirror sync, champion delivery, and pull bundle helpers.",
        enabled: true,
        core: true,
        bundled: true,
      },
      {
        name: "p2p-webrtc",
        version: "1.0.0",
        description: "NAT-traversing WebRTC runner pairing transport.",
        enabled: true,
        seededByDefault: true,
      },
      {
        name: "net-wireguard",
        version: "1.0.0",
        description: "WireGuard and Tailscale overlay runner transport helpers.",
        enabled: true,
        seededByDefault: true,
      },
      {
        name: "knowledge-semantic",
        version: "1.0.0",
        description: "Hybrid pgvector semantic retrieval lane for Knowledge Base.",
        enabled: true,
      },
      {
        name: "knowledge-ingest-pdf",
        version: "1.0.0",
        description: "PDF text extractor for Knowledge Base binary uploads.",
        enabled: true,
      },
      {
        name: "machinelearning-models",
        version: "1.0.0",
        description: "Model artifact prewarming, pinning, and volume cache management.",
        enabled: true,
      },
    ],
    available: [
      {
        name: "theme-cobalt",
        version: "1.0.0",
        description:
          "Cool Blue Flame oxy-cobalt palette with indigo working status and subtle cool slate surfaces for Light and Dark modes.",
        source: "theme-cobalt",
        installed: false,
        theme: {
          label: "Cobalt",
          modes: ["light", "dark"],
          swatches: { bg: "#0b0f17", card: "#121926", fg: "#f1f5f9", accent: "#38b2f6" },
          author: "Thermite",
        },
      },
      {
        name: "theme-dracula",
        version: "1.0.0",
        description: "Dracula dark and Alucard light theme built on the official Dracula palette.",
        source: "theme-dracula",
        installed: false,
        theme: {
          label: "Dracula",
          modes: ["dark", "light"],
          swatches: { bg: "#282a36", card: "#2f3241", fg: "#f8f8f2", accent: "#bd93f9" },
          author: "Thermite (Dracula palette)",
        },
      },
      {
        name: "theme-slate",
        version: "1.0.0",
        description: "Cool blue-slate surfaces with crisp indigo accents for Light and Dark modes.",
        source: "theme-slate",
        installed: false,
        theme: {
          label: "Slate",
          modes: ["light", "dark"],
          swatches: { bg: "#0f172a", card: "#162033", fg: "#f1f5f9", accent: "#6366f1" },
          author: "Thermite",
        },
      },
      {
        name: "theme-high-contrast",
        version: "1.0.0",
        description:
          "WCAG AAA high-contrast surfaces, crisp borders, and high-visibility semantic colors for Light and Dark modes.",
        source: "theme-high-contrast",
        installed: false,
        theme: {
          label: "High Contrast",
          modes: ["light", "dark"],
          swatches: { bg: "#000000", card: "#0f0f0f", fg: "#ffffff", accent: "#ff9d2e" },
          author: "Thermite",
        },
      },
      {
        name: "compute-ssh",
        version: "1.0.0",
        description: "Enroll remote Linux runners over SSH.",
        source: "compute-ssh",
        installed: false,
        installable: true,
      },
      {
        name: "auth-users",
        version: "1.0.0",
        description:
          "Multi-user workspace accounts, team roles, and per-user Thermy thread, inbox, and memory isolation.",
        source: "auth-users",
        installed: false,
        tier: "pro",
        installable: false,
      },
      {
        name: "dashboards-pro",
        version: "1.0.0",
        description:
          "Create, edit, and share custom 12-column telemetry dashboards and widgets on top of core Dashboards.",
        source: "dashboards-pro",
        installed: false,
        tier: "pro",
        installable: false,
      },
      {
        name: "distill-sft",
        version: "1.0.0",
        description:
          "Export Judge-verified SFT trajectories and DPO preference pairs (JSONL and Parquet with secret and PII redaction) plus 50k-row Explorer exports with LLM payloads.",
        source: "distill-sft",
        installed: false,
        tier: "pro",
        installable: false,
      },
      {
        name: "audit-siem",
        version: "1.0.0",
        description:
          "SIEM audit log streaming for Door and Thermy actions, org-wide permission ceilings, and team spend quotas.",
        source: "audit-siem",
        installed: false,
        tier: "enterprise",
        installable: false,
      },
      {
        name: "auth-sso",
        version: "1.0.0",
        description:
          "Enterprise OIDC and SAML 2.0 single sign-on, SCIM directory sync, and org-wide role-based access control.",
        source: "auth-sso",
        installed: false,
        tier: "enterprise",
        installable: false,
      },
      {
        name: "compute-k8s",
        version: "1.0.0",
        description:
          "Provision, autoscale, and manage GPU and CPU Thermite runners on Kubernetes clusters with isolated job pods.",
        source: "compute-k8s",
        installed: false,
        tier: "enterprise",
        installable: false,
      },
    ],
  };
}

function defaultSettings(): MockControlState["settings"] {
  return {
    onboarding: { completed: true, step: 3 },
    git: { mode: "push", remote: "origin" },
    theme: { plugin: null, surface: "cozy" },
    registries: {
      offlineMode: false,
      templates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.templates },
      plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.updates },
    },
    pricing: { ...DEFAULT_PRICING_SETTINGS },
    observability: {
      retentionDays: DEFAULT_LOG_RETENTION_DAYS,
      maxJobLogBytes: DEFAULT_MAX_JOB_LOG_BYTES,
      captureLlmPayloads: "truncated",
      maxLlmPayloadBytes: DEFAULT_LLM_PAYLOAD_BYTES,
    },
  };
}

function buildMachines(degradedGpu = false, isoOffset: OffsetIsoFn): MockMachine[] {
  return [
    {
      machineId: "m_gpu_a",
      name: "gpu-node-a",
      status: degradedGpu ? "offline" : "online",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      wallPassed: !degradedGpu,
      degraded: degradedGpu,
      ...(degradedGpu
        ? { degradedReason: "NVIDIA CDI spec probe timed out after driver upgrade" }
        : {}),
      infraCrashStreak: degradedGpu ? 3 : 0,
      transport: "Tailscale",
      wallDetail: degradedGpu
        ? "container wall selfTest failed"
        : "runner active wall selfTest verified",
      wallProofDigest: "13e25e0dc72f94b8c38ce8e4fc9d020c219cc6527ea1da195b9686d248bf7bf9",
      lastHeartbeatAt: isoOffset(degradedGpu ? 14 : 0),
      activeJobs: degradedGpu ? [] : ["job_cuda_09"],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "AMD EPYC 9354P (16 cores)",
          cpuCores: 16,
          memoryBytes: 137_438_953_472,
          capabilities: ["cpu", "x64"],
          cpuTopology: {
            physicalCores: 8,
            logicalCpus: 16,
            smtEnabled: true,
            hybrid: false,
            numaNodes: 1,
            groups: [
              {
                kind: "standard",
                label: "CPU cores",
                physicalCores: 8,
                logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
                primaryLogicalCpus: [0, 2, 4, 6, 8, 10, 12, 14],
                smtSiblings: [
                  [0, 1],
                  [2, 3],
                  [4, 5],
                  [6, 7],
                  [8, 9],
                  [10, 11],
                  [12, 13],
                  [14, 15],
                ],
              },
            ],
            cpusetEnforceable: true,
            cpusetMethod: "cgroup_cpuset",
          },
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "unisolated_time_slice"],
            minMilliShare: 100,
          },
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "NVIDIA H100 80GB HBM3",
          memoryBytes: 85_899_345_920,
          capabilities: ["cuda", "gpu", "mig", "driver:570.124.06"],
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "mig"],
            minMilliShare: 250,
            notice: "Hardware MIG partitions verified via nvidia-smi",
          },
        },
        {
          id: "cuda-1",
          kind: "cuda",
          name: "NVIDIA H100 80GB HBM3",
          memoryBytes: 85_899_345_920,
          capabilities: ["cuda", "gpu", "mig", "driver:570.124.06"],
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "mig"],
            minMilliShare: 250,
            notice: "Hardware MIG partitions verified via nvidia-smi",
          },
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: 24,
          memoryUsedBytes: 14_200_000_000,
          memoryFreeBytes: 123_238_953_472,
          allocatedMilliShare: 500,
          activeSlots: 1,
          isolationMode: "exclusive",
          drained: false,
        },
        {
          id: "cuda-0",
          utilizationPct: degradedGpu ? 0 : 78,
          memoryUsedBytes: degradedGpu ? 0 : 41_800_000_000,
          memoryFreeBytes: degradedGpu ? 85_899_345_920 : 44_099_345_920,
          temperatureC: degradedGpu ? 31 : 64,
          allocatedMilliShare: degradedGpu ? 0 : 500,
          activeSlots: degradedGpu ? 0 : 1,
          isolationMode: "mig",
          drained: degradedGpu,
        },
        {
          id: "cuda-1",
          utilizationPct: 0,
          memoryUsedBytes: 0,
          memoryFreeBytes: 85_899_345_920,
          temperatureC: 34,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "exclusive",
          drained: true,
        },
      ],
      deviceProbes: [
        { ok: true, devicePluginId: "device-cpu", probes: { cpu: "ok" } },
        {
          ok: !degradedGpu,
          devicePluginId: "device-cuda",
          probes: {
            nvidia_smi: degradedGpu ? "timeout" : "ok (driver 570.124.06)",
            cdi_spec: "/etc/cdi/nvidia.yaml",
          },
          detail: degradedGpu ? "CDI probe timed out" : "CDI ready · MIG enabled",
        },
      ],
      runtimeCapabilities: {
        containerEngine: "podman",
        cdiReady: !degradedGpu,
        allowDockerfileBuild: true,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 12_400_000_000,
        cacheLimitBytes: 64_424_509_440,
        defaultImage: "docker.io/library/alpine:3.20",
        artifactStorage: "container_volume",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 16_610_544_608,
        artifactCacheLimitBytes: 214_748_364_800,
        artifactProviders: ["machinelearning-models"],
        ctrlLane: true,
      },
    },
    {
      machineId: "m_gpu_b",
      name: "gpu-node-b",
      status: "online",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      wallPassed: true,
      degraded: false,
      infraCrashStreak: 0,
      transport: "Tailscale",
      wallDetail: "runner active wall selfTest verified",
      wallProofDigest: "079a55d4c5a6b807a03347763572bd326952f9291e70bb5182a4d1db9b44b968",
      lastHeartbeatAt: isoOffset(0),
      activeJobs: [],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Intel Xeon E5-2660 v3 (8 cores)",
          cpuCores: 8,
          memoryBytes: 68_719_476_736,
          capabilities: ["cpu", "x64"],
          cpuTopology: {
            physicalCores: 8,
            logicalCpus: 8,
            smtEnabled: false,
            hybrid: false,
            numaNodes: 1,
            groups: [
              {
                kind: "standard",
                label: "CPU cores",
                physicalCores: 8,
                logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
                primaryLogicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
              },
            ],
            cpusetEnforceable: true,
            cpusetMethod: "cgroup_cpuset",
          },
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "NVIDIA A100 80GB (MPS)",
          memoryBytes: 85_899_345_920,
          capabilities: ["cuda", "gpu", "mps", "driver:570.124.06"],
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "mps_soft"],
            minMilliShare: 250,
            notice: "CUDA MPS active (soft compute slicing; shared fault domain)",
          },
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: 8,
          memoryUsedBytes: 4_100_000_000,
          memoryFreeBytes: 64_619_476_736,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "exclusive",
          drained: true,
        },
        {
          id: "cuda-0",
          utilizationPct: 4,
          memoryUsedBytes: 1_200_000_000,
          memoryFreeBytes: 84_699_345_920,
          temperatureC: 35,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "mps_soft",
          drained: true,
        },
      ],
      runtimeCapabilities: {
        containerEngine: "podman",
        cdiReady: true,
        allowDockerfileBuild: true,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 8_200_000_000,
        cacheLimitBytes: 42_949_672_960,
        defaultImage: "docker.io/library/alpine:3.20",
        artifactStorage: "container_volume",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 0,
        artifactCacheLimitBytes: 214_748_364_800,
        artifactProviders: ["machinelearning-models"],
        ctrlLane: true,
      },
    },
    {
      machineId: "m_mac_01",
      name: "mac-studio-01",
      status: "online",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      wallPassed: true,
      degraded: false,
      infraCrashStreak: 0,
      transport: "Direct LAN",
      wallDetail: "host wall active (unisolated process-group sandbox)",
      wallProofDigest: "653b6732951e6cca847b8cdabce7882f259bc757cdb11eafcd43ae82e55cb928",
      lastHeartbeatAt: isoOffset(0),
      activeJobs: [],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Apple M3 Ultra (24 cores)",
          cpuCores: 24,
          memoryBytes: 137_438_953_472,
          capabilities: ["cpu", "arm64"],
          cpuTopology: {
            physicalCores: 24,
            logicalCpus: 24,
            smtEnabled: false,
            hybrid: true,
            numaNodes: 1,
            groups: [
              {
                kind: "p_core",
                label: "P-cores",
                physicalCores: 16,
                logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
                primaryLogicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
              },
              {
                kind: "e_core",
                label: "E-cores",
                physicalCores: 8,
                logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23],
                primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23],
              },
            ],
            cpusetEnforceable: false,
            cpusetMethod: "none",
            cpusetDetail: "macOS wall-host does not support Linux cpuset pinning.",
          },
        },
        {
          id: "metal-0",
          kind: "metal",
          name: "Apple M3 Ultra GPU (Metal)",
          memoryBytes: 103_079_215_104,
          capabilities: ["metal", "gpu", "mlx"],
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: 12,
          memoryUsedBytes: 18_400_000_000,
          memoryFreeBytes: 119_038_953_472,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "exclusive",
          drained: true,
        },
        {
          id: "metal-0",
          utilizationPct: 3,
          memoryUsedBytes: 4_000_000_000,
          memoryFreeBytes: 99_079_215_104,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "exclusive",
          drained: true,
        },
      ],
      runtimeCapabilities: {
        containerEngine: "none",
        allowDockerfileBuild: false,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 0,
        cacheLimitBytes: 42_949_672_960,
        defaultImage: "docker.io/library/alpine:3.20",
        artifactStorage: "runner_host",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 0,
        artifactCacheLimitBytes: 214_748_364_800,
        artifactProviders: [],
        ctrlLane: true,
      },
    },
  ];
}

export function createMockState(
  scenario: MockupScenarioId = "active-lab",
  nowMs = Date.now(),
): MockControlState {
  const baseTs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const isoOffset: OffsetIsoFn = (minsAgo: number) =>
    new Date(baseTs - minsAgo * 60_000).toISOString();
  const msOffset = (minsAgo: number) => baseTs - minsAgo * 60_000;
  const { plugins, available } = defaultPlugins();
  const owner = {
    ownerId: "owner_demo",
    username: "owner",
    displayName: "Lab Operator",
    avatarUrl: null,
    createdAt: isoOffset(14_400),
    updatedAt: isoOffset(60),
  };

  if (scenario === "fresh-install") {
    return {
      scenario,
      version: "1.0.0-alpha.0",
      owner,
      campaigns: [],
      campaignDrafts: [],
      runs: {},
      runYaml: {},
      attemptsByRun: {},
      diffsByAttempt: {},
      ideasByRun: {},
      needs: [],
      machines: [
        {
          machineId: "m_local_cpu",
          name: "local-host",
          status: "online",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          wallPassed: true,
          degraded: false,
          infraCrashStreak: 0,
          wallDetail: "runner active wall selfTest verified",
          lastHeartbeatAt: isoOffset(0),
          activeJobs: [],
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "AMD Ryzen 9 (8 cores)",
              cpuCores: 8,
              memoryBytes: 34_359_738_368,
              capabilities: ["cpu", "x64"],
              cpuTopology: {
                physicalCores: 4,
                logicalCpus: 8,
                smtEnabled: true,
                hybrid: false,
                numaNodes: 1,
                groups: [
                  {
                    kind: "standard",
                    label: "CPU cores",
                    physicalCores: 4,
                    logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
                    primaryLogicalCpus: [0, 2, 4, 6],
                    smtSiblings: [
                      [0, 1],
                      [2, 3],
                      [4, 5],
                      [6, 7],
                    ],
                  },
                ],
                cpusetEnforceable: true,
                cpusetMethod: "taskset",
              },
            },
          ],
          telemetry: [
            {
              id: "cpu-0",
              utilizationPct: 2,
              memoryUsedBytes: 2_100_000_000,
              memoryFreeBytes: 32_259_738_368,
              allocatedMilliShare: 0,
              activeSlots: 0,
              isolationMode: "exclusive",
              drained: true,
            },
          ],
        },
      ],
      kbCollections: [
        {
          collectionId: "col_shared_general",
          name: "General Playbooks",
          kind: "shared",
          description: "Reusable notes shared across campaigns.",
          autoGrantNewCampaigns: true,
          itemCount: 0,
          updatedAt: isoOffset(5),
        },
      ],
      kbItems: [],
      kbGrants: [],
      grants: [],
      providers: [],
      providerCatalog: defaultProviderCatalog(),
      gitCredentials: [],
      plugins,
      availablePlugins: available,
      events: [],
      logs: [],
      llmRequests: [],
      explorerViews: [
        {
          id: "builtin-errors-warnings",
          name: "Errors & warnings",
          description: "Error and warning entries across all sources.",
          builtin: true,
          scopeRunIds: null,
          scopeCampaignIds: null,
          querySpec: { q: "level:error,warn" },
          createdBy: "system",
          createdAt: isoOffset(60),
          updatedAt: isoOffset(60),
        },
      ],
      settings: {
        ...defaultSettings(),
        onboarding: { completed: true, step: 3 },
      },
      thermyConfig: {
        effort: "medium",
        instructions: "",
        dailySpendCapUsd: null,
        soulOverride: null,
        idleCompactMinutes: 30,
        idleCompactTokens: 30_000,
        autoBriefInbox: true,
        autoBriefHome: true,
        autoBriefEffort: "low",
        autoBriefKinds: [],
      },
      nextSeq: 1,
    };
  }

  const isAttention = scenario === "attention-needed";
  const goalRun: MockRunDetail = {
    runId: "run_goal_cuda",
    campaignId: "camp_goal_cuda",
    campaignName: "cuda-kernel-port",
    mode: "goal",
    status: isAttention ? "paused" : "running",
    live: true,
    createdAt: isoOffset(180),
    metricName: "tflops",
    metricDirection: "max",
    gitOnChampion: "push",
    gitBranch: "thermite/cuda-kernel-port/run_goal_cuda",
    attemptsCount: 6,
    promotedCount: 0,
    heldCount: 1,
    invalidCount: 1,
    openNeedsCount: 1,
    assignedMachineName: "gpu-node-a",
    assignedDeviceLabel: "2x NVIDIA H100 80GB",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: isAttention
      ? "Blocked by build · 2/4 goals on frontier"
      : "3/4 goals met · frontier att_cuda_05",
    hasRepository: true,
    gitMode: "internal_mirror",
    gitPreflight: {
      readable: true,
      pushable: false,
      resolvedGitMode: "internal_mirror",
      clonePath: "/git/runs/run_goal_cuda.git",
      warnings: ["Upstream remote is read-only; commits stay on Control's internal mirror."],
    },
    objective: "Port FP8 GEMM kernel to Hopper tensor cores meeting accuracy and >=420 TFLOP/s.",
    goalSummary: {
      met: isAttention ? 2 : 3,
      total: 4,
      failing: 1,
      measuring: isAttention ? 0 : 1,
      reviewPending: true,
    },
    goals: [
      {
        id: "g_compile",
        status: isAttention ? "blocked_by_build" : "met",
        kind: "deterministic",
        command: "cmake --build build --target fp8_gemm",
        detail: isAttention ? "nvcc error: undefined identifier warp_tile_m" : "Compiled in 4.2s",
        lastAttemptId: "att_cuda_06",
      },
      {
        id: "g_unit",
        status: isAttention ? "blocked_by_build" : "met",
        kind: "deterministic",
        command: "./build/tests/test_fp8_gemm",
        detail: "128/128 tensor tile tests passed",
        lastAttemptId: "att_cuda_05",
      },
      {
        id: "g_accuracy",
        status: isAttention ? "carried_forward" : "met",
        kind: "hybrid",
        command: "./build/tests/test_accuracy --json",
        metric: "max_rel_err",
        op: "<=",
        target: 0.001,
        actual: 0.00042,
        reviewRequired: true,
        reviewStatus: "pending",
        lastAttemptId: "att_cuda_05",
      },
      {
        id: "g_throughput",
        status: "failing",
        kind: "deterministic",
        command: "./build/bench/bench_fp8 --json",
        metric: "tflops",
        op: ">=",
        target: 420,
        actual: 389.4,
        detail: "389.4 / 420.0 TFLOP/s (register spill in epilogue)",
        lastAttemptId: "att_cuda_05",
      },
    ],
    goalFrontier: {
      frontierAttemptId: "att_cuda_05",
      frontierStage: isAttention ? "build_fail" : "check_ok_partial_goals",
      frontierMetMask: ["g_compile", "g_unit", "g_accuracy"],
      frontierGeneration: 3,
      wipHeadAttemptId: "att_cuda_06",
      wipStreak: isAttention ? 2 : 1,
      wipLimit: 3,
      noProgressStreak: isAttention ? 2 : 0,
      bestFrontierAttemptId: "att_cuda_05",
      epochBaseCommitRef: "9f3a10c",
    },
    lanes: [
      {
        laneId: "lane-0",
        status: isAttention ? "paused" : "running",
        activeJobId: isAttention ? undefined : "job_cuda_09",
      },
      { laneId: "lane-1", status: "idle" },
    ],
    directives: [
      {
        id: "dir_01",
        kind: "focus",
        instruction: "Eliminate shared-memory bank conflicts in the FP8 epilogue before unrolling.",
        pathPattern: "kernels/fp8_gemm.cu",
        sourceRole: "owner",
        createdAt: msOffset(45),
      },
    ],
    queuedIdeasCount: 2,
    teacherIntervalMs: 3_600_000,
    config: {
      models: {
        worker: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
        teacher: { providerId: "prov_openai", modelId: "gpt-5.2" },
        reviewer: { providerId: "prov_anthropic", modelId: "claude-opus-4-6" },
      },
      parallelism: { workerLanes: 2, judgeConcurrency: 1, experimentDemand: 0.5 },
    },
    activeModel: {
      providerId: "prov_anthropic",
      modelId: "claude-sonnet-4-6",
    },
    usage: {
      inputTokens: 184_200,
      outputTokens: 32_900,
      cacheReadTokens: 96_400,
      cacheWriteTokens: 12_100,
      reasoningTokens: 14_800,
      costUsd: 1.84,
      calls: 28,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: isAttention ? 2 : 1,
  };

  const hcRun: MockRunDetail = {
    runId: "run_hc_matmul",
    campaignId: "camp_hc_matmul",
    campaignName: "matmul-cpu",
    mode: "hill_climb",
    status: "running",
    live: true,
    createdAt: isoOffset(320),
    metricName: "time_ms",
    metricDirection: "min",
    gitOnChampion: "push",
    gitBranch: "thermite/matmul-cpu/run_hc_matmul",
    attemptsCount: 16,
    promotedCount: 8,
    heldCount: 0,
    invalidCount: 2,
    openNeedsCount: 0,
    baselineMetric: 18.4,
    championMetric: 6.12,
    championDeltaPct: 66.7,
    sparkline: [18.4, 16.2, 14.9, 12.4, 10.8, 9.1, 7.6, 6.8, 6.12],
    championAttemptId: "att_hc_16",
    assignedMachineName: "mac-studio-01",
    assignedDeviceLabel: "Apple M3 Ultra (24 cores)",
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: "6.12 ms (+66.7% vs 18.4 ms baseline) · 8/16 promoted",
    hasRepository: true,
    gitMode: "remote_push",
    lanes: [{ laneId: "lane-0", status: "running" }],
    directives: [],
    queuedIdeasCount: 1,
    teacherIntervalMs: 3_600_000,
    config: {
      models: {
        worker: { providerId: "prov_openai", modelId: "gpt-5.2" },
      },
      parallelism: { workerLanes: 1, judgeConcurrency: 1, experimentDemand: 1 },
    },
    usage: {
      inputTokens: 210_500,
      outputTokens: 41_100,
      cacheReadTokens: 64_000,
      cacheWriteTokens: 8_400,
      costUsd: 2.31,
      calls: 39,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };

  const researchRun: MockRunDetail = {
    runId: "run_res_attention",
    campaignId: "camp_res_attention",
    campaignName: "kv-cache-quant-survey",
    mode: "research",
    status: "running",
    live: true,
    createdAt: isoOffset(120),
    attemptsCount: 4,
    promotedCount: 2,
    heldCount: 0,
    invalidCount: 0,
    openNeedsCount: 1,
    campaignRevision: 1,
    judgeEpoch: 1,
    progressSummary: "2 questions active · 9 verified citations · 1 proposed question",
    hasRepository: true,
    gitMode: "internal_managed",
    objective:
      "Compare sub-4-bit KV cache quantization schemes for long-context decoding latency and perplexity drift.",
    research: {
      topic: "Sub-4-bit KV cache quantization for 128k decoding",
      questions: [
        "How many FP8 attention sink tokens prevent perplexity collapse at 128k context?",
        "Does fused dequantize-in-register beat two-pass INT4 kernels on Hopper/Ampere?",
      ],
      hypotheses: [
        {
          hypothesisId: "q_sink_tokens",
          status: "settled",
          roundsCount: 3,
          latestDecision: "support",
          latestCertainty: "thorough",
          latestSummary:
            "4-8 FP8 sink tokens hold PPL drift <= 0.12 across Llama-3 and Qwen-3 128k evals.",
        },
        {
          hypothesisId: "q_kernel_overhead",
          status: "active",
          roundsCount: 2,
          latestDecision: "inconclusive",
          latestCertainty: "solid",
          latestSummary:
            "Fused register dequant wins for batch <= 8; large-batch bound by memory BW.",
        },
      ],
      evidence: {
        sourcesArchived: 11,
        seedsBlocked: 0,
        verifiedQuotes: 9,
        rejectedQuotes: 1,
      },
    },
    researchProgressClock: {
      activeElapsedMs: 4_800_000,
      lastResumedAt: msOffset(80),
      lastProgressAt: msOffset(6),
      minDurationMs: 3_600_000,
      noProgressCooldownMs: 1_800_000,
    },
    researchQuestions: [
      {
        id: "q_sink_tokens",
        text: "How many FP8 attention sink tokens prevent perplexity collapse at 128k context?",
        kind: "question",
        targetGrade: "thorough",
        grade: "thorough",
      },
      {
        id: "q_kernel_overhead",
        text: "Does fused dequantize-in-register beat two-pass INT4 kernels on Hopper/Ampere?",
        kind: "hypothesis",
        targetGrade: "verified",
        grade: "solid",
      },
    ],
    lanes: [{ laneId: "hyp-0", status: "running" }],
    directives: [],
    queuedIdeasCount: 1,
    config: {
      models: {
        worker: { providerId: "prov_anthropic", modelId: "claude-sonnet-4-6" },
      },
    },
    usage: {
      inputTokens: 142_000,
      outputTokens: 29_400,
      cacheReadTokens: 31_000,
      cacheWriteTokens: 5_200,
      costUsd: 1.42,
      calls: 18,
    },
    infraCrashStreak: 0,
    activeCampaignRevision: 1,
    consecutiveFailedAttempts: 0,
  };

  const cudaAttempts: MockAttempt[] = [
    {
      attemptId: "att_cuda_06",
      runId: "run_goal_cuda",
      laneId: "lane-0",
      commitRef: "a82f4e1",
      parentId: "att_cuda_05",
      baseCommitRef: "7c19e04",
      summary: isAttention
        ? "Unroll epilogue warp tile (build failed)"
        : "Vectorize ldmatrix FP8 epilogue store",
      status: isAttention ? "aborted" : "judged",
      promoted: false,
      verdictOutcome: isAttention ? "invalid" : "fail",
      verdictSummary: isAttention
        ? "nvcc compile failed: undefined identifier warp_tile_m"
        : "Throughput 404.8 TFLOP/s (< 420.0 target)",
      createdAt: isoOffset(9),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: isAttention ? "invalid" : "ok",
      durationMs: 18_400,
      jobError: isAttention
        ? 'kernels/fp8_gemm.cu(214): error: identifier "warp_tile_m" is undefined'
        : undefined,
      stepResults: [
        {
          id: "build",
          kind: "build",
          outcome: isAttention ? "invalid" : "ok",
          exitCode: isAttention ? 2 : 0,
          durationMs: 4_300,
          error: isAttention
            ? 'kernels/fp8_gemm.cu(214): error: identifier "warp_tile_m" is undefined'
            : undefined,
        },
        {
          id: "g_throughput",
          kind: "goal",
          outcome: isAttention ? "skipped" : "invalid",
          exitCode: isAttention ? null : 1,
          durationMs: isAttention ? 0 : 12_900,
          metrics: isAttention ? undefined : { primary: 404.8, unit: "tflops" },
        },
      ],
      isFrontier: false,
      frontierStage: isAttention ? "build_fail" : "check_ok_partial_goals",
      targetGoalIds: ["g_throughput"],
    },
    {
      attemptId: "att_cuda_05",
      runId: "run_goal_cuda",
      laneId: "lane-0",
      commitRef: "7c19e04",
      parentId: "att_cuda_04",
      baseCommitRef: "5e10b22",
      summary: "Swizzle FP8 shared-memory staging buffer to remove bank conflicts",
      status: "judged",
      promoted: false,
      verdictOutcome: "hold",
      verdictSummary: "3/4 goals met (accuracy 0.00042 <= 0.001); throughput 389.4 TFLOP/s",
      createdAt: isoOffset(28),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 22_100,
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      targetGoalIds: ["g_accuracy", "g_throughput"],
      goalChecks: [
        { goalId: "g_compile", passed: true, command: "cmake --build build --target fp8_gemm" },
        { goalId: "g_unit", passed: true, command: "./build/tests/test_fp8_gemm" },
        {
          goalId: "g_accuracy",
          passed: true,
          command: "./build/tests/test_accuracy --json",
          metric: "max_rel_err",
          op: "<=",
          target: 0.001,
          actual: 0.00042,
        },
        {
          goalId: "g_throughput",
          passed: false,
          command: "./build/bench/bench_fp8 --json",
          metric: "tflops",
          op: ">=",
          target: 420,
          actual: 389.4,
        },
      ],
    },
  ];

  const hcAttempts: MockAttempt[] = [
    {
      attemptId: "att_hc_16",
      runId: "run_hc_matmul",
      laneId: "lane-0",
      commitRef: "d41e9a2",
      parentId: "att_hc_15",
      baseCommitRef: "b88c014",
      summary: "Tile 8x8 AVX/NEON microkernel with L1 prefetch",
      status: "judged",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 6.8,
      candidatePrimary: 6.12,
      metricDelta: 10.0,
      verdictSummary: "Improved time_ms 6.80 -> 6.12 (+10.0%, p=0.0012); guards passed",
      createdAt: isoOffset(12),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 14_200,
    },
    {
      attemptId: "att_hc_15",
      runId: "run_hc_matmul",
      laneId: "lane-0",
      commitRef: "b88c014",
      baseCommitRef: "910af21",
      summary: "Pack B-panel contiguous strides for cache-line alignment",
      status: "judged",
      promoted: true,
      verdictOutcome: "improve",
      baselinePrimary: 7.6,
      candidatePrimary: 6.8,
      metricDelta: 10.5,
      verdictSummary: "Improved time_ms 7.60 -> 6.80 (+10.5%)",
      createdAt: isoOffset(34),
      campaignRevision: 1,
      judgeEpoch: 1,
      jobOutcome: "ok",
      durationMs: 13_800,
    },
  ];

  const kbItems: MockKbItem[] = [
    {
      itemId: "101",
      collectionId: "col_cuda_port",
      runId: "run_goal_cuda",
      slot: "advisor:reviewer",
      kind: "lesson",
      path: "lessons/hopper/fp8-swizzle.md",
      version: 2,
      title: "Hopper FP8 shared-memory swizzle eliminates bank conflicts",
      content:
        "# FP8 Shared-Memory Swizzle\n\nUsing 128B swizzle layout (`SWIZZLE_128B`) cut shared-memory stall cycles by 34% on H100 while holding `max_rel_err <= 4.2e-4`.\n",
      authority: 1.2,
      updatedAt: isoOffset(22),
    },
    {
      itemId: "102",
      collectionId: "col_shared_general",
      runId: null,
      slot: "owner",
      kind: "note",
      path: "playbooks/cuda-profiling.md",
      version: 1,
      title: "CUDA kernel profiling checklist",
      content:
        "# CUDA Profiling Checklist\n\n1. Check register spills via `ptxas -v`.\n2. Measure L2 hit rate before tuning warp specialization.\n",
      authority: 1.5,
      updatedAt: isoOffset(240),
    },
    {
      itemId: "103",
      collectionId: "col_private_ops",
      runId: null,
      slot: "owner",
      kind: "note",
      path: "ops/agent-preferences.md",
      version: 1,
      title: "Operator agent triage preferences",
      content:
        "# Agent Triage Preferences\n\nPrivate vault accessible only via scoped `collectionIds` policy tokens; never mounted into campaign worker roles.\n",
      authority: 1.0,
      updatedAt: isoOffset(90),
    },
  ];

  const logs: LogEntry[] = [
    {
      id: "log_01",
      atMs: msOffset(6),
      seq: 10,
      source: "attempt_log",
      stream: "stderr",
      level: isAttention ? "error" : "warn",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_06",
      jobId: "job_cuda_09",
      stepId: isAttention ? "build" : "g_throughput",
      machineId: "m_gpu_a",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: isAttention ? "invalid" : "fail",
      message: isAttention
        ? 'kernels/fp8_gemm.cu(214): error: identifier "warp_tile_m" is undefined'
        : "bench_fp8: measured 404.8 TFLOP/s (target >= 420.0 TFLOP/s)",
    },
    {
      id: "log_02",
      atMs: msOffset(10),
      seq: 9,
      source: "attempt_log",
      stream: "stdout",
      level: "info",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_16",
      jobId: "job_hc_16",
      stepId: "run",
      machineId: "m_mac_01",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "improve",
      message: "bench: time_ms=6.120 max_abs_err=2.1e-7 (promoted champion)",
    },
    {
      id: "log_03",
      atMs: msOffset(13),
      seq: 8,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_06",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "claude-sonnet-4-6",
      providerId: "prov_anthropic",
      requestId: "llm_req_01",
      outcome: null,
      message: "POST /v1/messages 200 (2,410ms · 12,480 in / 1,890 out · $0.068)",
    },
    {
      id: "log_04",
      atMs: msOffset(17),
      seq: 7,
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_06",
      jobId: "job_cuda_09",
      stepId: "build",
      machineId: "m_gpu_a",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "invalid",
      message: "kernels/fp8_gemm.cu(184): error: register spill 24 bytes in epilogue warp_tile",
    },
    {
      id: "log_05",
      atMs: msOffset(21),
      seq: 6,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_res_attention",
      campaignId: "camp_res_attention",
      attemptId: null,
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "hyp-0",
      modelId: "gpt-5.2",
      providerId: "prov_openai",
      requestId: "llm_req_02",
      outcome: null,
      message: "POST /v1/responses 200 (3,180ms · 16,420 in / 2,680 out · $0.094)",
    },
    {
      id: "log_06",
      atMs: msOffset(26),
      seq: 5,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_16",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "claude-sonnet-4-6",
      providerId: "prov_anthropic",
      requestId: "llm_req_03",
      outcome: null,
      message: "POST /v1/messages 200 (1,420ms · 9,840 in / 1,360 out · $0.051)",
    },
    {
      id: "log_07",
      atMs: msOffset(32),
      seq: 4,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_05",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "claude-opus-4-6",
      providerId: "prov_anthropic",
      requestId: "llm_req_04",
      outcome: null,
      message: "POST /v1/messages 200 (2,890ms · 18,100 in / 2,120 out · $0.142)",
    },
    {
      id: "log_08",
      atMs: msOffset(39),
      seq: 3,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_15",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "qwen3-coder-32b",
      providerId: "prov_local",
      requestId: "llm_req_05",
      outcome: null,
      message: "POST /v1/chat/completions 200 (610ms · 5,620 in / 780 out · $0.000)",
    },
    {
      id: "log_09",
      atMs: msOffset(44),
      seq: 2,
      source: "domain_event",
      stream: "event",
      level: "info",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_05",
      jobId: null,
      stepId: null,
      machineId: "m_gpu_a",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "hold",
      message: "run.frontier_updated: frontier att_cuda_05 (3/4 goals met)",
    },
    {
      id: "log_10",
      atMs: msOffset(49),
      seq: 1,
      source: "prepare_log",
      stream: "stderr",
      level: "warn",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_15",
      jobId: "job_hc_15",
      stepId: "build",
      machineId: "m_gpu_b",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: null,
      message: "cc: vectorization hint ignored on fallback loop (-O3 -march=native)",
    },
  ];

  const llmRequests: MockLlmRequest[] = [
    {
      requestId: "llm_req_01",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_06",
      laneId: "lane-0",
      role: "worker",
      sessionId: "sess_cuda_lane0",
      turnId: "turn_04",
      providerId: "prov_anthropic",
      modelId: "claude-sonnet-4-6",
      apiShape: "anthropic_messages",
      purpose: "worker_turn",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: msOffset(13),
      ttftMs: 420,
      durationMs: 2_410,
      tokensIn: 12_480,
      tokensOut: 1_890,
      totalTokens: 14_370,
      cacheReadTokens: 8_200,
      cacheWriteTokens: 1_240,
      reasoningTokens: 0,
      costUsd: 0.068,
      stopReason: "tool_use",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 1_840,
      responseBytes: 920,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: {
        model: "claude-sonnet-4-6",
        messages: [
          { role: "user", content: "Inspect epilogue register usage in kernels/fp8_gemm.cu" },
        ],
      },
      responseBody: {
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Spotted 24-byte spill in epilogue; vectorizing STG.128 stores." },
        ],
      },
      retainedUntilMs: msOffset(-20_160),
    },
    {
      requestId: "llm_req_02",
      runId: "run_res_attention",
      campaignId: "camp_res_attention",
      attemptId: null,
      laneId: "hyp-0",
      role: "teacher",
      sessionId: "sess_res_hyp0",
      turnId: "turn_02",
      providerId: "prov_openai",
      modelId: "gpt-5.2",
      apiShape: "openai_responses",
      purpose: "teacher_synthesis",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: msOffset(21),
      ttftMs: 540,
      durationMs: 3_180,
      tokensIn: 16_420,
      tokensOut: 2_680,
      totalTokens: 19_100,
      cacheReadTokens: 9_800,
      cacheWriteTokens: 1_400,
      reasoningTokens: 620,
      costUsd: 0.094,
      stopReason: "end_turn",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 2_310,
      responseBytes: 1_480,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: {
        model: "gpt-5.2",
        messages: [
          {
            role: "user",
            content:
              "Compare 2-bit asymmetric key quantization with FP8 attention sinks across 128k context lengths.",
          },
        ],
      },
      responseBody: {
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: "Keeping 4-8 FP8 sink tokens holds perplexity drift <= 0.12 across Llama-3 and Qwen-3 128k evaluations.",
          },
        ],
      },
      retainedUntilMs: msOffset(-20_160),
    },
    {
      requestId: "llm_req_03",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_16",
      laneId: "lane-0",
      role: "worker",
      sessionId: "sess_hc_lane0",
      turnId: "turn_16",
      providerId: "prov_anthropic",
      modelId: "claude-sonnet-4-6",
      apiShape: "anthropic_messages",
      purpose: "worker_turn",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: msOffset(26),
      ttftMs: 310,
      durationMs: 1_420,
      tokensIn: 9_840,
      tokensOut: 1_360,
      totalTokens: 11_200,
      cacheReadTokens: 6_400,
      cacheWriteTokens: 820,
      reasoningTokens: 0,
      costUsd: 0.051,
      stopReason: "tool_use",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 1_520,
      responseBytes: 790,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: {
        model: "claude-sonnet-4-6",
        messages: [
          {
            role: "user",
            content: "Unroll 8x8 AVX/NEON micro-kernel in src/matmul.c and add L1 prefetch.",
          },
        ],
      },
      responseBody: {
        stop_reason: "tool_use",
        content: [
          {
            type: "text",
            text: "Added __builtin_prefetch(B + 64, 0, 3) inside gemm_tile; reduced time_ms from 6.80 to 6.12.",
          },
        ],
      },
      retainedUntilMs: msOffset(-20_160),
    },
    {
      requestId: "llm_req_04",
      runId: "run_goal_cuda",
      campaignId: "camp_goal_cuda",
      attemptId: "att_cuda_05",
      laneId: "lane-0",
      role: "reviewer",
      sessionId: "sess_cuda_review",
      turnId: "turn_01",
      providerId: "prov_anthropic",
      modelId: "claude-opus-4-6",
      apiShape: "anthropic_messages",
      purpose: "reviewer_check",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: msOffset(32),
      ttftMs: 610,
      durationMs: 2_890,
      tokensIn: 18_100,
      tokensOut: 2_120,
      totalTokens: 20_220,
      cacheReadTokens: 11_200,
      cacheWriteTokens: 960,
      reasoningTokens: 480,
      costUsd: 0.142,
      stopReason: "end_turn",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 2_760,
      responseBytes: 1_340,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: {
        model: "claude-opus-4-6",
        messages: [
          {
            role: "user",
            content:
              "Review SWIZZLE_128B shared-memory layout diff on att_cuda_05 for bank conflicts.",
          },
        ],
      },
      responseBody: {
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: "Confirmed 128B swizzle removes bank conflicts and preserves max_rel_err <= 4.2e-4.",
          },
        ],
      },
      retainedUntilMs: msOffset(-20_160),
    },
    {
      requestId: "llm_req_05",
      runId: "run_hc_matmul",
      campaignId: "camp_hc_matmul",
      attemptId: "att_hc_15",
      laneId: "lane-0",
      role: "auditor",
      sessionId: "sess_hc_audit",
      turnId: "turn_01",
      providerId: "prov_local",
      modelId: "qwen3-coder-32b",
      apiShape: "openai_chat",
      purpose: "auditor_check",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: msOffset(39),
      ttftMs: 145,
      durationMs: 610,
      tokensIn: 5_620,
      tokensOut: 780,
      totalTokens: 6_400,
      cacheReadTokens: 2_100,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      stopReason: "stop",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 980,
      responseBytes: 510,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: {
        model: "qwen3-coder-32b",
        messages: [
          {
            role: "user",
            content: "Audit att_hc_15 diff against editable_paths and benchmark harness integrity.",
          },
        ],
      },
      responseBody: {
        stop_reason: "stop",
        content: [
          {
            type: "text",
            text: "Checked diff against editable_paths (src/matmul.c only) and benchmark harness integrity — clean.",
          },
        ],
      },
      retainedUntilMs: msOffset(-20_160),
    },
  ];

  return {
    scenario,
    version: "1.0.0-alpha.0",
    owner,
    campaigns: [
      {
        campaignId: "camp_goal_cuda",
        name: "cuda-kernel-port",
        mode: "goal",
        repoUrl: "https://github.com/thermite-examples/cuda-kernel-port",
        yaml: MOCK_CUDA_GOAL_YAML,
        createdAt: isoOffset(200),
      },
      {
        campaignId: "camp_hc_matmul",
        name: "matmul-cpu",
        mode: "hill_climb",
        repoUrl: "https://github.com/thermite-examples/matmul-cpu",
        yaml: MOCK_MATMUL_YAML,
        createdAt: isoOffset(340),
      },
      {
        campaignId: "camp_res_attention",
        name: "kv-cache-quant-survey",
        mode: "research",
        repoUrl: null,
        yaml: MOCK_RESEARCH_YAML,
        createdAt: isoOffset(130),
      },
    ],
    campaignDrafts: [
      {
        draftId: "draft_matmul_cpu_pin",
        name: "matmul-cpu-pinned",
        mode: "hill_climb",
        entry: "guided",
        templateId: "matmul-cpu",
        blankMode: null,
        repoUrl: "https://github.com/thermite-examples/matmul-cpu",
        device: "cpu",
        gitCredentialId: null,
        guidedSessionId: "sess_setup_matmul_01",
        guidedScopeId: "campaign_setup:matmul-cpu-pinned",
        dryRunValid: true,
        summaryNote: "4-core Worker (0,2,4,6) + 2-core Judge (8,10) · 1 thr/core",
        status: "draft",
        launchedRunId: null,
        createdAt: isoOffset(45),
        updatedAt: isoOffset(4),
        yaml: MOCK_MATMUL_YAML,
        structuredState: {
          rawYamlMode: false,
          device: "cpu",
          step: "guided",
        },
        lastDryRun: null,
      },
      {
        draftId: "draft_llvm_goal",
        name: "llvm-loop-vectorizer",
        mode: "goal",
        entry: "manual",
        templateId: "llvm-pass-goal",
        blankMode: null,
        repoUrl: null,
        device: "cpu",
        gitCredentialId: null,
        guidedSessionId: null,
        guidedScopeId: null,
        dryRunValid: null,
        summaryNote: "Manual draft · 2 goal milestones",
        status: "draft",
        launchedRunId: null,
        createdAt: isoOffset(180),
        updatedAt: isoOffset(52),
        yaml: MOCK_MATMUL_YAML.replace("name: matmul-cpu", "name: llvm-loop-vectorizer"),
        structuredState: {
          rawYamlMode: false,
          device: "cpu",
          step: "manual",
        },
        lastDryRun: null,
      },
    ],
    runs: {
      run_goal_cuda: goalRun,
      run_hc_matmul: hcRun,
      run_res_attention: researchRun,
    },
    runYaml: {
      run_goal_cuda: MOCK_CUDA_GOAL_YAML,
      run_hc_matmul: MOCK_MATMUL_YAML,
      run_res_attention: MOCK_RESEARCH_YAML,
    },
    attemptsByRun: {
      run_goal_cuda: cudaAttempts,
      run_hc_matmul: hcAttempts,
      run_res_attention: [],
    },
    diffsByAttempt: {
      att_cuda_06: {
        attemptId: "att_cuda_06",
        runId: "run_goal_cuda",
        commitRef: "a82f4e1",
        parentRef: "7c19e04",
        parentCommitRef: "7c19e04",
        files: ["kernels/fp8_gemm.cu"],
        diffText:
          "diff --git a/kernels/fp8_gemm.cu b/kernels/fp8_gemm.cu\n--- a/kernels/fp8_gemm.cu\n+++ b/kernels/fp8_gemm.cu\n@@ -208,6 +208,9 @@ __global__ void fp8_gemm_epilogue(half* out, const float* acc) {\n-  out[idx] = __float2half(acc[idx]);\n+  // Vectorized 128-bit epilogue store\n+  float4 v = reinterpret_cast<const float4*>(acc)[idx >> 2];\n+  reinterpret_cast<uint2*>(out)[idx >> 2] = pack_half4(v);\n }\n",
      },
      att_cuda_05: {
        attemptId: "att_cuda_05",
        runId: "run_goal_cuda",
        commitRef: "7c19e04",
        parentRef: "5e10b22",
        parentCommitRef: "5e10b22",
        files: ["kernels/fp8_gemm.cu", "include/swizzle.cuh"],
        diffText:
          "diff --git a/include/swizzle.cuh b/include/swizzle.cuh\n--- a/include/swizzle.cuh\n+++ b/include/swizzle.cuh\n@@ -14,3 +14,4 @@\n-constexpr int kSwizzleBits = 0;\n+constexpr int kSwizzleBits = 3; // SWIZZLE_128B\n",
      },
      att_hc_16: {
        attemptId: "att_hc_16",
        runId: "run_hc_matmul",
        commitRef: "d41e9a2",
        parentRef: "b88c014",
        parentCommitRef: "b88c014",
        files: ["src/matmul.c"],
        diffText:
          "diff --git a/src/matmul.c b/src/matmul.c\n--- a/src/matmul.c\n+++ b/src/matmul.c\n@@ -42,4 +42,6 @@ void gemm_tile(const float* A, const float* B, float* C) {\n+  __builtin_prefetch(B + 64, 0, 3);\n   for (int k = 0; k < 8; ++k) fma_panel(A, B, C, k);\n }\n",
      },
    },
    ideasByRun: {
      run_goal_cuda: [
        {
          ideaId: "idea:run_goal_cuda:1",
          runId: "run_goal_cuda",
          title: "Fuse FP8 scale multiply into warp-specialized epilogue",
          body: "Removes intermediate shared-memory round-trip costing ~31 TFLOP/s.",
          priority: "high",
          score: 88,
          status: "queued",
          dedupeKey: "fuse-fp8-scale-epilogue",
          provenance: { producerKind: "teacher", producerId: "teacher:run_goal_cuda" },
          endorsedBy: ["teacher", "reviewer"],
          endorsements: 2,
          enqueuedAt: msOffset(40),
          releaseRetries: 0,
          updatedAt: msOffset(20),
          payload: {
            mode: "goal",
            targetGoalIds: ["g_throughput"],
            filesHint: ["kernels/fp8_gemm.cu"],
          },
        },
        {
          ideaId: "idea:run_goal_cuda:2",
          runId: "run_goal_cuda",
          title: "Cut epilogue register count under 128 via __launch_bounds__(256, 2)",
          priority: "normal",
          score: 64,
          status: "queued",
          dedupeKey: "launch-bounds-256-2",
          provenance: { producerKind: "worker", producerId: "worker:lane-0" },
          endorsedBy: ["worker"],
          endorsements: 1,
          enqueuedAt: msOffset(18),
          releaseRetries: 0,
          updatedAt: msOffset(18),
          payload: { mode: "goal", targetGoalIds: ["g_throughput"] },
        },
      ],
      run_hc_matmul: [
        {
          ideaId: "idea:run_hc_matmul:1",
          runId: "run_hc_matmul",
          title: "Unroll K-loop by 4 with software pipelining",
          priority: "high",
          score: 82,
          status: "queued",
          dedupeKey: "unroll-k-loop-4",
          provenance: { producerKind: "teacher", producerId: "teacher:run_hc_matmul" },
          endorsedBy: ["teacher"],
          endorsements: 1,
          enqueuedAt: msOffset(25),
          releaseRetries: 0,
          updatedAt: msOffset(25),
          payload: {
            mode: "hill_climb",
            hypothesis: "Reduce loop overhead by 6%",
            expectedDirection: "min",
          },
        },
      ],
      run_res_attention: [],
    },
    needs: [
      {
        needId: "need_audit_01",
        runId: "run_goal_cuda",
        kind: "audit_hold",
        summary:
          "Auditor flagged relaxed tolerance comment near accuracy check on att_cuda_05; verify before promoting.",
        status: "open",
      },
      {
        needId: "need_res_q_01",
        runId: "run_res_attention",
        kind: "research_question_proposal",
        summary:
          "Add follow-up question on KV cache eviction combined with 2-bit key quantization?",
        status: "open",
        questionProposal: {
          id: "q_eviction_combo",
          text: "Does combining H2O token eviction with 2-bit asymmetric key quantization compound recall loss?",
          kind: "hypothesis",
          targetGrade: "thorough",
        },
      },
    ],
    machines: buildMachines(isAttention, isoOffset),
    kbCollections: [
      {
        collectionId: "col_cuda_port",
        name: "cuda-kernel-port",
        kind: "campaign",
        campaignId: "camp_goal_cuda",
        description: "Campaign knowledge for cuda-kernel-port.",
        itemCount: 1,
        updatedAt: isoOffset(22),
      },
      {
        collectionId: "col_shared_general",
        name: "General Playbooks",
        kind: "shared",
        description: "Reusable engineering playbooks auto-granted to new campaigns.",
        autoGrantNewCampaigns: true,
        itemCount: 1,
        updatedAt: isoOffset(240),
      },
      {
        collectionId: "col_private_ops",
        name: "Agent Memory Vault",
        kind: "private",
        description: "Private operator-agent memory (never attached to campaign workers).",
        itemCount: 1,
        updatedAt: isoOffset(90),
      },
    ],
    kbItems,
    kbGrants: [
      {
        granteeCollection: "col_cuda_port",
        targetCollection: "col_shared_general",
        grantedBy: "owner",
        grantedAt: isoOffset(180),
      },
    ],
    grants: [
      {
        id: "gr_ops_agent",
        label: "ops-delegate",
        principalKind: "delegated_agent",
        capabilities: ["runs:*", "compute:read", "kb:read", "kb:write", "settings:read"],
        scope: { campaignIds: ["camp_goal_cuda"], collectionIds: ["col_private_ops"] },
        grantedBy: "owner",
      },
      {
        id: "gr_ci_reader",
        label: "ci-readonly",
        principalKind: "ci_token",
        capabilities: ["runs:read", "compute:read"],
        grantedBy: "owner",
      },
    ],
    providers: [
      {
        id: "prov_anthropic",
        kind: "anthropic",
        name: "Anthropic",
        authKind: "api_key",
        apiShape: "anthropic_messages",
        baseUrl: "https://api.anthropic.com",
        defaultModel: "claude-sonnet-4-6",
        modelIds: ["claude-opus-4-6", "claude-sonnet-4-6"],
        enabled: true,
        isDefault: true,
        hasSecret: true,
        createdAt: isoOffset(4_320),
        updatedAt: isoOffset(120),
      },
      {
        id: "prov_openai",
        kind: "openai",
        name: "OpenAI",
        authKind: "api_key",
        apiShape: "openai_responses",
        baseUrl: "https://api.openai.com/v1",
        defaultModel: "gpt-5.2",
        modelIds: ["gpt-5.2", "gpt-5.2-mini", "o4-mini"],
        enabled: true,
        isDefault: false,
        hasSecret: true,
        createdAt: isoOffset(4_320),
        updatedAt: isoOffset(120),
      },
      {
        id: "prov_local",
        kind: "llamacpp",
        name: "llama.cpp (Local)",
        authKind: "none",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:8080/v1",
        defaultModel: "qwen3-coder-32b",
        modelIds: ["qwen3-coder-32b", "deepseek-r1-distill-32b"],
        enabled: true,
        isDefault: false,
        hasSecret: false,
        createdAt: isoOffset(1_440),
        updatedAt: isoOffset(60),
      },
    ],
    providerCatalog: defaultProviderCatalog(),
    gitCredentials: [
      {
        id: "gcred_gh_pat",
        name: "GitHub Examples PAT",
        kind: "https_pat",
        forge: "github",
        host: "github.com",
        pathPrefix: "thermite-examples/",
        username: "x-access-token",
        sshPublicKey: null,
        fingerprint: null,
        knownHosts: null,
        apiBase: null,
        isDefault: true,
        hasSecret: true,
        createdAt: isoOffset(2_880),
        updatedAt: isoOffset(60),
      },
      {
        id: "gcred_deploy_ssh",
        name: "Kernel Repo Deploy Key",
        kind: "ssh_key",
        forge: "github",
        host: "github.com",
        pathPrefix: null,
        username: null,
        sshPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockupSyntheticPublicKeyOnly000000000000 thermite@mockup",
        fingerprint: "SHA256:MockupSyntheticFingerprint00000000000000000",
        knownHosts: null,
        apiBase: null,
        isDefault: false,
        hasSecret: true,
        createdAt: isoOffset(1_440),
        updatedAt: isoOffset(60),
      },
    ],
    plugins,
    availablePlugins: available,
    events: [
      {
        seq: 103,
        at: msOffset(9),
        type: isAttention ? "attempt.aborted" : "attempt.judged",
        runId: "run_goal_cuda",
        machineId: "m_gpu_a",
        payload: { attemptId: "att_cuda_06", outcome: isAttention ? "invalid" : "fail" },
      },
      {
        seq: 102,
        at: msOffset(12),
        type: "attempt.promoted",
        runId: "run_hc_matmul",
        machineId: "m_mac_01",
        payload: { attemptId: "att_hc_16", metric: 6.12 },
      },
      {
        seq: 101,
        at: msOffset(28),
        type: "run.frontier_updated",
        runId: "run_goal_cuda",
        machineId: "m_gpu_a",
        payload: { frontierAttemptId: "att_cuda_05", frontierGeneration: 3 },
      },
    ],
    logs,
    llmRequests,
    explorerViews: [
      {
        id: "builtin-errors-warnings",
        name: "Errors & warnings",
        description: "Error and warning entries across all sources.",
        builtin: true,
        scopeRunIds: null,
        scopeCampaignIds: null,
        querySpec: { q: "level:error,warn" },
        createdBy: "system",
        createdAt: isoOffset(120),
        updatedAt: isoOffset(120),
      },
      {
        id: "builtin-llm-requests",
        name: "LLM requests & spend",
        description: "All LLM request/response records with token and latency telemetry.",
        builtin: true,
        scopeRunIds: null,
        scopeCampaignIds: null,
        querySpec: { sources: ["llm_request"] },
        createdBy: "system",
        createdAt: isoOffset(120),
        updatedAt: isoOffset(120),
      },
      {
        id: "view_cuda_stderr",
        name: "CUDA worker stderr",
        description: "Stderr lines emitted during CUDA kernel port attempts.",
        builtin: false,
        scopeRunIds: ["run_goal_cuda"],
        scopeCampaignIds: null,
        querySpec: { streams: ["stderr"], runId: "run_goal_cuda" },
        createdBy: "owner",
        createdAt: isoOffset(30),
        updatedAt: isoOffset(30),
      },
    ],
    settings: defaultSettings(),
    thermyConfig: {
      effort: "medium",
      instructions: "",
      dailySpendCapUsd: null,
      soulOverride: null,
      idleCompactMinutes: 30,
      idleCompactTokens: 30_000,
      autoBriefInbox: true,
      autoBriefHome: true,
      autoBriefEffort: "low",
      autoBriefKinds: [],
    },
    nextSeq: 200,
  };
}
