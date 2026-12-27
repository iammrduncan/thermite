import * as Chat from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArrowUpIcon,
  FileCodeIcon,
  FolderGit2Icon,
  ServerIcon,
  TerminalIcon,
} from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import type * as Api from "../app/api.ts";
import type {
  CampaignDraftDetail,
  CampaignDraftSaveInput,
  CampaignDraftSummary,
} from "../app/campaign-drafts.ts";
import {
  type CpuPinningFields,
  type CpuTopology,
  type ExtendedResourcePoolEntry,
  setCpuPoolPinOverlay,
  setCpuTopologyOverlay,
} from "../app/cpu-topology.ts";
import {
  type PluginGuidedCampaignContext,
  registerSlot,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import { Thermy } from "../brand/thermy.tsx";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

// =============================================================================
// Phase Toggle & Fixture Store (100% public-safe lab fixtures)
// =============================================================================

type DraftsToggle = "active" | "empty";
type PinningToggle = "clean" | "overlap" | "unpinned" | "legacy";
type SurfaceStyleToggle = "cozy" | "glass" | "crisp";

interface ToggleState {
  readonly draftsState: DraftsToggle;
  readonly pinningState: PinningToggle;
  readonly surfaceStyle: SurfaceStyleToggle;
}

let toggleState: ToggleState = {
  draftsState: "active",
  pinningState: "clean",
  surfaceStyle: "cozy",
};

const listeners = new Set<() => void>();
function emitStore() {
  for (const fn of listeners) fn();
}

// Public-safe hybrid desktop/workstation CPU fixture (8 P-cores / 16 threads + 12 E-cores = 28 logical CPUs)
function buildHybridCpuTopology(cpusetEnforceable: boolean): CpuTopology {
  return {
    physicalCores: 20,
    logicalCpus: 28,
    smtEnabled: true,
    hybrid: true,
    numaNodes: 1,
    cpusetEnforceable,
    cpusetMethod: cpusetEnforceable ? "cgroup_cpuset" : "none",
    ...(cpusetEnforceable
      ? {}
      : {
          cpusetDetail:
            "cgroup v2 cpuset controller not delegated (enable systemd Delegate=yes on rootless podman)",
        }),
    groups: [
      {
        kind: "p_core",
        label: "P-cores",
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
      {
        kind: "e_core",
        label: "E-cores",
        physicalCores: 12,
        logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
        primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
      },
    ],
  };
}

function buildHybridMachine(pinning: PinningToggle): Api.MachineSummary {
  const topo = pinning === "legacy" ? buildHybridCpuTopology(false) : buildHybridCpuTopology(true);
  return {
    machineId: "m_cpu_bench",
    name: "cpu-bench-01",
    status: "online",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    wallPassed: true,
    runnerVersion: "1.0.0-alpha.3",
    transport: "Direct",
    lastHeartbeatAt: new Date(Date.now() - 8_000).toISOString(),
    runtimeCapabilities: {
      containerEngine: "podman",
      cdiReady: false,
      allowDockerfileBuild: true,
      imagePolicyMode: "any",
      cacheUsedBytes: 1_280_000_000,
      cacheLimitBytes: 42_949_672_960,
    },
    devices: [
      {
        id: "cpu-0",
        kind: "cpu",
        name: "Hybrid x86-64 Processor (28 cores)",
        cpuCores: 28,
        memoryBytes: 32_856_498_176,
        capabilities: ["cpu", "x64"],
        ...(pinning === "legacy" ? { cpuTopology: topo } : { cpuTopology: topo }),
      } as Api.DeviceInfo,
    ],
    activeJobs: [],
    artifacts: [],
  };
}

function buildPoolsForPinningState(pinning: PinningToggle): readonly ExtendedResourcePoolEntry[] {
  if (pinning === "overlap") {
    return [
      {
        poolId: "worker-cpu-bench-01",
        role: "worker",
        machineId: "m_cpu_bench",
        gpuShare: 0,
        cpuCores: 4,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "0,2,4,6",
        memoryMb: 12288,
      },
      {
        poolId: "judge-cpu-bench-01",
        role: "judge",
        machineId: "m_cpu_bench",
        gpuShare: 0,
        cpuCores: 2,
        cpuCoreClass: "p_core",
        cpuSmtPolicy: "one_thread_per_core",
        cpuSet: "6,8",
        memoryMb: 8192,
      },
    ];
  }
  if (pinning === "unpinned") {
    return [
      {
        poolId: "shared-cpu-bench-01",
        role: "shared",
        machineId: "m_cpu_bench",
        gpuShare: 0,
        cpuCores: 14,
        memoryMb: 16384,
      },
    ];
  }
  return [
    {
      poolId: "worker-cpu-bench-01",
      role: "worker",
      machineId: "m_cpu_bench",
      gpuShare: 0,
      cpuCores: 4,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
      cpuSet: "0,2,4,6",
      memoryMb: 12288,
    },
    {
      poolId: "judge-cpu-bench-01",
      role: "judge",
      machineId: "m_cpu_bench",
      gpuShare: 0,
      cpuCores: 2,
      cpuCoreClass: "p_core",
      cpuSmtPolicy: "one_thread_per_core",
      cpuSet: "8,10",
      memoryMb: 8192,
    },
  ];
}

function buildMicroGptDraftYaml(pinning: PinningToggle): string {
  const pools = buildPoolsForPinningState(pinning);
  const poolLines = pools.map((p) => {
    const parts = [
      `poolId: ${p.poolId}`,
      `role: ${typeof p.role === "string" ? p.role : `{ laneId: ${p.role.laneId} }`}`,
      `machineId: ${p.machineId}`,
      `gpuShare: 0`,
      ...(p.cpuCores ? [`cpuCores: ${p.cpuCores}`] : []),
      ...(p.cpuCoreClass && p.cpuCoreClass !== "any" ? [`cpuCoreClass: ${p.cpuCoreClass}`] : []),
      ...(p.cpuSmtPolicy ? [`cpuSmtPolicy: ${p.cpuSmtPolicy}`] : []),
      ...(p.cpuSet ? [`cpuSet: "${p.cpuSet}"`] : []),
      ...(p.memoryMb ? [`memoryMb: ${p.memoryMb}`] : []),
    ];
    return `    - { ${parts.join(", ")} }`;
  });
  return `name: microgpt-c23-opt
mode: hill_climb
device: cpu
repo: https://github.com/thermite-examples/microgpt-c23-seed
objective: Minimize single-core training wall-time per step on microGPT C23 while keeping deterministic loss parity and zero sanitizer defects.
editable_paths: [src/train.c, src/matmul.c, src/adam.c]
build: gcc -O3 -std=c23 -march=native -fno-fast-math src/train.c -lm -o build/microgpt
check: ./scripts/verify_parity.sh
run: ./scripts/bench_step.sh --json
score: { metric: step_ms, direction: min, maxBlocks: 6 }
guards:
  - { metric: max_abs_loss_diff, op: "<=", value: 1e-5 }
git: { onChampion: push, branch: thermite/microgpt-c23 }
resources:
  pools:
${poolLines.join("\n")}
  machines:
    - { machineId: m_cpu_bench, cpuCores: 6, memoryMb: 20480 }
parallelism:
  workerLanes: 2
  judgeConcurrency: 1
  experimentDemand: { cpuCores: 2, memoryMb: 4096 }
live: true
`;
}

function buildCoreValidRunHcYaml(pinning: PinningToggle): string {
  const pools = buildPoolsForPinningState(pinning);
  const poolLines = pools.map((p) => {
    const parts = [
      `poolId: ${p.poolId}`,
      `role: ${typeof p.role === "string" ? p.role : `{ laneId: ${p.role.laneId} }`}`,
      `machineId: ${p.machineId}`,
      `gpuShare: 0`,
      ...(p.cpuCores ? [`cpuCores: ${p.cpuCores}`] : []),
      ...(p.memoryMb ? [`memoryMb: ${p.memoryMb}`] : []),
    ];
    return `    - { ${parts.join(", ")} }`;
  });
  return `name: matmul-cpu
mode: hill_climb
device: cpu
repo: https://github.com/thermite-examples/matmul-cpu
editable_paths: [src/matmul.c]
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench
score: { metric: time_ms, direction: min, min_effect: 0.02 }
guards:
  - { metric: max_abs_err, op: "<=", value: 1e-5 }
resources:
  pools:
${poolLines.join("\n")}
  machines:
    - { machineId: m_cpu_bench, cpuCores: 6, memoryMb: 20480 }
parallelism:
  workerLanes: 2
  judgeConcurrency: 1
  experimentDemand: { cpuCores: 2, memoryMb: 4096 }
live: true
`;
}

const POSTGRES_DRAFT_YAML = `name: postgres-query-opt
mode: goal
device: cpu
repo: https://github.com/thermite-examples/pg-analytics-bench
objective: Optimize aggregation query plans and indexing so all analytical queries pass exact-result parity and meet p95 latency targets.
editable_paths: [sql/**, migrations/**]
check: ./scripts/check_results.sh
goals:
  - { id: g_parity, run: ./scripts/check_results.sh }
  - { id: g_p95, run: ./scripts/bench_p95.sh --json, metric: p95_ms, op: "<=", value: 120 }
git: { onChampion: pr }
live: true
`;

let draftsStore: CampaignDraftDetail[] = [];

function seedDraftsStore(pinning: PinningToggle) {
  const now = Date.now();
  const pools = buildPoolsForPinningState(pinning);
  const yaml = buildMicroGptDraftYaml(pinning);
  draftsStore = [
    {
      draftId: "draft_microgpt_cpu",
      name: "microgpt-c23-opt",
      mode: "hill_climb",
      entry: "guided",
      templateId: null,
      blankMode: null,
      repoUrl: "https://github.com/thermite-examples/microgpt-c23-seed",
      device: "cpu",
      gitCredentialId: null,
      guidedSessionId: "sess_setup_microgpt_01",
      guidedScopeId: "campaign_setup:microgpt-c23-opt",
      dryRunValid: pinning === "clean",
      summaryNote:
        pinning === "clean"
          ? "4P Worker (0,2,4,6) + 2P Judge (8,10) · 1 thr/core"
          : pinning === "overlap"
            ? "Core 6 overlaps between Worker and Judge pools"
            : pinning === "unpinned"
              ? "Hybrid CPU unpinned — Judge may migrate to E-cores"
              : "Runner lacks cgroup cpuset delegation",
      status: "draft",
      launchedRunId: null,
      createdAt: new Date(now - 24 * 60_000).toISOString(),
      updatedAt: new Date(now - 2 * 60_000).toISOString(),
      yaml,
      structuredState: {
        rawYamlMode: false,
        device: "cpu",
        allocation: {
          pools,
          machines: [{ machineId: "m_cpu_bench", cpuCores: 6, memoryMb: 20480 }],
        },
        parallelism: {
          workerLanes: 2,
          judgeConcurrency: 1,
          experimentDemand: { cpuCores: 2, memoryMb: 4096 },
        },
        gitAuthChoice: "auto",
        step: "guided",
      },
      lastDryRun: {
        valid: pinning === "clean" || pinning === "unpinned",
        mode: "hill_climb",
        planSummary: "Matched 1 online cpu machine (cpu-bench-01 · 8P + 12E).",
        matchedMachines: ["cpu-bench-01"],
        warnings:
          pinning === "unpinned"
            ? [
                "cpu-bench-01 has hybrid P-cores + E-cores and an unpinned Hill-Climb Judge pool. Pin Judge to P-cores (1 thread/core) for repeatable timing.",
              ]
            : [],
        errors:
          pinning === "overlap"
            ? [
                'CPU core overlap on cpu-bench-01: "worker-cpu-bench-01" and "judge-cpu-bench-01" both claim logical CPU(s) 6.',
              ]
            : pinning === "legacy"
              ? [
                  "cpu-bench-01 (judge-cpu-bench-01): runner reports cpuset unavailable — cannot enforce hard CPU core pinning.",
                ]
              : [],
        modeRequirements: {
          devicePolicy: "required",
          wallPolicy: "required",
          supportsRuntimeConfig: true,
          supportsBootstrapRuntime: true,
        },
        readiness: { ready: pinning === "clean" || pinning === "unpinned", issues: [] },
        modelCheck: {
          ok: true,
          source: "workspace_default",
          providerId: "anthropic",
          providerKind: "anthropic",
          providerName: "Anthropic",
          modelId: "claude-sonnet-4-6",
          summary: "Anthropic · claude-sonnet-4-6 ready",
        },
      },
    },
    {
      draftId: "draft_pg_query_goal",
      name: "postgres-query-opt",
      mode: "goal",
      entry: "manual",
      templateId: "postgres-query-opt",
      blankMode: null,
      repoUrl: "https://github.com/thermite-examples/pg-analytics-bench",
      device: "cpu",
      gitCredentialId: null,
      guidedSessionId: null,
      guidedScopeId: null,
      dryRunValid: true,
      summaryNote: "2 goal milestones · Manual editor",
      status: "draft",
      launchedRunId: null,
      createdAt: new Date(now - 3 * 3600_000).toISOString(),
      updatedAt: new Date(now - 42 * 60_000).toISOString(),
      yaml: POSTGRES_DRAFT_YAML,
      structuredState: {
        rawYamlMode: false,
        device: "cpu",
        allocation: {
          machines: [{ machineId: "m_cpu_bench", cpuCores: 8, memoryMb: 12288 }],
        },
        gitAuthChoice: "auto",
        step: "manual",
      },
      lastDryRun: null,
    },
  ];
}

seedDraftsStore("clean");

const GUIDED_TOOL_LABELS: Readonly<Record<string, Chat.ToolLabelSpec>> = {
  thermite_campaigns_inspect_repo: {
    icon: FolderGit2Icon,
    doing: "Inspecting repository",
    done: "Inspected repository",
    failed: "Could not inspect repository",
    gist: (i) => i?.repoUrl,
  },
  thermite_machines_list: {
    icon: ServerIcon,
    doing: "Checking CPU topology & online runners",
    done: "Probed cpu-bench-01 (8P + 12E · cgroup cpuset)",
    failed: "Could not check machines",
  },
  thermite_campaign_draft_update: {
    icon: FileCodeIcon,
    doing: "Updating live draft",
    done: "Updated live draft & saved",
    failed: "Draft update rejected",
    gist: (i) => i?.name,
  },
  thermite_campaigns_dry_run: {
    icon: TerminalIcon,
    doing: "Running preflight dry-run",
    done: "Verified preflight dry-run",
    failed: "Preflight dry-run failed",
  },
};

const SEEDED_RESUMED_TURNS: readonly {
  readonly id: string;
  readonly userText: string;
  readonly steps: readonly Chat.TraceStep[];
  readonly reply: string;
}[] = [
  {
    id: "turn_1",
    userText:
      "Design a single-core C23 Hill-Climb campaign for microgpt-c23-seed on cpu-bench-01. Keep Worker and Judge strictly isolated on P-cores with SMT siblings idle.",
    steps: [
      {
        id: "s1",
        kind: "tool",
        tool: "thermite_machines_list",
        status: "done",
        input: { device: "cpu" },
      },
      {
        id: "s2",
        kind: "tool",
        tool: "thermite_campaigns_inspect_repo",
        status: "done",
        input: { repoUrl: "https://github.com/thermite-examples/microgpt-c23-seed" },
      },
      {
        id: "s3",
        kind: "tool",
        tool: "thermite_campaign_draft_update",
        status: "done",
        input: { name: "microgpt-c23-opt" },
      },
      {
        id: "s4",
        kind: "tool",
        tool: "thermite_campaigns_dry_run",
        status: "done",
        input: { mode: "hill_climb" },
      },
    ],
    reply:
      "Inspected `microgpt-c23-seed` and probed `cpu-bench-01` (8 P-cores + 12 E-cores · 28 threads, `cgroup cpuset` enforced).\n\nI drafted **microgpt-c23-opt** with two disjoint P-core pools (`1 thread/core` so SMT siblings stay idle):\n\n- **Worker pool** (`worker-cpu-bench-01`): 4 P-cores (`--cpuset-cpus 0,2,4,6`) → 2 concurrent worker slots (2 cores/slot)\n- **Judge pool** (`judge-cpu-bench-01`): 2 dedicated P-cores (`--cpuset-cpus 8,10`) → 1 clean-room verifier slot\n\nThis draft is auto-saved — you can close this page, tweak the core sets in **Edit manually**, or launch whenever you're ready.",
  },
];

function renderInlineFormattedText(text: string) {
  const paragraphs = text.split("\n\n");
  return (
    <div className="flex flex-col gap-2 text-xs leading-relaxed text-foreground">
      {paragraphs.map((para, pIdx) => {
        const lines = para.split("\n");
        const isList = lines.every((l) => l.startsWith("- "));
        const renderTokens = (line: string) =>
          line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((seg, idx) => {
            if (seg.startsWith("**") && seg.endsWith("**")) {
              return (
                <strong key={idx} className="font-semibold text-foreground">
                  {seg.slice(2, -2)}
                </strong>
              );
            }
            if (seg.startsWith("`") && seg.endsWith("`")) {
              return (
                <code
                  key={idx}
                  className="rounded-sm border border-border bg-sidebar px-1 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {seg.slice(1, -1)}
                </code>
              );
            }
            return <span key={idx}>{seg}</span>;
          });
        if (isList) {
          return (
            <ul key={pIdx} className="flex list-disc flex-col gap-1 pl-4 text-soft">
              {lines.map((l, lIdx) => (
                <li key={lIdx}>{renderTokens(l.slice(2))}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={pIdx} className="text-soft">
            {renderTokens(para)}
          </p>
        );
      })}
    </div>
  );
}

// =============================================================================
// Mock Guided Studio Slot & Workbench Resume Header
// =============================================================================

function MockGuidedResumedPane({ ctx }: { ctx: PluginGuidedCampaignContext }) {
  const [composer, setComposer] = useState("");
  const [extraTurns, setExtraTurns] = useState<
    Array<{ id: string; userText: string; reply: string; steps: readonly Chat.TraceStep[] }>
  >([]);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const isResumed = Boolean(ctx.draftId === "draft_microgpt_cpu" || ctx.guidedSessionId);
  const allTurns = isResumed ? [...SEEDED_RESUMED_TURNS, ...extraTurns] : extraTurns;

  const sendMessage = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setComposer("");
    ctx.onBindGuidedSession?.({
      sessionId: ctx.guidedSessionId || "sess_setup_microgpt_01",
      scopeId: ctx.guidedScopeId || "campaign_setup:microgpt-c23-opt",
    });
    const nextYaml = ctx.draftYaml.includes('cpuSet: "8,10"')
      ? ctx.draftYaml.replace('cpuSet: "8,10"', 'cpuSet: "8,10,12,14"').replace("cpuCores: 2", "cpuCores: 4")
      : ctx.draftYaml;
    if (/4 p-core|more.*judge|expand.*judge/i.test(trimmed)) {
      ctx.onApplyDraftPatch({
        yaml: nextYaml,
        name: ctx.draftName || "microgpt-c23-opt",
        summary: "Expanded Judge pool to 4 P-cores (8,10,12,14 · SMT idle)",
      });
    }
    setExtraTurns((prev) => [
      ...prev,
      {
        id: `turn_live_${prev.length + 1}`,
        userText: trimmed,
        steps: [
          {
            id: "live_s1",
            kind: "tool",
            tool: "thermite_campaign_draft_update",
            status: "done",
            input: { name: ctx.draftName || "microgpt-c23-opt" },
          },
        ],
        reply:
          "Updated the live draft and auto-saved your changes. Your linked `campaign_setup` session stays bound to this draft if you leave and return later.",
      },
    ]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage(composer);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {isResumed && (
        <div
          data-testid="guided-resumed-session-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header/70 px-4 py-2 text-xs"
        >
          <span className="inline-flex min-w-0 items-center gap-2 text-soft">
            <M.Dot tone="good" className="size-1.5 shrink-0" />
            <span className="truncate">
              Resumed session <strong className="font-mono text-foreground">{ctx.guidedScopeId || "campaign_setup:microgpt-c23-opt"}</strong>
            </span>
          </span>
          <span className="font-mono text-[11px] text-quiet">
            Draft {ctx.draftId || "draft_microgpt_cpu"}
          </span>
        </div>
      )}

      <div ref={viewportRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        <div className="mx-auto flex max-w-[680px] flex-col gap-4">
          {allTurns.length === 0 && (
            <div className="flex items-start gap-3 rounded-md border border-border bg-card p-4">
              <span className="mt-0.5 shrink-0">
                <Thermy size="small" />
              </span>
              <div className="flex flex-col gap-1.5 text-xs leading-relaxed text-soft">
                <strong className="text-sm font-semibold text-foreground">
                  What are we building today?
                </strong>
                <p>
                  Describe your benchmark, repo, or hardware constraints. As soon as you send a
                  message or edit the draft, Thermite auto-saves it so you can leave and resume any
                  time.
                </p>
              </div>
            </div>
          )}

          {allTurns.map((t) => (
            <div key={t.id} className="flex flex-col gap-3">
              <div className="ml-auto max-w-[88%] rounded-md border border-border bg-sidebar px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
                {t.userText}
              </div>
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 shrink-0">
                  <Thermy size="small" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Chat.Trace steps={[...t.steps]} labels={GUIDED_TOOL_LABELS} />
                  {renderInlineFormattedText(t.reply)}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex-none border-t border-border bg-surface-header/40 px-4 py-3">
        <div className="mx-auto flex max-w-[680px] flex-col gap-2">
          <div className="flex flex-wrap gap-1.5">
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => sendMessage("Give Judge 4 P-cores (8,10,12,14) with 1 thread/core.")}
              className="h-6 bg-background px-2 text-[11px] text-soft hover:text-foreground"
            >
              Give Judge 4 P-cores
            </P.Button>
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              onClick={ctx.onOpenManual}
              className="h-6 bg-background px-2 text-[11px] text-soft hover:text-foreground"
            >
              Adjust CPU pools in Manual
            </P.Button>
          </div>

          <div className="flex items-end gap-2 rounded-md border border-border bg-card p-2">
            <textarea
              rows={2}
              value={composer}
              onChange={(e) => setComposer(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Ask Thermy to adjust commands, core sets, or guards…"
              className="min-h-[38px] flex-1 resize-none bg-transparent px-1.5 py-1 text-base text-foreground outline-none placeholder:text-quiet sm:text-xs"
            />
            <P.Button
              type="button"
              size="icon-xs"
              disabled={!composer.trim()}
              aria-label="Send message"
              onClick={() => sendMessage(composer)}
              className="size-8 shrink-0 sm:size-7"
            >
              <ArrowUpIcon className="size-3.5" aria-hidden="true" />
            </P.Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// Route Overrides for Drafts CRUD & Hybrid CPU Topology Injection
// =============================================================================

function createPhaseRouteOverrides(toggles: Readonly<Record<string, string>>): MockRouteOverride[] {
  const draftsState: DraftsToggle = toggles.draftsState === "empty" ? "empty" : "active";
  const pinningState: PinningToggle =
    toggles.pinningState === "overlap" ||
    toggles.pinningState === "unpinned" ||
    toggles.pinningState === "legacy"
      ? toggles.pinningState
      : "clean";

  const draftsListOverride: MockRouteOverride = (ctx) => {
    if (ctx.method === "GET" && ctx.pathname === "/v1/campaigns/drafts") {
      if (ctx.state.scenario === "fresh-install" || draftsState === "empty") {
        return { body: { drafts: [] } };
      }
      const summaries: CampaignDraftSummary[] = draftsStore.map(({ yaml: _y, structuredState: _s, lastDryRun: _d, ...rest }) => rest);
      return { body: { drafts: summaries } };
    }

    if (ctx.method === "GET" && ctx.pathname.startsWith("/v1/campaigns/drafts/")) {
      const id = decodeURIComponent(ctx.pathname.slice("/v1/campaigns/drafts/".length));
      const found = draftsStore.find((d) => d.draftId === id);
      if (!found) return { status: 404, body: { error: { code: "NOT_FOUND", message: "Draft not found" } } };
      return { body: { draft: found } };
    }

    if (ctx.method === "POST" && ctx.pathname === "/v1/campaigns/drafts") {
      const body = (ctx.body ?? {}) as CampaignDraftSaveInput;
      const nowIso = new Date().toISOString();
      const id = body.draftId || `draft_${Math.random().toString(36).slice(2, 10)}`;
      const idx = draftsStore.findIndex((d) => d.draftId === id);
      const prev = idx >= 0 ? draftsStore[idx] : undefined;
      const next: CampaignDraftDetail = {
        draftId: id,
        name: body.name ?? prev?.name ?? "Untitled draft",
        mode: body.mode ?? prev?.mode ?? "hill_climb",
        entry: body.entry ?? prev?.entry ?? "manual",
        templateId: body.templateId ?? prev?.templateId ?? null,
        blankMode: body.blankMode ?? prev?.blankMode ?? null,
        repoUrl: body.repoUrl ?? prev?.repoUrl ?? null,
        device: body.device ?? prev?.device ?? "cpu",
        gitCredentialId: body.gitCredentialId ?? prev?.gitCredentialId ?? null,
        guidedSessionId: body.guidedSessionId ?? prev?.guidedSessionId ?? null,
        guidedScopeId: body.guidedScopeId ?? prev?.guidedScopeId ?? null,
        dryRunValid: body.dryRunValid ?? prev?.dryRunValid ?? null,
        summaryNote: body.summaryNote ?? prev?.summaryNote ?? null,
        status: "draft",
        launchedRunId: null,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        yaml: body.yaml ?? prev?.yaml ?? "",
        structuredState: body.structuredState ?? prev?.structuredState ?? null,
        lastDryRun: prev?.lastDryRun ?? null,
      };
      if (idx >= 0) draftsStore[idx] = next;
      else draftsStore.unshift(next);
      return { body: { draft: next } };
    }

    if (ctx.method === "DELETE" && ctx.pathname.startsWith("/v1/campaigns/drafts/")) {
      const id = decodeURIComponent(ctx.pathname.slice("/v1/campaigns/drafts/".length));
      draftsStore = draftsStore.filter((d) => d.draftId !== id);
      return { body: { deleted: true, draftId: id } };
    }

    return null;
  };

  const machinesTopologyOverride: MockRouteOverride = (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/machines") return null;
    if (ctx.state.scenario === "fresh-install") return null;
    const hybridMachine = buildHybridMachine(pinningState);
    const existing = ctx.state.machines.filter((m) => m.machineId !== hybridMachine.machineId);
    return {
      body: {
        machines: [hybridMachine, ...existing],
      },
    };
  };

  const runConfigCpuOverride: MockRouteOverride = (ctx) => {
    if (ctx.method === "GET" && ctx.pathname === "/v1/runs/run_hc_matmul") {
      const base = ctx.state.runs.run_hc_matmul;
      if (!base) return null;
      const pools = buildPoolsForPinningState(pinningState);
      return {
        body: {
          ...base,
          config: {
            ...base.config,
            resources: {
              ...(base.config?.resources ?? {}),
              machines: [{ machineId: "m_cpu_bench", cpuCores: 6, memoryMb: 20480 }],
              pools,
            },
            parallelism: {
              workerLanes: 2,
              judgeConcurrency: 1,
              experimentDemand: { cpuCores: 2, memoryMb: 4096 },
            },
          },
        },
      };
    }
    return null;
  };

  const thermySessionsOverride: MockRouteOverride = (ctx) => {
    if (ctx.state.scenario === "fresh-install") return null;
    const nowIso = new Date().toISOString();
    const setupSession = {
      id: "sess_setup_microgpt_01",
      title: "Campaign Setup — microgpt-c23-opt",
      updatedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      current: true,
      scopeKind: "page",
      scopeId: "campaign_setup:microgpt-c23-opt",
      turnCount: 1,
      lastPreview:
        "Drafted microgpt-c23-opt with 4 P-cores Worker (0,2,4,6) + 2 P-cores Judge (8,10).",
      turns: [
        {
          id: "turn_setup_1",
          userText: SEEDED_RESUMED_TURNS[0]!.userText,
          reply: `${SEEDED_RESUMED_TURNS[0]!.reply}\n\n[Resume in Campaign Studio →](#/campaigns/new?draft=draft_microgpt_cpu)`,
          done: true,
          createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        },
      ],
    };
    const morningSession = {
      id: "sess_morning_01",
      title: "Morning lab check-in",
      updatedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
      current: false,
      scopeKind: "general",
      turnCount: 1,
      lastPreview:
        "matmul-cpu is up +66.7% vs baseline; cuda-kernel-port has 1 audit hold awaiting your decision.",
      turns: [
        {
          id: "t_m1",
          userText: "Give me a quick status on overnight campaigns.",
          reply:
            "Two runs made clean progress overnight:\n\n- **matmul-cpu** reached **6.12 time_ms** (+66.7% vs baseline) with all guards passing.\n- **cuda-kernel-port** passed 3 of 4 goals and has 1 **Audit hold** waiting in your Inbox.",
          done: true,
          createdAt: new Date(Date.now() - 18 * 60_000).toISOString(),
        },
      ],
    };
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/sessions") {
      const list = draftsState === "active" ? [setupSession, morningSession] : [morningSession];
      return {
        body: {
          sessions: list.map(({ turns: _t, ...summary }) => summary),
          next: null,
        },
      };
    }
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/sessions/sess_setup_microgpt_01") {
      return { body: setupSession };
    }
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/status") {
      const openNeeds = ctx.state.needs.filter((n) => n.status === "open").length;
      return {
        body: {
          enabled: true,
          backend: "fxbot",
          ready: true,
          providerId: "anthropic",
          model: "claude-sonnet-4-6",
          effort: "medium",
          permissionMode: "ask",
          pendingAsksCount: 0,
          unreadInboxCount: openNeeds,
          activeSessionId: draftsState === "active" ? "sess_setup_microgpt_01" : "sess_morning_01",
          commands: [
            { name: "compact", description: "Compact this conversation thread" },
            { name: "fresh", description: "Start a fresh thread in this scope" },
          ],
          generatedAt: nowIso,
        },
      };
    }
    return null;
  };

  return [
    draftsListOverride,
    machinesTopologyOverride,
    runConfigCpuOverride,
    thermySessionsOverride,
  ];
}

// =============================================================================
// Phase Mock Module Export
// =============================================================================

let activeDisposers: Array<() => void> = [];

function applyTogglesAndSlots(toggles: Readonly<Record<string, string>>) {
  const draftsState: DraftsToggle = toggles.draftsState === "empty" ? "empty" : "active";
  const pinningState: PinningToggle =
    toggles.pinningState === "overlap" ||
    toggles.pinningState === "unpinned" ||
    toggles.pinningState === "legacy"
      ? toggles.pinningState
      : "clean";
  const surfaceStyle: SurfaceStyleToggle =
    toggles.surfaceStyle === "glass" || toggles.surfaceStyle === "crisp"
      ? toggles.surfaceStyle
      : "cozy";

  toggleState = { draftsState, pinningState, surfaceStyle };
  seedDraftsStore(pinningState);
  const topoMap = new Map<string, CpuTopology>([
    ["m_cpu_bench", buildHybridCpuTopology(pinningState !== "legacy")],
  ]);
  setCpuTopologyOverlay(topoMap);
  const pinMap = new Map<string, CpuPinningFields>();
  for (const pool of buildPoolsForPinningState(pinningState)) {
    pinMap.set(pool.poolId, {
      ...(pool.cpuSet ? { cpuSet: pool.cpuSet } : {}),
      ...(pool.cpuCoreClass ? { cpuCoreClass: pool.cpuCoreClass } : {}),
      ...(pool.cpuSmtPolicy ? { cpuSmtPolicy: pool.cpuSmtPolicy } : {}),
    });
  }
  setCpuPoolPinOverlay(pinMap);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surfaceStyle;
  }

  for (const dispose of activeDisposers) dispose();
  activeDisposers = [];
  unregisterPlugin("thermy-draft-preview");

  // Keep real bundled Thermy (Morning Desk Home, Inbox, Thermy Workbench, Cmd/Ctrl+J Corner,
  // Setup › Thermy) + Dashboards + Notebooks + NATS + Web untouched; only override `campaign.guided`
  // at higher priority (order: 5) to preview resumed draft session hydration.
  const disposeGuided = registerSlot({
    id: "thermy-campaign-guided-resumed",
    slot: "campaign.guided",
    pluginName: "thermy-draft-preview",
    label: "Thermy",
    iconNode: <Thermy size="small" />,
    suppressesCorner: true,
    ready: true,
    order: 5,
    render: (slotCtx) =>
      slotCtx.guidedCampaignContext ? (
        <MockGuidedResumedPane ctx={slotCtx.guidedCampaignContext} />
      ) : null,
  });

  activeDisposers.push(disposeGuided);
  emitStore();
}

const cpuPinningAndDraftsMockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    return createPhaseRouteOverrides(toggles);
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    applyTogglesAndSlots(ctx.toggles);
    const pinning: PinningToggle =
      ctx.toggles.pinningState === "overlap" ||
      ctx.toggles.pinningState === "unpinned" ||
      ctx.toggles.pinningState === "legacy"
        ? ctx.toggles.pinningState
        : "clean";
    ctx.controller.getState().runYaml.run_hc_matmul = buildCoreValidRunHcYaml(pinning);
    return () => {
      for (const dispose of activeDisposers) dispose();
      activeDisposers = [];
      setCpuTopologyOverlay(null);
      setCpuPoolPinOverlay(null);
      unregisterPlugin("thermy-draft-preview");
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    applyTogglesAndSlots(ctx.toggles);
    const pinning: PinningToggle =
      ctx.toggles.pinningState === "overlap" ||
      ctx.toggles.pinningState === "unpinned" ||
      ctx.toggles.pinningState === "legacy"
        ? ctx.toggles.pinningState
        : "clean";
    ctx.controller.getState().runYaml.run_hc_matmul = buildCoreValidRunHcYaml(pinning);
  },
};

export default cpuPinningAndDraftsMockModule;
