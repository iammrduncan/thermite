import * as Chat from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { parseGitRemoteUrl, validateSafeRepoUrl } from "@thermite/core/git";
import {
  ArrowRightIcon,
  ArrowUpIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  FileCodeIcon,
  FolderGit2Icon,
  ServerIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type * as Api from "../app/api.ts";
import {
  type GuidedCampaignDraftPatch,
  type PluginGuidedCampaignContext,
  type PluginSlotContext,
  registerSlot,
  registerTab,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import { Thermy } from "../brand/thermy.tsx";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

// =============================================================================
// Phase Toggle Store (100% public-safe lab fixtures)
// =============================================================================

type ThermyStateToggle = "ready" | "no-model" | "disabled";
type SurfaceStyleToggle = "cozy" | "glass" | "crisp";

interface MockupToggleState {
  readonly thermyState: ThermyStateToggle;
  readonly surfaceStyle: SurfaceStyleToggle;
}

interface GuidedChatTurn {
  readonly id: string;
  readonly userText: string;
  readonly steps: readonly Chat.TraceStep[];
  readonly reply: string;
  readonly patchApplied?: string;
  readonly openSetupHash?: string;
  readonly openSetupLabel?: string;
  readonly done: boolean;
}

let toggleState: MockupToggleState = {
  thermyState: "ready",
  surfaceStyle: "cozy",
};

const listeners = new Set<() => void>();
function subscribeStore(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emitStore() {
  for (const fn of listeners) fn();
}
function useToggleState(): MockupToggleState {
  return useSyncExternalStore(subscribeStore, () => toggleState, () => toggleState);
}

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
    doing: "Checking online machines",
    done: "Checked online machines",
    failed: "Could not check machines",
  },
  thermite_campaign_draft_update: {
    icon: FileCodeIcon,
    doing: "Updating live draft",
    done: "Updated live draft",
    failed: "Draft update rejected",
    gist: (i) => i?.name,
  },
  thermite_campaigns_dry_run: {
    icon: TerminalIcon,
    doing: "Running preflight dry-run",
    done: "Verified preflight dry-run",
    failed: "Preflight dry-run failed",
    gist: (i) => i?.mode,
  },
  thermite_open_campaign_setup: {
    icon: ArrowRightIcon,
    doing: "Opening Build with Thermy",
    done: "Opened Build with Thermy",
    failed: "Could not open campaign setup",
    gist: (i) => i?.template ?? i?.path,
  },
};

// =============================================================================
// Predefined Zero-Token Template Briefing (deterministic per template)
// =============================================================================

function yamlLine(yaml: string, key: string): string {
  const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m").exec(yaml);
  return m?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
}

function yamlIndentedLine(yaml: string, key: string): string {
  const m = new RegExp(`^\\s+${key}\\s*:\\s*(.+)$`, "m").exec(yaml);
  return m?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
}

function yamlList(yaml: string, key: string): string[] {
  const inline = new RegExp(`^\\s*${key}\\s*:\\s*\\[([^\\]]+)\\]`, "m").exec(yaml);
  if (inline?.[1]) {
    return inline[1]
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  const block = new RegExp(`^\\s*${key}\\s*:\\s*\\n((?:\\s+-\\s+.+\\n?)+)`, "m").exec(yaml);
  if (!block?.[1]) return [];
  return block[1]
    .split("\n")
    .map((line) => line.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function yamlGoalIds(yaml: string): string[] {
  const matches = [...yaml.matchAll(/^\s*-\s*id\s*:\s*([^\s,}\n]+)/gm)];
  return matches.map((m) => m[1]?.trim() ?? "").filter(Boolean);
}

function buildPredefinedTemplateBriefing(tpl: Api.TemplateDetail): string {
  const y = tpl.yaml;
  const device = yamlLine(y, "device") || tpl.device || "";
  const editable = yamlList(y, "editable_paths");
  const buildCmd = yamlLine(y, "build");
  const checkCmd = yamlLine(y, "check");
  const runCmd = yamlLine(y, "run");
  const metric = yamlIndentedLine(y, "metric") || yamlLine(y, "metric");
  const direction = yamlIndentedLine(y, "direction") || yamlLine(y, "direction");
  const goalIds = yamlGoalIds(y);
  const objective = yamlLine(y, "objective");
  const thesis = yamlLine(y, "thesis");

  const modeUseCase =
    tpl.mode === "goal"
      ? "This is a **Goal** campaign template — used when your work has a clear set of pass/fail verification milestones and metric targets that agents must satisfy step-by-step."
      : tpl.mode === "research"
        ? "This is a **Research** campaign template — used for long-horizon literature review, hypothesis testing, and evidence-graded Q&A running directly on Control (no GPU/CPU runner needed)."
        : "This is a **Hill-Climb** campaign template — used to iteratively optimize a single benchmark metric while holding strict deterministic correctness guards.";

  const setupLines: string[] = [];
  if (tpl.mode === "research") {
    setupLines.push("- **Execution:** Runs directly on Control (`wallPolicy: none`, no runner required)");
    if (objective) setupLines.push(`- **Objective:** ${objective}`);
    if (thesis) setupLines.push(`- **Working thesis:** ${thesis}`);
    if (goalIds.length > 0) {
      setupLines.push(
        `- **Graded questions (${goalIds.length}):** ${goalIds.map((id) => `\`${id}\``).join(", ")}`,
      );
    }
  } else {
    setupLines.push(`- **Target device pool:** \`${device || "cpu"}\``);
    if (editable.length > 0) {
      setupLines.push(`- **Editable paths:** ${editable.map((p) => `\`${p}\``).join(", ")}`);
    }
    if (buildCmd) setupLines.push(`- **Build:** \`${buildCmd}\``);
    if (checkCmd) setupLines.push(`- **Check:** \`${checkCmd}\``);
    if (runCmd) setupLines.push(`- **Measure / run:** \`${runCmd}\``);
    if (tpl.mode === "goal" && goalIds.length > 0) {
      setupLines.push(
        `- **Goal milestones (${goalIds.length}):** ${goalIds.map((id) => `\`${id}\``).join(" → ")}`,
      );
    }
    if (tpl.mode === "hill_climb" && metric) {
      setupLines.push(
        `- **Primary score:** \`${metric}\` (${direction === "max" ? "maximize" : "minimize"})`,
      );
    }
    setupLines.push("- **Repository:** Auto Internal Repo until you connect a Git remote");
  }

  return [
    `**${tpl.name}** — ${tpl.summary}`,
    modeUseCase,
    `**How it's currently set up:**\n${setupLines.join("\n")}`,
    "**What would you like to do next?** Paste your Git repository URL above so I can inspect it and adapt these commands to your codebase, tell me which targets, guards, or machines to adjust, or click **Launch campaign** on the right to run it as-is.",
  ].join("\n\n");
}

function buildPredefinedBlankModeBriefing(mode: "hill_climb" | "goal" | "research"): string {
  if (mode === "goal") {
    return [
      "You started from a blank **Goal** campaign skeleton — best when you have discrete pass/fail milestones (compile, tests, accuracy, throughput) that agents need to clear in order.",
      "**How it's currently set up:**\n- **Mode:** `goal` (empty milestone list)\n- **Target device:** `cpu` (change to `cuda`, `metal`, etc. anytime)\n- **Repository:** Auto Internal Repo unless you link a Git remote",
      "**What would you like to do next?** Paste your repository URL or describe the milestones you want to verify, and I'll draft `thermite.yaml` on the right.",
    ].join("\n\n");
  }
  if (mode === "research") {
    return [
      "You started from a blank **Research** campaign skeleton — best for open-ended literature reviews, trade-off studies, and hypothesis grading directly on Control.",
      "**How it's currently set up:**\n- **Mode:** `research` (runs on Control, no compute runner required)\n- **Objective / questions:** Empty skeleton ready for your topic and questions",
      "**What would you like to do next?** Tell me the topic, thesis, or questions you want to investigate and I'll draft a structured research plan on the right.",
    ].join("\n\n");
  }
  return [
    "You started from a blank **Hill-Climb** campaign skeleton — best when you have a single benchmark metric to push faster/higher while keeping strict correctness guards.",
    "**How it's currently set up:**\n- **Mode:** `hill_climb` (`time_ms` minimize placeholder, no build/run commands yet)\n- **Target device:** `cpu`\n- **Repository:** Auto Internal Repo unless you link a Git remote",
    "**What would you like to do next?** Paste your Git repository URL or describe what benchmark you want to optimize, and I'll inspect it and draft verified `thermite.yaml` on the right.",
  ].join("\n\n");
}

// =============================================================================
// Public-Safe Sample Drafts & Interactive Response Planner
// =============================================================================

const SAMPLE_CUDA_REPO = "https://github.com/thermite-examples/fp8-gemm-hopper";
const SAMPLE_CPU_REPO = "https://github.com/thermite-examples/matmul-cpu";

const DRAFT_CUDA_GOAL_YAML = `name: fp8-gemm-hopper
mode: goal
device: cuda
repo: ${SAMPLE_CUDA_REPO}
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
    value: 440
`;

const DRAFT_CPU_HILL_CLIMB_YAML = `name: matmul-simd-opt
mode: hill_climb
device: cpu
repo: ${SAMPLE_CPU_REPO}
editable_paths:
  - src/matmul.c
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench --json
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_abs_err
    op: "<="
    value: 1e-5
`;

const DRAFT_RESEARCH_YAML = `name: kv-cache-quant-survey
mode: research
objective: Compare sub-4-bit KV cache quantization schemes for 128k context decoding latency and perplexity stability.
thesis: Group-wise asymmetric 2-bit key quantization with 4 FP8 attention sinks preserves >=99% needle-in-a-haystack recall at 128k context.
questions:
  - id: q_sink_count
    text: How many FP8 attention sink tokens prevent perplexity collapse at 128k context?
    kind: question
    target_grade: thorough
  - id: q_dequant_overhead
    text: Does fused in-register dequantization beat two-pass INT4 kernels on Hopper/Ampere?
    kind: hypothesis
    target_grade: verified
research:
  min_duration_ms: 3600000
  no_progress_cooldown_ms: 1800000
  target_grade: thorough
  allow_agent_proposed_questions: true
`;

interface PlannedDraftTurn {
  readonly steps: readonly Chat.TraceStep[];
  readonly patch: GuidedCampaignDraftPatch;
  readonly reply: string;
}

function buildGuidedTurnPlan(
  userText: string,
  ctx: PluginGuidedCampaignContext,
): PlannedDraftTurn {
  const lower = userText.toLowerCase();
  const repoFromCtx = ctx.draftRepoUrl.trim();
  const matchedUrl = /https?:\/\/[^\s]+/i.exec(userText)?.[0] ?? "";
  const effectiveRepo = matchedUrl || repoFromCtx;
  const hasNamedDraft = Boolean(ctx.draftName.trim());
  const isInspectRequest = /\binspect\b/i.test(lower);

  // Follow-up tweak on existing draft: bump throughput target
  if (hasNamedDraft && !isInspectRequest && /480|500|throughput|tflops|target/i.test(lower)) {
    const targetNum = /\b(4[5-9]0|5\d{2})\b/.exec(userText)?.[1] ?? "480";
    const patchedYaml = ctx.draftYaml.includes("value: 420")
      ? ctx.draftYaml.replace("value: 420", `value: ${targetNum}`)
      : ctx.draftYaml.includes("value: 440")
        ? ctx.draftYaml.replace("value: 440", `value: ${targetNum}`)
        : `${ctx.draftYaml.trimEnd()}\n`;
    return {
      steps: [
        {
          id: "s1",
          kind: "tool",
          tool: "thermite_campaign_draft_update",
          status: "done",
          input: { name: ctx.draftName || "cuda-fp8-gemm", targetTflops: Number(targetNum) },
        },
        {
          id: "s2",
          kind: "tool",
          tool: "thermite_campaigns_dry_run",
          status: "done",
          input: { mode: ctx.draftMode },
        },
      ],
      patch: {
        yaml: patchedYaml,
        name: ctx.draftName || "cuda-fp8-gemm",
        ...(effectiveRepo ? { repoUrl: effectiveRepo } : {}),
        summary: `Raised throughput goal to >= ${targetNum} TFLOP/s`,
      },
      reply: `Updated the throughput milestone to **>= ${targetNum} TFLOP/s** and re-verified preflight on the right. Your accuracy guard (\`max_rel_err <= 0.001\`) and editable paths are unchanged.`,
    };
  }

  // Follow-up tweak: switch existing draft to CPU
  if (
    hasNamedDraft &&
    !isInspectRequest &&
    /\bcpu\b/.test(lower) &&
    !/matmul|c\/cuda|optimize c/i.test(lower)
  ) {
    const patchedYaml = ctx.draftYaml.replace(/^device:\s*\S+/m, "device: cpu");
    return {
      steps: [
        {
          id: "s1",
          kind: "tool",
          tool: "thermite_machines_list",
          status: "done",
          input: { pool: "cpu" },
        },
        {
          id: "s2",
          kind: "tool",
          tool: "thermite_campaign_draft_update",
          status: "done",
          input: { name: ctx.draftName || "campaign-cpu", device: "cpu" },
        },
      ],
      patch: {
        yaml: patchedYaml,
        name: ctx.draftName || "campaign-cpu",
        ...(effectiveRepo ? { repoUrl: effectiveRepo } : {}),
        summary: "Switched target device pool to cpu",
      },
      reply:
        "Switched `device` to `cpu` and re-matched your online CPU runners in the right-hand draft. Preflight dry-run is green whenever you're ready to launch.",
    };
  }

  // Path 2: Adapt an already-selected template to the user's repo
  if (ctx.entry === "template_guided" && ctx.template) {
    const repo =
      effectiveRepo || (ctx.template.device === "cuda" ? SAMPLE_CUDA_REPO : SAMPLE_CPU_REPO);
    if (ctx.template.mode === "research") {
      return {
        steps: [
          {
            id: "s1",
            kind: "tool",
            tool: "thermite_campaign_draft_update",
            status: "done",
            input: { name: ctx.template.id, mode: "research" },
          },
          {
            id: "s2",
            kind: "tool",
            tool: "thermite_campaigns_dry_run",
            status: "done",
            input: { mode: "research" },
          },
        ],
        patch: {
          yaml: DRAFT_RESEARCH_YAML,
          name: "kv-cache-quant-survey",
          repoUrl: "",
          summary: `Tailored ${ctx.template.name} with verified target grades & 60m floor`,
        },
        reply: `Tailored **${ctx.template.name}** into a Research campaign with two graded questions (\`q_sink_count\`, \`q_dequant_overhead\`) and a 60-minute active floor. Review the YAML on the right and click **Launch campaign** when ready.`,
      };
    }

    if (ctx.template.device === "cuda") {
      const adaptedYaml = DRAFT_CUDA_GOAL_YAML.replace(SAMPLE_CUDA_REPO, repo);
      return {
        steps: [
          {
            id: "s1",
            kind: "tool",
            tool: "thermite_campaigns_inspect_repo",
            status: "done",
            input: { repoUrl: repo },
          },
          {
            id: "s2",
            kind: "tool",
            tool: "thermite_machines_list",
            status: "done",
            input: { pool: "cuda" },
          },
          {
            id: "s3",
            kind: "tool",
            tool: "thermite_campaign_draft_update",
            status: "done",
            input: { name: "fp8-gemm-hopper", mode: "goal" },
          },
          {
            id: "s4",
            kind: "tool",
            tool: "thermite_campaigns_dry_run",
            status: "done",
            input: { mode: "goal" },
          },
        ],
        patch: {
          yaml: adaptedYaml,
          name: "fp8-gemm-hopper",
          repoUrl: repo,
          summary: `Adapted ${ctx.template.name} to repo layout (CMake + 4 CUDA goals)`,
        },
        reply: `Inspected \`${repo}\` (found \`CMakeLists.txt\`, \`kernels/fp8_gemm.cu\`, and \`bench/bench_fp8.cu\`) and matched your online CUDA runners.\n\nI adapted **${ctx.template.name}** with a 4-milestone Goal DAG (\`g_compile\` → \`g_unit\` → \`g_accuracy\` with Reviewer check → \`g_throughput >= 440 TFLOP/s\`) and scoped \`editable_paths\` to \`kernels/**\` and \`include/**\`. Preflight dry-run passed on the right — click **Launch campaign** or ask for tweaks.`,
      };
    }

    const adaptedCpuYaml = DRAFT_CPU_HILL_CLIMB_YAML.replace(SAMPLE_CPU_REPO, repo);
    return {
      steps: [
        {
          id: "s1",
          kind: "tool",
          tool: "thermite_campaigns_inspect_repo",
          status: "done",
          input: { repoUrl: repo },
        },
        {
          id: "s2",
          kind: "tool",
          tool: "thermite_machines_list",
          status: "done",
          input: { pool: "cpu" },
        },
        {
          id: "s3",
          kind: "tool",
          tool: "thermite_campaign_draft_update",
          status: "done",
          input: { name: "matmul-simd-opt", mode: "hill_climb" },
        },
      ],
      patch: {
        yaml: adaptedCpuYaml,
        name: "matmul-simd-opt",
        repoUrl: repo,
        summary: `Adapted ${ctx.template.name} to repo with max_abs_err guard`,
      },
      reply: `Inspected \`${repo}\` and tailored **${ctx.template.name}** for CPU Hill-Climb minimizing \`time_ms\` with a strict \`max_abs_err <= 1e-5\` guard. Review the live YAML and preflight checks on the right, then click **Launch campaign**.`,
    };
  }

  // Path 1: Research survey intent
  if (/research|survey|literature|paper|hypothesis|kv.?cache/i.test(lower)) {
    return {
      steps: [
        {
          id: "s1",
          kind: "tool",
          tool: "thermite_campaign_draft_update",
          status: "done",
          input: { name: "kv-cache-quant-survey", mode: "research" },
        },
        {
          id: "s2",
          kind: "tool",
          tool: "thermite_campaigns_dry_run",
          status: "done",
          input: { mode: "research" },
        },
      ],
      patch: {
        yaml: DRAFT_RESEARCH_YAML,
        name: "kv-cache-quant-survey",
        repoUrl: "",
        summary: "Drafted Research mode survey with 2 graded questions",
      },
      reply:
        "This fits **Research** mode best — no GPU runner is needed, and Thermite will run a pause-safe 60-minute floor while grading each question up to `thorough` / `verified`.\n\nI populated `thermite.yaml` and verified preflight on the right. Add or refine questions here, or click **Launch campaign**.",
    };
  }

  // Path 1: Multi-goal CUDA port intent
  if (/goal|port|fp8|cuda|gemm|gpu|milestone/i.test(lower)) {
    const repo = effectiveRepo || SAMPLE_CUDA_REPO;
    const adaptedYaml = DRAFT_CUDA_GOAL_YAML.replace(SAMPLE_CUDA_REPO, repo);
    return {
      steps: [
        {
          id: "s1",
          kind: "tool",
          tool: "thermite_campaigns_inspect_repo",
          status: "done",
          input: { repoUrl: repo },
        },
        {
          id: "s2",
          kind: "tool",
          tool: "thermite_machines_list",
          status: "done",
          input: { pool: "cuda" },
        },
        {
          id: "s3",
          kind: "tool",
          tool: "thermite_campaign_draft_update",
          status: "done",
          input: { name: "fp8-gemm-hopper", mode: "goal" },
        },
        {
          id: "s4",
          kind: "tool",
          tool: "thermite_campaigns_dry_run",
          status: "done",
          input: { mode: "goal" },
        },
      ],
      patch: {
        yaml: adaptedYaml,
        name: "fp8-gemm-hopper",
        repoUrl: repo,
        summary: "Drafted Goal mode CUDA campaign (4 milestones · verified)",
      },
      reply: `I inspected \`${repo}\` and checked your online CUDA machines. Since you need build, unit tests, numerical accuracy, and a throughput bar to all pass together, I drafted a **Goal** campaign on the right with 4 milestones (\`g_compile\`, \`g_unit\`, \`g_accuracy\`, \`g_throughput >= 440 TFLOP/s\`).\n\nPreflight is green — click **Launch campaign** whenever you're happy with the YAML.`,
    };
  }

  // Path 1: Default Hill-Climb benchmark optimization intent
  const repo = effectiveRepo || SAMPLE_CPU_REPO;
  const adaptedCpuYaml = DRAFT_CPU_HILL_CLIMB_YAML.replace(SAMPLE_CPU_REPO, repo);
  return {
    steps: [
      {
        id: "s1",
        kind: "tool",
        tool: "thermite_campaigns_inspect_repo",
        status: "done",
        input: { repoUrl: repo },
      },
      {
        id: "s2",
        kind: "tool",
        tool: "thermite_machines_list",
        status: "done",
        input: { pool: "cpu" },
      },
      {
        id: "s3",
        kind: "tool",
        tool: "thermite_campaign_draft_update",
        status: "done",
        input: { name: "matmul-simd-opt", mode: "hill_climb" },
      },
      {
        id: "s4",
        kind: "tool",
        tool: "thermite_campaigns_dry_run",
        status: "done",
        input: { mode: "hill_climb" },
      },
    ],
    patch: {
      yaml: adaptedCpuYaml,
      name: "matmul-simd-opt",
      repoUrl: repo,
      summary: "Drafted Hill-Climb CPU benchmark with max_abs_err guard",
    },
    reply: `I inspected \`${repo}\` and drafted a **Hill-Climb** campaign minimizing \`time_ms\` on your online CPU runners, locked behind a \`max_abs_err <= 1e-5\` correctness guard so workers can't trade accuracy for speed.\n\nEverything validated cleanly on the right — click **Launch campaign**, or tell me if you'd rather target CUDA GPUs or add a second guard.`,
  };
}

// =============================================================================
// Shared Trace Component
// =============================================================================

function TurnTrace({ steps }: { steps: readonly Chat.TraceStep[] }) {
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;
  const failed = steps.filter((s) => s.status === "error").length;
  const title = `Used ${steps.length} ${steps.length === 1 ? "tool" : "tools"}`;
  return (
    <Chat.Trace>
      <Chat.TraceCollapsible open={open} onOpenChange={setOpen}>
        <Chat.TraceCollapsibleTrigger>
          <Chat.TraceLine status={failed ? "error" : undefined}>
            <Chat.TraceIcon>
              {failed ? <CircleAlertIcon /> : <CircleCheckIcon />}
            </Chat.TraceIcon>
            <Chat.TraceTitle>{title}</Chat.TraceTitle>
            <Chat.TraceDescription>
              {failed ? `${failed} failed` : "Inspect steps"}
            </Chat.TraceDescription>
          </Chat.TraceLine>
        </Chat.TraceCollapsibleTrigger>
        <Chat.TraceCollapsibleContent>
          <Chat.TraceSteps steps={steps} toolLabels={GUIDED_TOOL_LABELS} />
        </Chat.TraceCollapsibleContent>
      </Chat.TraceCollapsible>
    </Chat.Trace>
  );
}

// =============================================================================
// Interactive Guided Setup Pane (campaign.guided slot — Step 2A & Step 2B)
// =============================================================================

function ThermyCampaignGuidedPane({
  ctx,
  navigate,
}: {
  ctx: PluginGuidedCampaignContext;
  navigate: (hash: string) => void;
}) {
  const { thermyState } = useToggleState();
  const [turns, setTurns] = useState<readonly GuidedChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const timersRef = useRef<number[]>([]);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const contextKey = `${ctx.entry}:${ctx.template?.id ?? ctx.blankMode ?? "fresh"}`;
  const prevKeyRef = useRef(contextKey);
  const consumedInitialPromptRef = useRef("");

  // Clear local demo turns cleanly when switching between Step 2A and Step 2B templates
  useEffect(() => {
    if (prevKeyRef.current !== contextKey) {
      prevKeyRef.current = contextKey;
      for (const t of timersRef.current) window.clearTimeout(t);
      timersRef.current = [];
      setTurns([]);
      setStreaming(false);
    }
  }, [contextKey]);

  useEffect(
    () => () => {
      for (const t of timersRef.current) window.clearTimeout(t);
    },
    [],
  );

  useEffect(() => {
    if (turns.length > 0) {
      scrollEndRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    }
  }, [turns.length, streaming]);

  const sendPrompt = (rawText: string) => {
    const clean = rawText.trim();
    if (!clean || streaming) return;
    setInput("");
    setStreaming(true);

    const turnId = `t_${Date.now().toString(36)}`;
    const plan = buildGuidedTurnPlan(clean, ctx);
    const pendingSteps: Chat.TraceStep[] = plan.steps.map((s, idx) => ({
      ...s,
      status: idx === 0 ? "running" : "pending",
    }));

    setTurns((prev) => [
      ...prev,
      {
        id: turnId,
        userText: clean,
        steps: pendingSteps,
        reply: "",
        done: false,
      },
    ]);

    const t1 = window.setTimeout(() => {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                steps: plan.steps.map((s, idx) => ({
                  ...s,
                  status: idx < plan.steps.length - 1 ? "done" : "running",
                })),
              }
            : t,
        ),
      );
    }, 320);

    const t2 = window.setTimeout(() => {
      ctx.onApplyDraftPatch(plan.patch);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                steps: plan.steps,
                reply: plan.reply,
                patchApplied: plan.patch.summary,
                done: true,
              }
            : t,
        ),
      );
      setStreaming(false);
    }, 680);

    timersRef.current.push(t1, t2);
  };

  // If triggered from Main Thermy Chat with `?prompt=...`, auto-run the handed-off prompt!
  useEffect(() => {
    const handed = ctx.initialPrompt?.trim() ?? "";
    if (!handed || thermyState !== "ready") return;
    if (consumedInitialPromptRef.current === handed) return;
    consumedInitialPromptRef.current = handed;
    sendPrompt(handed);
  }, [ctx.initialPrompt, thermyState]);

  // No-provider state: honest actionable callout with 1-click escape hatches
  if (thermyState === "no-model") {
    return (
      <div
        data-testid="thermy-guided-no-provider"
        className="flex min-h-0 flex-1 flex-col items-start justify-center gap-4 p-6 sm:p-8"
      >
        <div className="flex items-center gap-2.5">
          <span className="inline-flex size-9 items-center justify-center rounded-sm border border-border bg-sidebar">
            <Thermy size="small" />
          </span>
          <div className="flex flex-col">
            <strong className="text-sm font-semibold text-foreground">
              Thermy needs a model provider
            </strong>
            <span className="text-xs text-quiet">
              Connect an API key or local endpoint before running guided setup
            </span>
          </div>
        </div>
        <M.Callout tone="needs" className="w-full max-w-[460px] px-3.5 py-3">
          <p className="text-xs leading-relaxed text-soft">
            Guided campaign setup uses Thermy to inspect your repository, check lab machines, and
            draft verified <span className="font-mono text-foreground">thermite.yaml</span>. Connect
            a provider first, or continue directly in the full manual editor with your current
            draft intact.
          </p>
        </M.Callout>
        <div className="flex flex-wrap items-center gap-2">
          <M.Act look="main" icon={WrenchIcon} onClick={() => navigate("#/setup/providers")}>
            Open Setup › Providers
          </M.Act>
          <M.Act icon={SlidersHorizontalIcon} onClick={ctx.onOpenManual}>
            Continue in manual editor
          </M.Act>
        </div>
      </div>
    );
  }

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendPrompt(input);
    }
  };

  const sampleRepoForContext =
    ctx.template?.device === "cpu" ? SAMPLE_CPU_REPO : SAMPLE_CUDA_REPO;

  const predefinedBriefing =
    ctx.entry === "template_guided" && ctx.template
      ? buildPredefinedTemplateBriefing(ctx.template)
      : ctx.entry === "template_guided" && ctx.blankMode
        ? buildPredefinedBlankModeBriefing(ctx.blankMode)
        : null;

  const starterChips: readonly { readonly label: string; readonly prompt: string }[] =
    ctx.entry === "template_guided" && ctx.template
      ? [
          {
            label: "Inspect repo & adapt template",
            prompt: `Inspect ${ctx.draftRepoUrl.trim() || sampleRepoForContext} and adapt ${ctx.template.name} to match the repo layout and my online machines.`,
          },
          {
            label: "Raise throughput bar to 480 TFLOP/s",
            prompt:
              "Bump the throughput target to 480 TFLOP/s and keep the accuracy guard strict.",
          },
          {
            label: "Switch target pool to CPU",
            prompt: "Switch this draft to target my cpu machines instead.",
          },
        ]
      : [
          {
            label: "Port FP8 CUDA GEMM (Goal mode)",
            prompt: `Inspect ${SAMPLE_CUDA_REPO} and set up a multi-goal CUDA FP8 GEMM port with compile, unit tests, accuracy <= 0.001, and throughput >= 440 TFLOP/s.`,
          },
          {
            label: "Optimize C matmul latency (Hill-Climb)",
            prompt: `Inspect ${SAMPLE_CPU_REPO} and optimize C matrix multiplication time_ms on CPU with a max_abs_err <= 1e-5 guard.`,
          },
          {
            label: "KV-cache quantization survey (Research)",
            prompt:
              "Set up a Research campaign surveying sub-4-bit KV cache quantization trade-offs at 128k context.",
          },
        ];

  return (
    <div
      data-testid="thermy-guided-studio-pane"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* Scrollable conversation stream */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5">
          {/* Opening greeting / Predefined Template Briefing */}
          {predefinedBriefing ? (
            <div
              data-testid="thermy-template-briefing"
              className="flex flex-col gap-3.5"
            >
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                  <Thermy size="small" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-3 rounded-md border border-border bg-card p-4">
                  <Chat.Markdown
                    mode="static"
                    className="text-xs leading-relaxed text-foreground [&_code]:rounded-xs [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px] [&_li]:mt-1 [&_p+p]:mt-2.5 [&_ul]:mt-1 [&_ul]:list-disc [&_ul]:pl-4"
                  >
                    {predefinedBriefing}
                  </Chat.Markdown>

                  {ctx.draftMode !== "research" && (
                    <div className="flex flex-col gap-1.5 rounded-sm border border-border bg-sidebar/50 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label
                          htmlFor="thermy-guided-repo-url"
                          className="flex items-center gap-1.5 text-xs font-medium text-foreground"
                        >
                          <FolderGit2Icon className="size-3.5 text-quiet" aria-hidden="true" />
                          Repository URL{" "}
                          <span className="font-normal text-quiet">(optional)</span>
                        </label>
                        {!ctx.draftRepoUrl.trim() && (
                          <button
                            type="button"
                            onClick={() => ctx.onChangeRepoUrl(sampleRepoForContext)}
                            className="cursor-pointer text-[11px] font-medium text-brand-accent hover:underline"
                          >
                            Fill sample repo
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <M.TextInput
                          id="thermy-guided-repo-url"
                          placeholder="https://github.com/org/repo (or leave blank for Auto Internal Repo)"
                          value={ctx.draftRepoUrl}
                          onChange={(e) => ctx.onChangeRepoUrl(e.target.value)}
                          className="h-8 min-w-[200px] max-w-none flex-1 bg-background font-mono text-base sm:text-xs"
                        />
                        {ctx.template && (
                          <M.Act
                            look="main"
                            type="button"
                            disabled={streaming}
                            data-testid="btn-thermy-inspect-adapt"
                            onClick={() =>
                              sendPrompt(
                                `Inspect ${ctx.draftRepoUrl.trim() || sampleRepoForContext} and adapt ${ctx.template?.name ?? "this template"} to my repo and lab hardware.`,
                              )
                            }
                            className="h-8 shrink-0 px-3 text-xs"
                          >
                            Inspect repo &amp; adapt
                          </M.Act>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-1.5">
                    {starterChips.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        disabled={streaming}
                        onClick={() => sendPrompt(chip.prompt)}
                        className="cursor-pointer rounded-sm border border-border bg-sidebar/60 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-brand-accent hover:bg-muted/50 disabled:opacity-50"
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3.5 rounded-md border border-border bg-card p-4">
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                  <Thermy size="small" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <strong className="text-sm font-semibold text-foreground">
                    What are we building or investigating?
                  </strong>
                  <p className="text-xs leading-relaxed text-soft">
                    Describe your benchmark, goal milestones, or research question — or paste a
                    repository URL. I'll inspect the repo, match your online hardware, draft
                    verified <span className="font-mono text-foreground">thermite.yaml</span> on the
                    right, and never launch without you.
                  </p>
                </div>
              </div>

              {ctx.draftMode !== "research" && (
                <div className="flex flex-col gap-1.5 rounded-sm border border-border bg-sidebar/50 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="thermy-guided-repo-url"
                      className="flex items-center gap-1.5 text-xs font-medium text-foreground"
                    >
                      <FolderGit2Icon className="size-3.5 text-quiet" aria-hidden="true" />
                      Repository URL <span className="font-normal text-quiet">(optional)</span>
                    </label>
                    {!ctx.draftRepoUrl.trim() && (
                      <button
                        type="button"
                        onClick={() => ctx.onChangeRepoUrl(sampleRepoForContext)}
                        className="cursor-pointer text-[11px] font-medium text-brand-accent hover:underline"
                      >
                        Fill sample repo
                      </button>
                    )}
                  </div>
                  <M.TextInput
                    id="thermy-guided-repo-url"
                    placeholder="https://github.com/org/repo (or leave blank for Auto Internal Repo)"
                    value={ctx.draftRepoUrl}
                    onChange={(e) => ctx.onChangeRepoUrl(e.target.value)}
                    className="h-8 max-w-none bg-background font-mono text-base sm:text-xs"
                  />
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {starterChips.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    disabled={streaming}
                    onClick={() => sendPrompt(chip.prompt)}
                    className="cursor-pointer rounded-sm border border-border bg-sidebar/60 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-brand-accent hover:bg-muted/50 disabled:opacity-50"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Conversation turns */}
          {turns.map((turn) => (
            <div key={turn.id} className="flex flex-col gap-3">
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-md border border-border bg-muted/60 px-3.5 py-2 text-xs leading-relaxed text-foreground">
                  {turn.userText}
                </div>
              </div>

              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                  <Thermy size="small" />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <TurnTrace steps={turn.steps} />
                  {turn.done ? (
                    <>
                      <Chat.Markdown
                        mode="static"
                        className="text-xs leading-relaxed text-foreground [&_code]:rounded-xs [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px] [&_p+p]:mt-2"
                      >
                        {turn.reply}
                      </Chat.Markdown>
                      {turn.patchApplied && (
                        <div className="inline-flex w-fit items-center gap-1.5 rounded-sm border border-good-edge bg-good-tint/40 px-2.5 py-1 text-[11px] text-good">
                          <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
                          <span>Synced to Live Draft: {turn.patchApplied}</span>
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-quiet">
                      Inspecting repository and checking preflight…
                    </span>
                  )}
                </div>
              </div>
            </div>
          ))}
          <div ref={scrollEndRef} />
        </div>
      </div>

      {/* Pinned Composer */}
      <div className="flex-none border-t border-border bg-surface-header/60 px-4 py-3 sm:px-5">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-1.5">
          <div className="flex items-end gap-2 rounded-md border border-border bg-background p-2 focus-within:border-brand-accent">
            <textarea
              aria-label="Message Thermy"
              rows={2}
              value={input}
              disabled={streaming}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onComposerKeyDown}
              placeholder={
                ctx.entry === "template_guided"
                  ? "Ask Thermy to adjust commands, guards, compute pool, or runtime…"
                  : "Describe your repo, benchmark, or research question…"
              }
              className="min-h-[40px] max-h-32 flex-1 resize-none bg-transparent px-1.5 py-1 text-base text-foreground outline-none placeholder:text-quiet sm:text-xs"
            />
            <P.Button
              type="button"
              size="icon-xs"
              disabled={streaming || !input.trim()}
              aria-label="Send message to Thermy"
              onClick={() => sendPrompt(input)}
              className="size-7 shrink-0"
            >
              <ArrowUpIcon className="size-3.5" aria-hidden="true" />
            </P.Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-quiet">
            <span>
              Thermy drafts &amp; validates <span className="font-mono">thermite.yaml</span> — only
              you launch the run.
            </span>
            <span>Enter to send · Shift+Enter for newline</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// Interactive Floating Corner Hover Overlay (shell.corner)
// Opened by Step 2C's "Ask Thermy" button, bottom-right pill, or ⌘J / Ctrl+J
// =============================================================================

function ThermyCornerSurface({ slotCtx }: { slotCtx: PluginSlotContext }) {
  const { thermyState } = useToggleState();
  const open = Boolean(slotCtx.cornerOpen);
  const setOpen = slotCtx.onCornerOpenChange;
  const navigate = slotCtx.navigate;
  const [input, setInput] = useState("");
  const [turns, setTurns] = useState<readonly GuidedChatTurn[]>([]);
  const isApple =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || "");
  const shortcut = isApple ? "⌘J" : "Ctrl+J";

  const sendCornerPrompt = (rawText: string) => {
    const clean = rawText.trim();
    if (!clean) return;
    setInput("");
    const lower = clean.toLowerCase();
    const wantsSetup = /build|new campaign|set up|guided|split studio/i.test(lower);
    const id = `c_${Date.now().toString(36)}`;

    if (wantsSetup) {
      const targetHash = `#/campaigns/new?path=thermy&prompt=${encodeURIComponent(clean)}`;
      setTurns((prev) => [
        ...prev,
        {
          id,
          userText: clean,
          steps: [
            {
              id: "s1",
              kind: "tool",
              tool: "thermite_open_campaign_setup",
              status: "done",
              input: { path: "thermy" },
            },
          ],
          reply:
            "Sure — I can open **Build with Thermy** with your request carried over so we can draft and preflight `thermite.yaml` side-by-side.",
          openSetupHash: targetHash,
          openSetupLabel: "Open Build with Thermy",
          done: true,
        },
      ]);
      return;
    }

    const reply = /guard|err|accuracy/i.test(lower)
      ? "A good correctness guard for `matmul-cpu` is `max_abs_err <= 1e-5` (printed as JSON by `./build/matmul --bench`). Workers can't promote a faster kernel if `max_abs_err` crosses that bar."
      : /machine|cpu|gpu|pool/i.test(lower)
        ? "Your online CPU pool matches `mac-studio-01` (12 cores) plus both GPU nodes (`gpu-node-a`, `gpu-node-b`). You can leave the default selection as-is or pin a single host in **Compute & resources**."
        : "I'm floating above your manual editor so you can keep editing your fields directly. Ask about YAML syntax, guards, or compute pools — or tell me to **open Build with Thermy** if you want me to draft the manifest for you.";

    setTurns((prev) => [
      ...prev,
      {
        id,
        userText: clean,
        steps: [],
        reply,
        done: true,
      },
    ]);
  };

  if (!open) {
    return (
      <div className="fixed right-4 bottom-4 z-40">
        <button
          type="button"
          data-testid="thermy-corner-launcher"
          onClick={() => setOpen?.(true)}
          aria-label={`Open Thermy (${shortcut})`}
          className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-edge bg-background px-2.5 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Thermy size="small" />
          <span className="hidden sm:inline">Thermy</span>
          <kbd className="hidden font-mono text-[11px] font-normal text-quiet sm:inline">
            {shortcut}
          </kbd>
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="Thermy hover assistant"
      data-testid="thermy-corner-popover"
      className="fixed inset-x-3 bottom-3 z-50 flex h-[min(500px,74dvh)] flex-col overflow-hidden rounded-md border border-edge bg-background shadow-lg sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-[400px]"
    >
      <header className="flex h-11 flex-none items-center justify-between gap-2 border-b border-border bg-surface-header px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Thermy size="small" />
          <div className="flex min-w-0 flex-col">
            <strong className="truncate text-xs font-semibold text-foreground">Thermy</strong>
            <span className="truncate text-[10.5px] text-quiet">
              Hover assistant · {slotCtx.routeContext?.label || "Manual setup"}
            </span>
          </div>
        </div>
        <button
          type="button"
          aria-label="Close Thermy"
          onClick={() => setOpen?.(false)}
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-foreground"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {thermyState === "no-model" ? (
          <M.Callout tone="needs" className="px-3 py-2.5 text-xs text-soft">
            Connect a model provider in{" "}
            <button
              type="button"
              onClick={() => {
                setOpen?.(false);
                navigate?.("#/setup/providers");
              }}
              className="cursor-pointer font-medium text-brand-accent hover:underline"
            >
              Setup › Providers
            </button>{" "}
            to chat with Thermy.
          </M.Callout>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                <Thermy size="small" />
              </span>
              <div className="flex flex-col gap-2 text-xs leading-relaxed text-foreground">
                <p>
                  Need a quick hand while configuring manually? Ask about YAML syntax, guards, or
                  machines — your form stays untouched behind this window.
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => sendCornerPrompt("How should I set a max_abs_err guard?")}
                    className="cursor-pointer rounded-sm border border-border bg-sidebar/70 px-2 py-1 text-[11px] text-foreground hover:border-brand-accent"
                  >
                    Explain max_abs_err guard
                  </button>
                  <button
                    type="button"
                    onClick={() => sendCornerPrompt("Which online machines fit this CPU run?")}
                    className="cursor-pointer rounded-sm border border-border bg-sidebar/70 px-2 py-1 text-[11px] text-foreground hover:border-brand-accent"
                  >
                    Check matching machines
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      sendCornerPrompt("Help me build a new CUDA FP8 GEMM campaign")
                    }
                    className="cursor-pointer rounded-sm border border-border bg-sidebar/70 px-2 py-1 text-[11px] text-foreground hover:border-brand-accent"
                  >
                    Build with Thermy →
                  </button>
                </div>
              </div>
            </div>

            {turns.map((turn) => (
              <div key={turn.id} className="flex flex-col gap-2">
                <div className="flex justify-end">
                  <div className="max-w-[85%] rounded-md border border-border bg-muted/60 px-2.5 py-1.5 text-xs text-foreground">
                    {turn.userText}
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                    <Thermy size="small" />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <TurnTrace steps={turn.steps} />
                    <Chat.Markdown
                      mode="static"
                      className="text-xs leading-relaxed text-foreground [&_code]:rounded-xs [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]"
                    >
                      {turn.reply}
                    </Chat.Markdown>
                    {turn.openSetupHash && (
                      <M.Act
                        look="main"
                        type="button"
                        onClick={() => {
                          setOpen?.(false);
                          navigate?.(turn.openSetupHash!);
                        }}
                        className="w-fit text-xs"
                      >
                        {turn.openSetupLabel ?? "Open Build with Thermy"}
                      </M.Act>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {thermyState === "ready" && (
        <div className="flex-none border-t border-border bg-surface-header/60 p-2.5">
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1.5 focus-within:border-brand-accent">
            <input
              type="text"
              aria-label="Ask Thermy hover"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  sendCornerPrompt(input);
                }
              }}
              placeholder="Ask about this form…"
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-quiet"
            />
            <P.Button
              type="button"
              size="icon-xs"
              disabled={!input.trim()}
              aria-label="Send"
              onClick={() => sendCornerPrompt(input)}
              className="size-6 shrink-0"
            >
              <ArrowUpIcon className="size-3" aria-hidden="true" />
            </P.Button>
          </div>
        </div>
      )}
    </section>
  );
}

// =============================================================================
// Main Thermy Chat Workbench (#/plugins/thermy) — Triggers Build with Thermy
// =============================================================================

function MainThermyChatScreen({ navigate }: { navigate?: (hash: string) => void }) {
  const { thermyState } = useToggleState();
  const [turns, setTurns] = useState<readonly GuidedChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const timersRef = useRef<number[]>([]);

  useEffect(
    () => () => {
      for (const t of timersRef.current) window.clearTimeout(t);
    },
    [],
  );

  const sendMainPrompt = (rawText: string) => {
    const clean = rawText.trim();
    if (!clean || busy) return;
    setInput("");
    setBusy(true);
    const id = `m_${Date.now().toString(36)}`;
    const lower = clean.toLowerCase();
    const wantsTemplate = /matmul|matrix multiply|template/i.test(lower);
    const targetHash = wantsTemplate
      ? "#/campaigns/new?path=template-thermy&template=matmul-cpu"
      : `#/campaigns/new?path=thermy&prompt=${encodeURIComponent(clean)}`;

    setTurns((prev) => [
      ...prev,
      {
        id,
        userText: clean,
        steps: [
          {
            id: "s1",
            kind: "tool",
            tool: "thermite_open_campaign_setup",
            status: "running",
            input: wantsTemplate
              ? { path: "template-thermy", template: "matmul-cpu" }
              : { path: "thermy", prompt: clean },
          },
        ],
        reply: "",
        done: false,
      },
    ]);

    const t1 = window.setTimeout(() => {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === id
            ? {
                ...t,
                steps: t.steps.map((s) => ({ ...s, status: "done" as const })),
                reply: wantsTemplate
                  ? "Opening **Template + Thermy** with **Matrix Multiply (CPU)** pre-loaded so we can inspect your repo and tailor it side-by-side."
                  : "Opening **Build with Thermy** with your goal carried over so I can inspect the repo and draft verified `thermite.yaml` beside you.",
                openSetupHash: targetHash,
                openSetupLabel: wantsTemplate
                  ? "Open Template + Thermy (matmul-cpu)"
                  : "Open Build with Thermy",
                done: true,
              }
            : t,
        ),
      );
      setBusy(false);
    }, 450);

    const t2 = window.setTimeout(() => {
      navigate?.(targetHash);
    }, 950);

    timersRef.current.push(t1, t2);
  };

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Thermy"
        meta="Main assistant · can trigger Build with Thermy directly"
      />
      <main
        data-testid="main-thermy-chat-screen"
        data-mg-surface="pane"
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto flex w-full max-w-[720px] flex-col gap-5">
            {thermyState === "no-model" ? (
              <M.Callout tone="needs" className="px-4 py-3 text-xs text-soft">
                Connect a provider in Setup › Providers to chat with Thermy.
              </M.Callout>
            ) : (
              <>
                <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                      <Thermy size="small" />
                    </span>
                    <div className="flex flex-col gap-1">
                      <strong className="text-sm font-semibold text-foreground">
                        Main Thermy Chat
                      </strong>
                      <p className="text-xs leading-relaxed text-soft">
                        Ask me to check runs, analyze attempts, or **trigger Build with Thermy**
                        directly from here — I'll open the Split Campaign Studio with your prompt or
                        template already handed off.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      data-testid="main-chat-trigger-guided"
                      disabled={busy}
                      onClick={() =>
                        sendMainPrompt(
                          `Inspect ${SAMPLE_CUDA_REPO} and help me build a multi-goal CUDA FP8 GEMM campaign.`,
                        )
                      }
                      className="cursor-pointer rounded-sm border border-border bg-sidebar/60 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-brand-accent hover:bg-muted/50"
                    >
                      Build a CUDA FP8 GEMM campaign →
                    </button>
                    <button
                      type="button"
                      data-testid="main-chat-trigger-template"
                      disabled={busy}
                      onClick={() =>
                        sendMainPrompt("Set up the Matrix Multiply CPU template for my repo.")
                      }
                      className="cursor-pointer rounded-sm border border-border bg-sidebar/60 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:border-brand-accent hover:bg-muted/50"
                    >
                      Open Matrix Multiply template with Thermy →
                    </button>
                  </div>
                </div>

                {turns.map((turn) => (
                  <div key={turn.id} className="flex flex-col gap-3">
                    <div className="flex justify-end">
                      <div className="max-w-[85%] rounded-md border border-border bg-muted/60 px-3.5 py-2 text-xs text-foreground">
                        {turn.userText}
                      </div>
                    </div>
                    <div className="flex items-start gap-2.5">
                      <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                        <Thermy size="small" />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <TurnTrace steps={turn.steps} />
                        {turn.done && (
                          <>
                            <Chat.Markdown
                              mode="static"
                              className="text-xs leading-relaxed text-foreground [&_code]:rounded-xs [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]"
                            >
                              {turn.reply}
                            </Chat.Markdown>
                            {turn.openSetupHash && (
                              <M.Act
                                look="main"
                                type="button"
                                onClick={() => navigate?.(turn.openSetupHash!)}
                                className="w-fit text-xs"
                              >
                                {turn.openSetupLabel ?? "Open Build with Thermy"}
                              </M.Act>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {thermyState === "ready" && (
          <div className="flex-none border-t border-border bg-surface-header/60 px-4 py-3 sm:px-6">
            <div className="mx-auto flex w-full max-w-[720px] items-end gap-2 rounded-md border border-border bg-background p-2 focus-within:border-brand-accent">
              <textarea
                aria-label="Message Thermy main chat"
                rows={2}
                value={input}
                disabled={busy}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    sendMainPrompt(input);
                  }
                }}
                placeholder="Ask Thermy anything — or say 'build a new campaign for https://...' to launch Build with Thermy"
                className="min-h-[40px] max-h-32 flex-1 resize-none bg-transparent px-1.5 py-1 text-base text-foreground outline-none placeholder:text-quiet sm:text-xs"
              />
              <P.Button
                type="button"
                size="icon-xs"
                disabled={busy || !input.trim()}
                aria-label="Send"
                onClick={() => sendMainPrompt(input)}
                className="size-7 shrink-0"
              >
                <ArrowUpIcon className="size-3.5" aria-hidden="true" />
              </P.Button>
            </div>
          </div>
        )}
      </main>
    </M.Workbench>
  );
}

// =============================================================================
// Schema-Compliant Dry-Run & Plugin Route Overrides
// =============================================================================

function createDryRunOverride(toggles: Readonly<Record<string, string>>): MockRouteOverride {
  const noModel = toggles.thermyState === "no-model";
  return (ctx) => {
    if (ctx.method !== "POST" || ctx.pathname !== "/v1/campaigns/dry-run") return null;
    const body = (ctx.body && typeof ctx.body === "object" ? ctx.body : {}) as Record<
      string,
      unknown
    >;
    const yaml = typeof body.yaml === "string" ? body.yaml : "";
    const repoUrl = typeof body.repoUrl === "string" ? body.repoUrl.trim() : "";

    const parsed = parseCampaignYaml(yaml);
    const mode: "hill_climb" | "goal" | "research" =
      parsed.mode === "hill_climb" || parsed.mode === "goal" || parsed.mode === "research"
        ? parsed.mode
        : "hill_climb";
    const deviceMatch = /^\s*device\s*:\s*([^\s#]+)/m.exec(yaml);
    const targetDevice = deviceMatch?.[1]?.trim().toLowerCase() || "cpu";

    const onlineMachines = ctx.state.machines.filter((m) => m.status === "online");
    const matchedMachines =
      mode === "research"
        ? []
        : onlineMachines
            .filter((m) =>
              targetDevice === "cpu"
                ? m.devices.some((d) => d.kind === "cpu")
                : m.devices.some((d) => d.kind === targetDevice),
            )
            .map((m) => m.machineId);

    const gitValidation = repoUrl ? validateSafeRepoUrl(repoUrl) : { ok: true as const };
    const parsedRepo = repoUrl ? parseGitRemoteUrl(repoUrl) : null;
    const isPushableExample =
      repoUrl.includes("thermite-examples/") || repoUrl.includes("acme-lab/");
    const firstCred = ctx.state.gitCredentials[0];

    const gitCheck = !repoUrl
      ? {
          ok: true,
          readable: true,
          pushable: true,
          resolvedGitMode: "internal_managed" as const,
          clonePath: "/git/runs/run_preview.git",
          summary: "Control auto-provisions an internal Git repository at /git/runs/<runId>.git.",
          warnings: [] as string[],
        }
      : !gitValidation.ok
        ? {
            ok: false,
            repoUrl,
            readable: false,
            pushable: false,
            summary:
              "Repository URL is invalid or contains embedded credentials. Store tokens in Setup › Git & Sync.",
            warnings: [] as string[],
          }
        : isPushableExample
          ? {
              ok: true,
              repoUrl,
              scheme: parsedRepo?.transport === "ssh" ? ("ssh" as const) : ("https" as const),
              readable: true,
              pushable: true,
              resolvedGitMode: "remote_push" as const,
              ...(firstCred
                ? {
                    matchedCredential: {
                      id: firstCred.id,
                      name: firstCred.name,
                      kind: firstCred.kind,
                      host: firstCred.host,
                      pathPrefix: firstCred.pathPrefix ?? null,
                    },
                  }
                : {}),
              summary: `Read and push access verified on ${parsedRepo?.host ?? "upstream remote"}.`,
              warnings: [] as string[],
            }
          : {
              ok: true,
              repoUrl,
              scheme: "https" as const,
              readable: true,
              pushable: false,
              resolvedGitMode: "internal_mirror" as const,
              clonePath: "/git/runs/run_preview.git",
              summary:
                "Upstream is readable without push access — Control will mirror internally.",
              warnings: [
                "Read-only upstream: champions are saved to the internal Control mirror until pushed to a fork.",
              ],
            };

    const errors = [...parsed.errors];
    const warnings = [...parsed.warnings];

    return {
      body: {
        valid: errors.length === 0 && gitCheck.ok,
        mode,
        planSummary:
          mode === "research"
            ? "Research run executes directly on Control (no runner required)."
            : `Matched ${matchedMachines.length} online ${targetDevice} machine${matchedMachines.length === 1 ? "" : "s"}.`,
        matchedMachines,
        warnings,
        errors,
        modeRequirements:
          mode === "research"
            ? {
                devicePolicy: "none",
                wallPolicy: "none",
                supportsRuntimeConfig: false,
                supportsBootstrapRuntime: false,
              }
            : {
                devicePolicy: "required",
                wallPolicy: "required",
                supportsRuntimeConfig: true,
                supportsBootstrapRuntime: true,
              },
        readiness: {
          ready: mode === "research" || matchedMachines.length > 0,
          issues:
            mode !== "research" && matchedMachines.length === 0
              ? [`No online machines currently advertise the "${targetDevice}" pool.`]
              : [],
        },
        modelCheck: noModel
          ? {
              ok: false,
              source: "none" as const,
              summary: "No model provider connected — connect one in Setup › Providers.",
            }
          : {
              ok: true,
              source: "workspace_default" as const,
              providerId: "anthropic",
              providerKind: "anthropic",
              providerName: "Anthropic",
              modelId: "claude-sonnet-4-6",
              summary: "Anthropic · claude-sonnet-4-6 ready",
            },
        gitCheck,
      },
    };
  };
}

function createPluginsStripUiEntryOverride(): MockRouteOverride {
  return (ctx) => {
    if (ctx.method !== "GET" || ctx.pathname !== "/v1/plugins") return null;
    const plugins = ctx.state.plugins.map(({ uiEntry: _ignored, ...rest }) => rest);
    return {
      body: {
        plugins,
        available: ctx.state.availablePlugins,
      },
    };
  };
}

// =============================================================================
// Phase Mock Module Export
// =============================================================================

let activeDisposers: Array<() => void> = [];

function applyTogglesAndSlots(toggles: Readonly<Record<string, string>>) {
  const thermyState: ThermyStateToggle =
    toggles.thermyState === "no-model" || toggles.thermyState === "disabled"
      ? toggles.thermyState
      : "ready";
  const surfaceStyle: SurfaceStyleToggle =
    toggles.surfaceStyle === "glass" || toggles.surfaceStyle === "crisp"
      ? toggles.surfaceStyle
      : "cozy";

  toggleState = { thermyState, surfaceStyle };
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surfaceStyle;
  }

  for (const dispose of activeDisposers) dispose();
  activeDisposers = [];
  unregisterPlugin("thermy");

  if (thermyState !== "disabled") {
    const disposeTab = registerTab({
      id: "thermy",
      label: "Thermy",
      pluginName: "thermy",
      iconNode: (
        <span className="inline-flex size-4 shrink-0 items-center justify-center [&>svg]:size-4">
          <Thermy size="small" />
        </span>
      ),
      navSection: "primary",
      navOrder: 15,
      suppressesCorner: true,
      layout: "workbench",
      showInNav: true,
      render: (tabCtx) => <MainThermyChatScreen navigate={tabCtx.navigate} />,
    });

    const disposeGuided = registerSlot({
      id: "thermy-campaign-guided",
      slot: "campaign.guided",
      pluginName: "thermy",
      label: "Thermy",
      iconNode: <Thermy size="small" />,
      suppressesCorner: true,
      ready: thermyState === "ready",
      statusNote:
        thermyState === "no-model" ? "Connect a provider in Setup › Providers" : undefined,
      order: 10,
      render: (slotCtx) =>
        slotCtx.guidedCampaignContext ? (
          <ThermyCampaignGuidedPane
            ctx={slotCtx.guidedCampaignContext}
            navigate={slotCtx.navigate}
          />
        ) : null,
    });

    const disposeCorner = registerSlot({
      id: "thermy-corner",
      slot: "shell.corner",
      pluginName: "thermy",
      order: 10,
      render: (slotCtx) => <ThermyCornerSurface slotCtx={slotCtx} />,
    });

    activeDisposers.push(disposeTab, disposeGuided, disposeCorner);
  }

  emitStore();
}

const newCampaignV3MockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    return [createDryRunOverride(toggles), createPluginsStripUiEntryOverride()];
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    applyTogglesAndSlots(ctx.toggles);
    return () => {
      for (const dispose of activeDisposers) dispose();
      activeDisposers = [];
      unregisterPlugin("thermy");
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    applyTogglesAndSlots(ctx.toggles);
  },
};

export default newCampaignV3MockModule;
