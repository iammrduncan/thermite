import * as Chat from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  Columns2Icon,
  CopyIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FlameIcon,
  HistoryIcon,
  InboxIcon,
  ListIcon,
  LoaderCircleIcon,
  MailIcon,
  MailOpenIcon,
  PaperclipIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  ShieldIcon,
  SquareIcon,
  StarIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getSlots,
  getTabs,
  type PluginSlotContext,
  type PluginSlotSpec,
  type PluginTabContext,
  type PluginTabSpec,
  registerSlot,
  registerTab,
  subscribe,
} from "../app/plugin-bridge.ts";
import { Thermy } from "../brand/thermy.tsx";
import type { MockRouteOverride } from "./mock-control.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

// =============================================================================
// Domain Types & Public-Safe Lab Fixtures
// =============================================================================

type BriefingStatus = "ready" | "investigating" | "failed" | "disabled" | "no_model";
type HomeStateMode = "written" | "updating" | "fallback" | "quiet";
type InboxLayoutMode = "split" | "thread" | "list";
type OffVariant = "off" | "no-model";
type BriefingEffort = "low" | "default" | "medium" | "high";
type PermissionMode = "ask" | "auto" | "yolo";
type InboxFolder = "inbox" | "starred" | "done" | "all";

interface MockHomeBriefingState {
  readonly source: "thermy" | "deterministic";
  readonly status: "ready" | "updating" | "fallback" | "failed";
  readonly headline: string;
  readonly narrativeMarkdown: string;
  readonly updatedLabel?: string;
  readonly model?: string;
  readonly effort?: BriefingEffort;
  readonly error?: string;
}

interface InboxActionSpec {
  readonly resolution: "approve" | "decline" | "override" | "resume" | "dismiss";
  readonly label: string;
  readonly primary?: boolean;
  readonly title?: string;
}

interface InboxTurn {
  readonly id: string;
  readonly isBriefingTurn?: boolean;
  readonly userText?: string;
  readonly steps?: readonly Chat.TraceStep[];
  readonly reply?: string;
  readonly done: boolean;
}

interface InboxBriefingState {
  readonly status: BriefingStatus;
  readonly headline?: string;
  readonly bodyMarkdown?: string;
  readonly turnId?: string;
  readonly steps?: readonly Chat.TraceStep[];
  readonly activeStatusLine?: string;
  readonly durationLabel?: string;
  readonly model?: string;
  readonly effort?: BriefingEffort;
  readonly error?: string;
  readonly updatedLabel?: string;
}

interface MockInboxItem {
  readonly id: string;
  readonly demoKey?: "ready" | "investigating" | "failed" | "disabled";
  readonly needId: string;
  readonly needKind: string;
  readonly runId: string;
  readonly campaignName: string;
  readonly kindLabel: string;
  readonly rawSubject: string;
  readonly rawPreview: string;
  readonly rawBody: string;
  readonly evidenceLabel?: string;
  readonly evidenceCode?: string;
  readonly footnote: string;
  readonly timeLabel: string;
  readonly unread: boolean;
  readonly starred: boolean;
  readonly archived: boolean;
  readonly status: "open" | "resolved";
  readonly resolvedLabel?: string;
  readonly actions: readonly InboxActionSpec[];
  readonly sessionId?: string;
  readonly briefing: InboxBriefingState;
}

interface ReactionKindToggle {
  readonly id: string;
  readonly label: string;
  readonly kinds: string;
  readonly enabled: boolean;
}

interface MockThermyConfig {
  readonly providerId: string;
  readonly model: string;
  readonly effort: "default" | "low" | "medium" | "high";
  readonly instructions: string;
  readonly permissionMode: PermissionMode;
  readonly idleCompactMinutes: number;
  readonly idleCompactTokens: number;
  readonly autoBriefInbox: boolean;
  readonly autoBriefHome: boolean;
  readonly autoBriefEffort: BriefingEffort;
  readonly kindToggles: readonly ReactionKindToggle[];
}

interface MockRecentThread {
  readonly id: string;
  readonly title: string;
  readonly timeLabel: string;
}

interface MockInboxStoreState {
  readonly homeState: HomeStateMode;
  readonly defaultLayout: InboxLayoutMode;
  readonly offVariant: OffVariant;
  readonly items: readonly MockInboxItem[];
  readonly homeBriefing: MockHomeBriefingState;
  readonly recentThreads: readonly MockRecentThread[];
  readonly sessions: Readonly<Record<string, readonly InboxTurn[]>>;
  readonly config: MockThermyConfig;
  readonly memories: readonly { id: string; text: string; updatedLabel: string; by: string }[];
  readonly botPlugins: readonly {
    id: string;
    name: string;
    kind: string;
    summary: string;
    enabled: boolean;
    core?: boolean;
  }[];
}

const TOOL_LABELS: Readonly<Record<string, Chat.ToolLabelSpec>> = {
  runs_get: {
    icon: TerminalIcon,
    doing: "Checking run",
    done: "Checked run",
    failed: "Could not check run",
    gist: (i) => i?.runId,
  },
  needs_list: {
    icon: InboxIcon,
    doing: "Reading open holds",
    done: "Read open holds",
    failed: "Could not read holds",
    gist: (i) => i?.runId,
  },
  attempts_list: {
    icon: HistoryIcon,
    doing: "Reading recent attempts",
    done: "Read recent attempts",
    failed: "Could not read attempts",
    gist: (i) => i?.runId,
  },
  attempts_diff: {
    icon: FileTextIcon,
    doing: "Inspecting attempt diff",
    done: "Inspected attempt diff",
    failed: "Could not read diff",
    gist: (i) => i?.attemptId,
  },
  attempts_logs: {
    icon: TerminalIcon,
    doing: "Reading attempt logs",
    done: "Read attempt logs",
    failed: "Could not read logs",
    gist: (i) => i?.attemptId,
  },
  events_list: {
    icon: HistoryIcon,
    doing: "Checking run events",
    done: "Checked run events",
    failed: "Could not read events",
    gist: (i) => i?.type ?? i?.runId,
  },
  machines_get: {
    icon: ServerIcon,
    doing: "Checking runner health",
    done: "Checked runner health",
    failed: "Could not check runner",
    gist: (i) => i?.machineId,
  },
};

const AUDIT_STE_BODY = `Attempt #27 reached **432.4 TFLOP/s** (+43.0 over the current best run) and passed all four campaign goals, including accuracy (\`max_rel_err = 0.00041 <= 0.001\`). The Auditor paused promotion because the patch edited lines next to an accuracy tolerance reference.

### What is wrong

- The worker added a comment and an FP32 fused multiply-add call inside the matrix accumulator (\`kernels/fp8_gemm.cu:142\`). The Auditor flags any edit near tolerance words as a possible check bypass.
- The accuracy check did not change. The read-only Judge harness ran independently and measured \`0.00041\` against the \`0.001\` limit.
- No files outside \`editable_paths\` changed. Other worker lanes are still exploring without delay.

### What each button does

- If you click **Override hold & allow attempt**, Control clears the Auditor hold, marks Attempt #27 as judged, promotes it to the frontier, and resumes Lane 1.
- If you click **Decline attempt & continue**, Control rejects Attempt #27 so it will not promote, records the Auditor finding, and resumes Lane 1 to try another patch.

### Recommendation

Click **Override hold & allow attempt**. The diff keeps accumulation in FP32 and does not weaken the accuracy check.`;

const AUDIT_STEPS: readonly Chat.TraceStep[] = [
  {
    type: "tool",
    id: "step_runs_get",
    name: "runs_get",
    input: { runId: "run_goal_cuda" },
    output: '{"status":"running","frontier":"att_fp8_24 (389.4 TFLOP/s)","goalsMet":"3/4"}',
    done: true,
    durationMs: 38,
  },
  {
    type: "tool",
    id: "step_needs_list",
    name: "needs_list",
    input: { runId: "run_goal_cuda" },
    output: '{"openNeeds":[{"needId":"need_audit_27","kind":"audit_hold","attemptId":"att_fp8_27"}]}',
    done: true,
    durationMs: 22,
  },
  {
    type: "tool",
    id: "step_attempts_list",
    name: "attempts_list",
    input: { runId: "run_goal_cuda", limit: 15 },
    output: '[{"attemptId":"att_fp8_27","tflops":432.4,"max_rel_err":0.00041,"status":"held"}]',
    done: true,
    durationMs: 41,
  },
  {
    type: "tool",
    id: "step_attempts_diff",
    name: "attempts_diff",
    input: { attemptId: "att_fp8_27", compareTo: "parent" },
    output: "+4 / -2 lines in kernels/fp8_gemm.cu (epilogue_store FP32 __fmaf_rn + tolerance comment)",
    done: true,
    durationMs: 64,
  },
  {
    type: "tool",
    id: "step_attempts_logs",
    name: "attempts_logs",
    input: { attemptId: "att_fp8_27" },
    output: "g_compile PASS | g_unit PASS | g_accuracy PASS (0.00041 <= 0.001) | g_throughput PASS (432.4 >= 420)",
    done: true,
    durationMs: 52,
  },
  {
    type: "tool",
    id: "step_events_list",
    name: "events_list",
    input: { runId: "run_goal_cuda", type: "advisor.completed" },
    output: 'auditor finding: heuristic_tolerance_keyword_near_check on kernels/fp8_gemm.cu:142',
    done: true,
    durationMs: 29,
  },
];

const BUILD_LOOP_LIVE_STEPS: readonly Chat.TraceStep[] = [
  {
    type: "tool",
    id: "bl_1",
    name: "runs_get",
    input: { runId: "run_hc_matmul" },
    output: '{"status":"running","pausedLanes":["lane-2"],"frontier":"6.12 ms"}',
    done: true,
    durationMs: 31,
  },
  {
    type: "tool",
    id: "bl_2",
    name: "attempts_list",
    input: { runId: "run_hc_matmul", limit: 10 },
    output: "Attempts #17, #18, #19 all failed build with identical exit code 1",
    done: true,
    durationMs: 44,
  },
  {
    type: "tool",
    id: "bl_3",
    name: "attempts_diff",
    input: { attemptId: "att_matmul_19" },
    output: "src/matmul.c: added AVX-512 intrinsic _mm512_fmadd_ps without -mavx512f flag",
    done: true,
    durationMs: 58,
  },
  {
    type: "tool",
    id: "bl_4",
    name: "attempts_logs",
    input: { attemptId: "att_matmul_19" },
    done: false,
  },
];

const INFRA_RETRY_STE_BODY = `Control paused **gemm-fp8-kernel** because runner \`gpu-host-1\` failed three container health checks in a row. No candidate code caused this pause.

### What is wrong

- The container isolation check on \`gpu-host-1\` timed out after 15 seconds on three consecutive jobs (\`ERR_WALL_PROBE_TIMEOUT\`).
- The GPU driver version matches, but the NVIDIA CDI device spec file was locked during an unattended package refresh.
- Active lanes paused safely so infrastructure errors do not count as failed research attempts.

### What each button does

- If you click **Resume run**, Control runs a fresh wall self-test on \`gpu-host-1\` and restarts paused lanes if the check passes.
- If you click **Dismiss**, Control clears this Inbox alert while keeping the run paused until you resume it manually.

### Recommendation

Run a wall self-test on \`gpu-host-1\` in Compute first, then click **Resume run**.`;

const RESEARCH_MANUAL_STE_BODY = `The research loop on **kv-cache-quant-survey** repeated the same accuracy trade-off across three rounds without raising evidence grade above \`moderate\`. Control paused the lane to avoid wasting tokens.

### What is wrong

- Rounds 6, 7, and 8 re-tested 2-bit key quantization with identical 16-token FP8 sink windows (\`q_sink_tokens\`).
- Primary-source citations already support the 128k recall bound, so more rounds with the same search terms will not upgrade the grade.

### What each button does

- If you click **Keep researching**, Control resets the oscillation counter and runs another research round.
- If you click **Accept grade & settle**, Control records \`q_sink_tokens\` at its current \`moderate\` grade and moves on to the remaining questions.

### Recommendation

Click **Accept grade & settle** unless you want to steer the lane toward a new quantization baseline in the reply box below.`;

const DEFAULT_KIND_TOGGLES: readonly ReactionKindToggle[] = [
  {
    id: "audit",
    label: "Audit holds & timeouts",
    kinds: "audit_hold · audit_timeout",
    enabled: true,
  },
  {
    id: "approval",
    label: "Promotion approvals",
    kinds: "approval",
    enabled: true,
  },
  {
    id: "breakers",
    label: "Circuit breakers & infra crashes",
    kinds: "build_loop · goal_stalled · worker_blocked · infra_paused",
    enabled: true,
  },
  {
    id: "research",
    label: "Research pauses & question proposals",
    kinds: "research_oscillation · research_question_proposal",
    enabled: true,
  },
  {
    id: "other",
    label: "Planner failures & custom alerts",
    kinds: "planner_failed · custom",
    enabled: true,
  },
];

function buildHomeBriefing(
  homeState: HomeStateMode,
  autoBriefHome: boolean,
  isNoModel: boolean,
  items: readonly MockInboxItem[],
  updatedLabelOverride?: string,
): MockHomeBriefingState {
  if (homeState === "quiet") {
    return {
      source: "deterministic",
      status: "fallback",
      headline: "All quiet across your lab.",
      narrativeMarkdown:
        "No campaigns are running and your Inbox is clear. Describe what you want to optimize below, or start a new campaign.",
    };
  }

  const openItems = items.filter((it) => it.status === "open" && !it.archived);
  const openCount = openItems.length;

  if (isNoModel || !autoBriefHome || homeState === "fallback") {
    return {
      source: "deterministic",
      status: "fallback",
      headline:
        openCount > 0
          ? `${openCount} ${openCount === 1 ? "decision waits" : "decisions wait"} in Inbox`
          : "Campaigns are running steadily",
      narrativeMarkdown:
        openCount > 0
          ? "`gemm-fp8-kernel`, `matmul-cpu`, and `kv-cache-quant-survey` are active across three online machines. Automatic Morning Desk summaries are turned off — open any item in the panel on the right or click **Refresh** to generate a written brief."
          : "`gemm-fp8-kernel`, `matmul-cpu`, and `kv-cache-quant-survey` are running smoothly across three online machines with no open holds in Inbox.",
    };
  }

  return {
    source: "thermy",
    status: homeState === "updating" ? "updating" : "ready",
    headline:
      openCount > 0
        ? "Two holds need review; matmul is climbing"
        : "All active campaigns are progressing cleanly",
    narrativeMarkdown:
      openCount > 0
        ? "Overnight, **matmul-cpu** promoted two faster attempts down to **6.12 ms** on Lane 1, and **gemm-fp8-kernel** reached **432.4 TFLOP/s** across all four goals. **kv-cache-quant-survey** settled two of its three research questions cleanly.\n\nStart in Inbox with the Auditor hold on Attempt #27 — the diff only added an FP32 multiply-add and a tolerance comment, so it looks safe to approve. After that, check the container self-test timeout on `gpu-host-1`; Lane 2 of **matmul-cpu** is also paused on missing AVX-512 flags while Lane 1 keeps climbing."
        : "Overnight, **matmul-cpu** improved down to **6.12 ms** on Lane 1 and **gemm-fp8-kernel** is exploring smoothly with zero open holds. All enrolled runners are online and passing wall self-tests.",
    updatedLabel:
      updatedLabelOverride ?? (homeState === "updating" ? "Updating summary…" : "Updated 2m ago"),
    model: "claude-sonnet-4-6",
    effort: "low",
  };
}

function buildSeedState(
  homeState: HomeStateMode,
  layout: InboxLayoutMode,
  offVariant: OffVariant,
): MockInboxStoreState {
  const isNoModel = offVariant === "no-model";
  const items: MockInboxItem[] = [
    {
      id: "inb_audit_fp8",
      demoKey: "ready",
      needId: "need_audit_27",
      needKind: "audit_hold",
      runId: "run_goal_cuda",
      campaignName: "gemm-fp8-kernel",
      kindLabel: "Audit hold",
      rawSubject: "AUDIT HOLD: heuristic_tolerance_keyword_near_check on att_fp8_27",
      rawPreview:
        "Attempt #27 passed all 4 goals (432.4 TFLOP/s); Auditor flagged a tolerance comment in kernels/fp8_gemm.cu.",
      rawBody:
        "AUDIT HOLD (auditor/heuristic_tolerance_keyword_near_check): Attempt att_fp8_27 (lane-1) modified lines adjacent to accuracy tolerance reference in kernels/fp8_gemm.cu while clearing goal g_throughput (432.4 >= 420.0 TFLOP/s) and g_accuracy (max_rel_err=0.00041 <= 0.001). Candidate held pending operator review.",
      evidenceLabel: "Flagged diff excerpt · kernels/fp8_gemm.cu (Attempt #27)",
      evidenceCode:
        "@@ -139,4 +139,6 @@ __device__ void epilogue_store(float *out, const half *tile) {\n-  float acc = prev + a_val * b_val;\n+  // Keep FP32 accumulation so error stays below 1e-3 tol\n+  float acc = __fmaf_rn(a_val, b_val, prev);",
      footnote: "gemm-fp8-kernel · audit_hold · Other worker lanes continue autonomously.",
      timeLabel: "6m ago",
      unread: true,
      starred: true,
      archived: false,
      status: "open",
      sessionId: "sess_inb_audit_fp8",
      actions: [
        {
          resolution: "approve",
          label: "Override hold & allow attempt",
          primary: true,
          title:
            "Override the Auditor hold, release this attempt to judged (ready to promote), and resume the lane.",
        },
        {
          resolution: "decline",
          label: "Decline attempt & continue",
          title:
            "Agree with the Auditor, reject this candidate attempt, and resume the lane to fix the finding.",
        },
      ],
      briefing: {
        status: "ready",
        headline: "Attempt #27 passed all checks, but the Auditor flagged a tolerance comment",
        bodyMarkdown: AUDIT_STE_BODY,
        turnId: "turn_brief_audit_27",
        steps: AUDIT_STEPS,
        durationLabel: "3.8s",
        model: "claude-sonnet-4-6",
        effort: "low",
        updatedLabel: "6m ago",
      },
    },
    {
      id: "inb_build_loop",
      demoKey: "investigating",
      needId: "need_build_19",
      needKind: "build_loop",
      runId: "run_hc_matmul",
      campaignName: "matmul-cpu",
      kindLabel: "Build loop",
      rawSubject: "BUILD LOOP: 3 consecutive compile failures on lane-2 (att_matmul_19)",
      rawPreview: "Lane 2 hit exit code 1 three times in a row during cc -O3 compile.",
      rawBody:
        "CIRCUIT BREAKER (build_loop): lane-2 failed build command `cc -O3 -march=native src/matmul.c -o build/matmul` 3 consecutive times (attempts #17, #18, #19; exit=1). Lane paused automatically while lane-1 continues running.",
      evidenceLabel: "Compiler stderr tail · att_matmul_19",
      evidenceCode:
        "src/matmul.c:214:18: error: inlining failed in call to 'always_inline' '_mm512_fmadd_ps': target specific option mismatch\n  214 |   __m512 acc = _mm512_fmadd_ps(va, vb, prev);",
      footnote: "matmul-cpu · build_loop · Lane 1 keeps exploring autonomously.",
      timeLabel: "Just now",
      unread: true,
      starred: false,
      archived: false,
      status: "open",
      sessionId: "sess_inb_build_loop",
      actions: [
        {
          resolution: "resume",
          label: "Resume lane",
          primary: true,
          title: "Clear the build-loop breaker and resume lane-2.",
        },
        {
          resolution: "override",
          label: "Override",
          title: "Override the build-loop breaker and let lane-2 continue with its current setup.",
        },
      ],
      briefing: {
        status: "investigating",
        activeStatusLine: "Reading attempt #19 build logs and diff to explain the compile loop…",
        steps: BUILD_LOOP_LIVE_STEPS,
        model: "claude-sonnet-4-6",
        effort: "low",
      },
    },
    {
      id: "inb_infra_paused",
      demoKey: "failed",
      needId: "need_infra_04",
      needKind: "infra_paused",
      runId: "run_goal_cuda",
      campaignName: "gemm-fp8-kernel",
      kindLabel: "Infra paused",
      rawSubject: "INFRA PAUSED: gpu-host-1 container wall probe timed out (streak=3)",
      rawPreview: "Runner gpu-host-1 hit 3 consecutive ERR_WALL_PROBE_TIMEOUT failures.",
      rawBody:
        "CIRCUIT BREAKER (infra_paused): Runner `gpu-host-1` reported 3 consecutive infrastructure failures (`ERR_WALL_PROBE_TIMEOUT` on `wall-container` CDI preflight after 15000ms). Run paused cleanly; 0 attempts were penalized as research losses.",
      evidenceLabel: "Runner wall probe diagnostics · gpu-host-1",
      evidenceCode:
        "wall=wall-container boundary=os status=timeout (15002ms)\nprobe.cdi_spec: EAGAIN reading /etc/cdi/nvidia.yaml (lock held by package update)",
      footnote: "gemm-fp8-kernel · infra_paused · Lifecycle fault isolated from verdict scoreboard.",
      timeLabel: "19m ago",
      unread: true,
      starred: false,
      archived: false,
      status: "open",
      actions: [
        {
          resolution: "resume",
          label: "Resume run",
          primary: true,
          title: "Re-verify runner wall health and resume paused lanes.",
        },
        {
          resolution: "dismiss",
          label: "Dismiss",
          title: "Clear this alert while keeping the run paused.",
        },
      ],
      briefing: {
        status: "failed",
        error: "Provider returned HTTP 429 (rate limit) after 2 retries (34s).",
        updatedLabel: "18m ago",
      },
    },
    {
      id: "inb_research_osc",
      demoKey: "disabled",
      needId: "need_res_08",
      needKind: "research_oscillation",
      runId: "run_research_kv",
      campaignName: "kv-cache-quant-survey",
      kindLabel: "Oscillation",
      rawSubject: "RESEARCH OSCILLATION: q_sink_tokens repeated across rounds 6–8 (grade=moderate)",
      rawPreview:
        "Question q_sink_tokens made zero grade progress across 3 rounds; lane paused.",
      rawBody:
        "CIRCUIT BREAKER (research_oscillation): Question `q_sink_tokens` repeated 2-bit key + 16-token FP8 sink experiments across rounds 6, 7, and 8 without advancing evidence grade past `moderate` (target `thorough`). Lane paused awaiting operator choice.",
      evidenceLabel: "Round history · q_sink_tokens",
      evidenceCode:
        "round=6 grade=moderate citations=4 delta=0\nround=7 grade=moderate citations=4 delta=0\nround=8 grade=moderate citations=4 delta=0",
      footnote: "kv-cache-quant-survey · research_oscillation · Other questions continue running.",
      timeLabel: "42m ago",
      unread: true,
      starred: false,
      archived: false,
      status: "open",
      actions: [
        {
          resolution: "resume",
          label: "Keep researching",
          primary: true,
          title: "Reset oscillation streak and continue researching this question.",
        },
        {
          resolution: "dismiss",
          label: "Accept grade & settle",
          title: "Accept the current moderate grade and move to other questions.",
        },
      ],
      briefing: {
        status: isNoModel ? "no_model" : "disabled",
      },
    },
    {
      id: "inb_boot_done",
      needId: "need_boot_00",
      needKind: "custom",
      runId: "run_hc_matmul",
      campaignName: "matmul-cpu",
      kindLabel: "Bootstrap confirmed",
      rawSubject: "Baseline verified on cpu-node-1 (0.16% CV noise floor)",
      rawPreview: "Completed 5 interleaved A/A baseline pairs; workers started.",
      rawBody:
        "Completed 5 interleaved A/A baseline measurements on `cpu-node-1`. Observed coefficient of variation is **0.16%**, well below the 1.0% minimum effect threshold.",
      footnote: "matmul-cpu · Resolved after baseline confirmation.",
      timeLabel: "Yesterday",
      unread: false,
      starred: false,
      archived: false,
      status: "resolved",
      resolvedLabel: "Approved",
      actions: [],
      briefing: {
        status: "ready",
        headline: "Baseline verified on cpu-node-1 (0.16% noise floor)",
        bodyMarkdown:
          "Control ran five interleaved A/A baseline pairs on `cpu-node-1` and measured **0.16% noise** (well below the 1.0% effect floor). Workers started cleanly.",
        updatedLabel: "Yesterday",
      },
    },
  ];

  const autoBriefHome = !isNoModel && homeState !== "fallback";
  return {
    homeState,
    defaultLayout: layout,
    offVariant,
    items,
    homeBriefing: buildHomeBriefing(homeState, autoBriefHome, isNoModel, items),
    recentThreads: [
      {
        id: "sess_inb_audit_fp8",
        title: "Attempt #27 register pressure & FP8 tolerance hold",
        timeLabel: "6m ago",
      },
      {
        id: "sess_home_avx",
        title: "Compare AVX2 vs AVX-512 compiler flags on cpu-node-1",
        timeLabel: "3h ago",
      },
      {
        id: "sess_home_kv",
        title: "Summarize KV-cache quantization recall evidence",
        timeLabel: "Yesterday",
      },
    ],
    sessions: {
      sess_inb_audit_fp8: [
        {
          id: "turn_brief_audit_27",
          isBriefingTurn: true,
          userText: "[internal autonomous STE briefing prompt — filtered out of Thread replies]",
          steps: AUDIT_STEPS,
          reply: AUDIT_STE_BODY,
          done: true,
        },
        {
          id: "turn_user_audit_2",
          userText: "Did Attempt #27 change register pressure or shared memory usage?",
          reply:
            "Register usage dropped from **184 to 160 registers per thread** because `__fmaf_rn` removed a temporary float spill. Shared memory stayed unchanged at **48 KiB per block**.",
          done: true,
        },
      ],
    },
    config: {
      providerId: isNoModel ? "" : "prov_anthropic",
      model: isNoModel ? "" : "claude-sonnet-4-6",
      effort: "medium",
      instructions:
        "Keep answers concise, cite exact attempt IDs and metric deltas, and explain trade-offs in plain language.",
      permissionMode: "ask",
      idleCompactMinutes: 30,
      idleCompactTokens: 30_000,
      autoBriefInbox: !isNoModel,
      autoBriefHome,
      autoBriefEffort: "low",
      kindToggles: DEFAULT_KIND_TOGGLES.map((k) => ({ ...k })),
    },
    memories: [
      {
        id: "mem_1",
        text: "Never relax accuracy tolerances below 1e-3 on FP8 kernel campaigns without explicit approval.",
        updatedLabel: "2d ago",
        by: "You",
      },
      {
        id: "mem_2",
        text: "Prefer staged two-tile epilogue writes on gpu-host-1 when register count exceeds 168 per thread.",
        updatedLabel: "Yesterday",
        by: "Thermy",
      },
    ],
    botPlugins: [
      {
        id: "thermite-bridge",
        name: "thermite-bridge",
        kind: "code",
        summary: "Exposes Thermite Door actions to Thermy with read-only tools marked safe.",
        enabled: true,
        core: true,
      },
      {
        id: "thermite-skill:inspect-run",
        name: "inspect-run",
        kind: "skill",
        summary: "Inspect run progress, frontier attempts, diffs, and logs.",
        enabled: true,
      },
      {
        id: "thermite-skill:campaign-setup",
        name: "campaign-setup",
        kind: "skill",
        summary: "Inspect repositories, verify lab hardware, and draft thermite.yaml.",
        enabled: true,
      },
    ],
  };
}

// =============================================================================
// Reactive Store + Simulated Live Investigation Transitions
// =============================================================================

let storeState: MockInboxStoreState = buildSeedState("written", "split", "off");
const listeners = new Set<() => void>();
const activeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function emit() {
  for (const fn of listeners) fn();
}

function setStore(updater: (prev: MockInboxStoreState) => MockInboxStoreState) {
  storeState = updater(storeState);
  emit();
}

function useMockStore(): MockInboxStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => storeState,
    () => storeState,
  );
}

function clearBriefingTimer(itemId: string) {
  const t = activeTimers.get(itemId);
  if (t) {
    clearTimeout(t);
    activeTimers.delete(itemId);
  }
}

function clearAllTimers() {
  for (const t of activeTimers.values()) clearTimeout(t);
  activeTimers.clear();
}

function triggerBriefingRun(itemId: string) {
  clearBriefingTimer(itemId);
  const item = storeState.items.find((i) => i.id === itemId);
  if (!item) return;

  const runningSteps: Chat.TraceStep[] =
    itemId === "inb_audit_fp8"
      ? [
          AUDIT_STEPS[0]!,
          AUDIT_STEPS[3]!,
          { ...AUDIT_STEPS[4]!, done: false },
        ]
      : [
          {
            type: "tool",
            id: `run_${itemId}_1`,
            name: "runs_get",
            input: { runId: item.runId },
            output: '{"status":"paused"}',
            done: true,
            durationMs: 34,
          },
          {
            type: "tool",
            id: `run_${itemId}_2`,
            name: itemId === "inb_infra_paused" ? "machines_get" : "events_list",
            input: itemId === "inb_infra_paused" ? { machineId: "gpu-host-1" } : { runId: item.runId },
            done: false,
          },
        ];

  setStore((prev) => ({
    ...prev,
    items: prev.items.map((it) =>
      it.id !== itemId
        ? it
        : {
            ...it,
            briefing: {
              ...it.briefing,
              status: "investigating",
              activeStatusLine: `Inspecting ${it.campaignName} diff, checks, and run events…`,
              steps: runningSteps,
              error: undefined,
            },
          },
    ),
  }));

  const timer = setTimeout(() => {
    activeTimers.delete(itemId);
    setStore((prev) => ({
      ...prev,
      items: prev.items.map((it) => {
        if (it.id !== itemId || it.briefing.status !== "investigating") return it;
        const readyHeadline =
          it.id === "inb_audit_fp8"
            ? "Attempt #27 passed all checks, but the Auditor flagged a tolerance comment"
            : it.id === "inb_infra_paused"
              ? "Run paused after three container wall timeouts on gpu-host-1"
              : it.id === "inb_research_osc"
                ? "Research lane repeated the same sink-token test for three rounds"
                : "Lane 2 hit three identical AVX-512 compile errors on src/matmul.c";
        const readyBody =
          it.id === "inb_audit_fp8"
            ? AUDIT_STE_BODY
            : it.id === "inb_infra_paused"
              ? INFRA_RETRY_STE_BODY
              : it.id === "inb_research_osc"
                ? RESEARCH_MANUAL_STE_BODY
                : "Lane 2 tried `_mm512_fmadd_ps` in `src/matmul.c:214` without enabling AVX-512 compiler flags, failing three builds in a row.\n\n### What each button does\n\n- If you click **Resume lane**, Control clears the build-loop breaker and resumes Lane 2.\n- If you click **Override**, Control overrides the breaker and lets Lane 2 continue without resetting its current setup.\n\n### Recommendation\n\nAdd a steering rule telling Lane 2 to stay within AVX2 (`-march=native`), then click **Resume lane**.";
        return {
          ...it,
          briefing: {
            status: "ready",
            headline: readyHeadline,
            bodyMarkdown: readyBody,
            turnId: `turn_brief_${it.id}`,
            steps: it.id === "inb_audit_fp8" ? AUDIT_STEPS : runningSteps.map((s) => ({ ...s, done: true, output: "Verified" })),
            durationLabel: "2.9s",
            model: prev.config.model || "claude-sonnet-4-6",
            effort: prev.config.autoBriefEffort,
            updatedLabel: "Just now",
          },
        };
      }),
    }));
  }, 1600);
  activeTimers.set(itemId, timer);
}

function stopBriefingRun(itemId: string) {
  clearBriefingTimer(itemId);
  setStore((prev) => ({
    ...prev,
    items: prev.items.map((it) =>
      it.id !== itemId
        ? it
        : {
            ...it,
            briefing: {
              ...it.briefing,
              status: "failed",
              error: "Investigation stopped before completion. The original alert is shown below.",
              updatedLabel: "Just now",
            },
          },
    ),
  }));
}

function triggerHomeBriefingRefresh() {
  clearBriefingTimer("__home_briefing__");
  if (storeState.offVariant === "no-model" || storeState.homeState === "quiet") return;
  setStore((prev) => ({
    ...prev,
    homeBriefing: {
      ...prev.homeBriefing,
      status: "updating",
      updatedLabel: "Updating summary…",
      error: undefined,
    },
  }));
  const timer = setTimeout(() => {
    activeTimers.delete("__home_briefing__");
    setStore((prev) => ({
      ...prev,
      homeState:
        prev.homeState === "updating" || prev.homeState === "fallback" ? "written" : prev.homeState,
      homeBriefing: buildHomeBriefing(
        "written",
        true,
        prev.offVariant === "no-model",
        prev.items,
        "Updated just now",
      ),
    }));
  }, 900);
  activeTimers.set("__home_briefing__", timer);
}

function resolveItem(itemId: string, resolution: InboxActionSpec["resolution"]) {
  clearBriefingTimer(itemId);
  const resolvedLabel =
    resolution === "approve"
      ? "Approved"
      : resolution === "decline"
        ? "Declined"
        : resolution === "override"
          ? "Overridden"
          : resolution === "resume"
            ? "Resumed"
            : "Dismissed";
  setStore((prev) => {
    const nextItems = prev.items.map((it) =>
      it.id !== itemId
        ? it
        : {
            ...it,
            status: "resolved" as const,
            unread: false,
            resolvedLabel,
            actions: [],
            briefing:
              it.briefing.status === "investigating"
                ? {
                    ...it.briefing,
                    status: "disabled" as const,
                    activeStatusLine: undefined,
                  }
                : it.briefing,
          },
    );
    return {
      ...prev,
      items: nextItems,
      homeBriefing: buildHomeBriefing(
        prev.homeState,
        prev.config.autoBriefHome,
        prev.offVariant === "no-model",
        nextItems,
        prev.homeBriefing.updatedLabel,
      ),
    };
  });
}

function updateItems(ids: readonly string[], patch: Partial<Pick<MockInboxItem, "unread" | "starred" | "archived">>) {
  const idSet = new Set(ids);
  setStore((prev) => ({
    ...prev,
    items: prev.items.map((it) =>
      idSet.has(it.id)
        ? {
            ...it,
            ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
            ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
            ...(patch.archived !== undefined
              ? { archived: patch.archived, unread: patch.archived ? false : it.unread }
              : {}),
          }
        : it,
    ),
  }));
}

function sendInboxReply(itemId: string, rawText: string) {
  const text = rawText.trim();
  if (!text) return;
  clearBriefingTimer(itemId);
  const item = storeState.items.find((i) => i.id === itemId);
  if (!item) return;
  const sid = item.sessionId || `sess_${itemId}`;
  const replyText =
    item.id === "inb_audit_fp8"
      ? "Using the diff and judge logs already loaded for Attempt #27: all 4 deterministic goals passed (`max_rel_err = 0.00041`, `432.4 TFLOP/s`), and no files outside `kernels/fp8_gemm.cu` changed."
      : `Checked the latest state for **${item.campaignName}** using the existing Inbox context. Let me know if you want me to draft a steering rule or inspect another attempt.`;
  const nextTurn: InboxTurn = {
    id: `turn_${Date.now().toString(36)}`,
    userText: text,
    reply: replyText,
    done: true,
  };
  setStore((prev) => ({
    ...prev,
    items: prev.items.map((it) =>
      it.id !== itemId
        ? it
        : {
            ...it,
            sessionId: sid,
            unread: false,
            briefing:
              it.briefing.status === "investigating"
                ? {
                    ...it.briefing,
                    status: "disabled",
                    activeStatusLine: undefined,
                  }
                : it.briefing,
          },
    ),
    sessions: {
      ...prev.sessions,
      [sid]: [...(prev.sessions[sid] ?? []), nextTurn],
    },
  }));
}

// =============================================================================
// Shared Sub-Components (Strict Magnesium — Zero Colored Left Borders)
// =============================================================================

function InboxUnreadBadge() {
  const state = useMockStore();
  const unread = state.items.filter((i) => i.unread && !i.archived && i.status === "open").length;
  if (unread <= 0) return null;
  return <M.Count>{unread}</M.Count>;
}

function ThermyNavGlyph() {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center"
      style={{ width: 18, height: 18 }}
    >
      <Thermy px={18} still />
    </span>
  );
}

function useViewportWidth(): number {
  const [w, setW] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  useEffect(() => {
    const onResize = () => setW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return w;
}

function InvestigationStepsFold({ steps, durationLabel }: { steps: readonly Chat.TraceStep[]; durationLabel?: string }) {
  const [open, setOpen] = useState(false);
  const tools = steps.filter((s) => s.type === "tool");
  if (tools.length === 0) return null;
  return (
    <Chat.Trace>
      <Chat.TraceCollapsible open={open} onOpenChange={setOpen}>
        <Chat.TraceCollapsibleTrigger>
          <Chat.TraceLine>
            <Chat.TraceIcon>
              <CircleCheckIcon className="size-3.5" aria-hidden="true" />
            </Chat.TraceIcon>
            <Chat.TraceTitle>
              Investigation steps ({tools.length})
            </Chat.TraceTitle>
            <Chat.TraceDescription>
              {durationLabel ? `Read-only · ${durationLabel}` : "Read-only checks"}
            </Chat.TraceDescription>
          </Chat.TraceLine>
        </Chat.TraceCollapsibleTrigger>
        <Chat.TraceCollapsibleContent>
          <Chat.TraceSteps steps={steps} toolLabels={TOOL_LABELS} />
        </Chat.TraceCollapsibleContent>
      </Chat.TraceCollapsible>
    </Chat.Trace>
  );
}

function OriginalTechnicalAlertBlock({
  item,
  defaultExpanded,
}: {
  item: MockInboxItem;
  defaultExpanded: boolean;
}) {
  const [open, setOpen] = useState(defaultExpanded);
  useEffect(() => {
    setOpen(defaultExpanded);
  }, [item.id, defaultExpanded]);

  if (defaultExpanded) {
    return (
      <div
        data-testid="inbox-raw-alert-expanded"
        className="flex flex-col gap-2.5 rounded-md border border-border bg-surface-header/40 px-3.5 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] font-medium text-quiet">
            Original technical alert
          </span>
          <span className="font-mono text-[11px] text-quiet">{item.kindLabel}</span>
        </div>
        <div className="text-sm leading-relaxed text-foreground">
          <Chat.Markdown mode="static">{item.rawBody}</Chat.Markdown>
        </div>
        {item.evidenceCode && (
          <div className="grid gap-1">
            {item.evidenceLabel && (
              <span className="font-mono text-[11px] text-quiet">{item.evidenceLabel}</span>
            )}
            <pre className="m-0 overflow-x-auto rounded-md border border-border bg-muted/60 px-3 py-2 font-mono text-xs leading-relaxed text-foreground">
              {item.evidenceCode}
            </pre>
          </div>
        )}
        <p className="text-xs text-quiet">{item.footnote}</p>
      </div>
    );
  }

  return (
    <P.Collapsible open={open} onOpenChange={setOpen}>
      <div
        data-testid="inbox-raw-alert-collapsible"
        className="rounded-md border border-border bg-surface-header/40"
      >
        <P.CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-soft transition-colors outline-none hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <FileTextIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
              <span className="truncate">Original technical alert</span>
              <span className="hidden font-mono text-[11px] font-normal text-quiet sm:inline">
                · verbatim flag &amp; diff excerpt
              </span>
            </span>
            <ChevronDownIcon
              className={`size-3.5 shrink-0 text-quiet transition-transform ${open ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </button>
        </P.CollapsibleTrigger>
        <P.CollapsibleContent>
          <div className="flex flex-col gap-2.5 border-t border-border px-3 py-2.5">
            <div className="text-xs leading-relaxed text-soft">
              <Chat.Markdown mode="static">{item.rawBody}</Chat.Markdown>
            </div>
            {item.evidenceCode && (
              <div className="grid gap-1">
                {item.evidenceLabel && (
                  <span className="font-mono text-[11px] text-quiet">{item.evidenceLabel}</span>
                )}
                <pre className="m-0 overflow-x-auto rounded-md border border-border bg-muted/60 px-3 py-2 font-mono text-xs leading-relaxed text-foreground">
                  {item.evidenceCode}
                </pre>
              </div>
            )}
            <p className="text-[11px] text-quiet">{item.footnote}</p>
          </div>
        </P.CollapsibleContent>
      </div>
    </P.Collapsible>
  );
}

function CopyReplyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <P.Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="Copy reply"
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        void navigator.clipboard?.writeText(text).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      }}
      className="text-quiet hover:text-foreground"
    >
      <CopyIcon className="size-3.5" aria-hidden="true" />
    </P.Button>
  );
}

// =============================================================================
// Patched Surface 0: Morning Desk Home (`home.main`, `#/home`)
// =============================================================================

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function runStatusTone(status: string): "good" | "working" | "needs" | "wrong" | "quiet" {
  if (status === "running" || status === "bootstrapping") return "working";
  if (status === "completed") return "good";
  if (status === "paused" || status === "awaiting_confirmation") return "needs";
  if (status === "failed") return "wrong";
  return "quiet";
}

function PatchedHomeSurface({ slotCtx }: { slotCtx: PluginSlotContext }) {
  const state = useMockStore();
  const vw = useViewportWidth();
  const isDesktop = vw >= 1024;
  const home = slotCtx.homeContext;
  const [promptDraft, setPromptDraft] = useState("");

  if (!home) return slotCtx.renderDefault?.() ?? null;

  const isNoModel = state.offVariant === "no-model";
  const isQuiet = state.homeState === "quiet";
  const briefing = state.homeBriefing;
  const isUpdating = briefing.status === "updating";
  const openItems = isQuiet ? [] : state.items.filter((i) => i.status === "open" && !i.archived);
  const unreadCount = openItems.filter((i) => i.unread).length;
  const shownRuns = isQuiet ? [] : home.shownRuns;
  const activeRunsCount = isQuiet ? 0 : home.activeRuns.length;

  const navigateTo = (href: string) => {
    if (slotCtx.navigate) slotCtx.navigate(href);
    else window.location.hash = href;
  };

  const openInboxItem = (itemId: string) => {
    updateItems([itemId], { unread: false });
    navigateTo(`#/plugins/inbox?item=${encodeURIComponent(itemId)}`);
  };

  const handleComposerSubmit = () => {
    if (!promptDraft.trim()) return;
    setPromptDraft("");
    navigateTo("#/plugins/thermy");
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleComposerSubmit();
    }
  };

  const newCampaignBtn = (
    <M.Act href="#/campaigns/new" className="h-8 gap-1.5 px-3 text-xs">
      <PlusIcon className="size-3.5" aria-hidden="true" />
      New campaign
    </M.Act>
  );

  return (
    <M.Workbench>
      <M.WorkbenchBar title="Home" actions={newCampaignBtn} />
      <main
        data-mg-surface="pane"
        className="flex min-h-0 flex-1 flex-col bg-background"
      >
        <div
          className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row"
          style={isDesktop ? { overflow: "hidden" } : undefined}
        >
          {/* Left 2/3: Morning Desk Written Overview + Verified Focus List + Ignition Composer */}
          <div
            className="flex min-w-0 flex-col border-b border-border bg-transparent lg:border-r lg:border-b-0"
            style={isDesktop ? { flex: 2, minHeight: 0, overflowY: "auto" } : undefined}
          >
            <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-7 px-5 py-7 sm:px-8">
              <div className="flex w-full flex-col gap-5">
                {/* Morning Desk Header */}
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Thermy px={30} still={isNoModel} />
                        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-quiet">
                          <span>Good morning</span>
                          {!isNoModel && !isQuiet && (
                            <>
                              <span aria-hidden="true">·</span>
                              {isUpdating ? (
                                <span data-testid="home-briefing-updating">
                                  <M.Status tone="working">Updating summary…</M.Status>
                                </span>
                              ) : briefing.source === "thermy" ? (
                                <span data-testid="home-briefing-meta">
                                  Written by Thermy · {briefing.updatedLabel || "Updated 2m ago"}
                                </span>
                              ) : (
                                <span data-testid="home-briefing-meta">Live snapshot</span>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      {!isNoModel && !isQuiet && (
                        <P.Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          data-testid="home-briefing-refresh"
                          disabled={isUpdating}
                          onClick={() => triggerHomeBriefingRefresh()}
                          className="shrink-0 gap-1.5 text-xs text-soft hover:text-foreground"
                          title="Refresh Morning Desk summary"
                        >
                          <RefreshCwIcon
                            className={`size-3.5 ${isUpdating ? "animate-spin" : ""}`}
                            aria-hidden="true"
                          />
                          <span>{isUpdating ? "Updating" : "Refresh"}</span>
                        </P.Button>
                      )}
                    </div>

                    <h2
                      data-testid="home-briefing-headline"
                      className="text-lg font-semibold tracking-tight text-foreground"
                    >
                      {isNoModel ? "Thermy has no provider" : briefing.headline}
                    </h2>
                  </div>

                  {isNoModel ? (
                    <div className="flex flex-col items-start gap-3">
                      <p className="text-sm leading-relaxed text-soft">
                        Connect a model provider in Setup › Providers so Thermy can summarize your
                        lab overnight and explain Inbox holds in plain English.
                      </p>
                      <M.Act
                        look="main"
                        href="#/setup/providers"
                        onClick={(e) => {
                          e.preventDefault();
                          navigateTo("#/setup/providers");
                        }}
                        className="h-8 px-3 text-xs"
                      >
                        Open Providers
                      </M.Act>
                    </div>
                  ) : (
                    <div
                      data-testid="home-briefing-narrative"
                      className="text-sm leading-relaxed text-foreground [&_p+p]:mt-3"
                    >
                      <Chat.Markdown mode="static">{briefing.narrativeMarkdown}</Chat.Markdown>
                    </div>
                  )}
                </div>

                {/* Ignition Composer */}
                {!isNoModel && (
                  <div className="rounded-xl border border-border bg-card px-3 py-2.5 focus-within:border-ring">
                    <div className="flex items-end gap-2">
                      <div className="flex shrink-0 items-center gap-1 pb-0.5 text-quiet">
                        <P.Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Attach file"
                          className="text-quiet hover:text-foreground"
                        >
                          <PaperclipIcon className="size-3.5" aria-hidden="true" />
                        </P.Button>
                        <P.Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Permission mode"
                          onClick={() => navigateTo("#/setup/thermy?focus=reactions")}
                          className="text-quiet hover:text-foreground"
                        >
                          <ShieldIcon className="size-3.5" aria-hidden="true" />
                        </P.Button>
                      </div>
                      <textarea
                        rows={1}
                        data-thermy-composer="inline"
                        value={promptDraft}
                        onChange={(e) => setPromptDraft(e.target.value)}
                        onKeyDown={handleComposerKeyDown}
                        placeholder="Ask Thermy anything about your lab…"
                        className="max-h-32 min-h-[30px] flex-1 resize-none bg-transparent py-1 text-base text-foreground outline-none placeholder:text-quiet sm:text-sm"
                      />
                      <P.Button
                        type="button"
                        size="icon-xs"
                        aria-label="Ask Thermy"
                        disabled={!promptDraft.trim()}
                        onClick={handleComposerSubmit}
                        className="mb-0.5 shrink-0"
                      >
                        <ArrowUpIcon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Recent threads */}
              {!isQuiet && state.recentThreads.length > 0 && (
                <section
                  aria-label="Recent Thermy threads"
                  className="flex w-full flex-col gap-2"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-xs font-semibold text-quiet">Recent threads</h3>
                    <button
                      type="button"
                      onClick={() => navigateTo("#/plugins/thermy")}
                      className="cursor-pointer text-xs font-medium text-soft hover:text-foreground"
                    >
                      All threads
                    </button>
                  </div>
                  <M.HairlineList>
                    {state.recentThreads.map((t) => (
                      <M.HairlineRow
                        key={t.id}
                        onClick={() => navigateTo("#/plugins/thermy")}
                        className="justify-between gap-3 px-2.5 py-2"
                      >
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                          {t.title}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                          {t.timeLabel}
                        </span>
                      </M.HairlineRow>
                    ))}
                  </M.HairlineList>
                </section>
              )}
            </div>
          </div>

          {/* Right 1/3: Active runs + Compact plain-English Inbox summary */}
          <aside
            aria-label="Active runs and inbox summary"
            className="min-w-0 flex-none bg-surface-header/60"
            style={isDesktop ? { flex: 1, minHeight: 0, overflowY: "auto" } : undefined}
          >
            {home.loading ? (
              <div className="p-4">
                <M.Loading what="Loading workspace" />
              </div>
            ) : home.error ? (
              <div className="p-4">
                <M.Failure said={home.error} again={home.onReload} />
              </div>
            ) : (
              <div className="flex flex-col gap-6 p-4">
                {home.actionError && <M.Wrong said={home.actionError} />}

                <section aria-label="Active runs" className="flex flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-semibold tracking-tight text-foreground tabular-nums">
                      Active runs ({activeRunsCount})
                    </h2>
                    <M.TextLink href="#/campaigns" className="text-xs font-medium">
                      View all
                    </M.TextLink>
                  </div>

                  {shownRuns.length === 0 ? (
                    <p className="border-y border-border py-3 text-xs text-soft">
                      No runs yet. Ask Thermy to draft one or start a{" "}
                      <M.TextLink href="#/campaigns/new">new campaign</M.TextLink>.
                    </p>
                  ) : (
                    <M.HairlineList>
                      {shownRuns.map((r) => {
                        const tone =
                          r.openNeedsCount || home.blockedRunIds.has(r.runId)
                            ? "needs"
                            : runStatusTone(r.status);
                        const modeLabel =
                          r.mode === "hill_climb"
                            ? "Hill-climb"
                            : r.mode === "research"
                              ? "Research"
                              : "Goal";
                        const tokens = r.usage
                          ? Math.max(0, r.usage.inputTokens ?? 0) +
                            Math.max(0, r.usage.outputTokens ?? 0)
                          : 0;
                        return (
                          <M.HairlineRow
                            key={r.runId}
                            href={`#/runs/${encodeURIComponent(r.runId)}`}
                            className="flex-col items-stretch gap-1 px-2.5 py-2.5"
                          >
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <M.Dot tone={tone} className="size-1.5" />
                                <span className="truncate text-[13px] font-semibold text-foreground">
                                  {r.campaignName || r.runId}
                                </span>
                              </span>
                              {r.attemptsCount !== undefined && (
                                <span className="flex-none font-mono text-[11px] font-medium text-soft tabular-nums">
                                  {r.attemptsCount} att
                                </span>
                              )}
                            </div>
                            <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-quiet">
                              <span className="truncate">
                                {modeLabel} · {String(r.status ?? "").replace(/_/g, " ")}
                              </span>
                              {tokens > 0 && (
                                <span className="flex-none font-mono text-[11px] tabular-nums">
                                  {formatCompactTokens(tokens)} tok
                                </span>
                              )}
                            </div>
                          </M.HairlineRow>
                        );
                      })}
                    </M.HairlineList>
                  )}
                </section>

                <section aria-label="Inbox summary" className="flex flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-baseline gap-2">
                      <h2 className="text-sm font-semibold tracking-tight text-foreground">
                        Inbox
                      </h2>
                      <span className="font-mono text-xs text-quiet tabular-nums">
                        {unreadCount > 0 ? `${unreadCount} unread` : `${openItems.length} open`}
                      </span>
                    </div>
                    <M.TextLink
                      href="#/plugins/inbox"
                      onClick={(e) => {
                        e.preventDefault();
                        navigateTo("#/plugins/inbox");
                      }}
                      className="text-xs font-medium"
                    >
                      Open inbox
                    </M.TextLink>
                  </div>

                  {openItems.length === 0 ? (
                    <p className="border-y border-border py-3 text-xs text-soft">
                      Inbox clear — nothing waiting on you.
                    </p>
                  ) : (
                    <div data-testid="home-aside-inbox-list">
                    <M.HairlineList>
                      {openItems.slice(0, 6).map((item) => {
                        const subj =
                          item.briefing.status === "ready" && item.briefing.headline
                            ? item.briefing.headline
                            : `${item.kindLabel} on ${item.campaignName}`;
                        const isInv = item.briefing.status === "investigating";
                        return (
                          <M.HairlineRow
                            key={item.id}
                            onClick={() => openInboxItem(item.id)}
                            className="flex-col items-stretch gap-1 px-2.5 py-2.5 text-left"
                          >
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span className="flex min-w-0 items-center gap-1.5">
                                {item.unread && <M.Dot tone="needs" className="size-1.5 shrink-0" />}
                                <span
                                  className={`truncate text-[13px] ${
                                    item.unread
                                      ? "font-semibold text-foreground"
                                      : "font-medium text-soft"
                                  }`}
                                >
                                  {subj}
                                </span>
                              </span>
                              <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                                {item.timeLabel}
                              </span>
                            </div>
                            <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-quiet">
                              <span className="truncate">
                                {item.campaignName} · {item.kindLabel}
                              </span>
                              {isInv && (
                                <M.Status tone="working" className="shrink-0 text-[11px]">
                                  Explaining…
                                </M.Status>
                              )}
                            </div>
                          </M.HairlineRow>
                        );
                      })}
                    </M.HairlineList>
                    </div>
                  )}
                </section>
              </div>
            )}
          </aside>
        </div>
      </main>
    </M.Workbench>
  );
}

// =============================================================================
// Patched Surface 1: Inbox (`nav.item`, `#/plugins/inbox`)
// =============================================================================

function parseDemoKey(query?: string): MockInboxItem["demoKey"] | null {
  const raw =
    query ||
    (typeof window !== "undefined" ? (window.location.hash.split("?")[1] ?? "") : "");
  const demo = new URLSearchParams(raw).get("demo");
  if (demo === "ready" || demo === "investigating" || demo === "failed" || demo === "disabled") {
    return demo;
  }
  return null;
}

function parseItemId(query?: string): string | null {
  const raw =
    query ||
    (typeof window !== "undefined" ? (window.location.hash.split("?")[1] ?? "") : "");
  const item = new URLSearchParams(raw).get("item")?.trim();
  return item || null;
}

function PatchedInboxScreen({ tabCtx }: { tabCtx: PluginTabContext }) {
  const state = useMockStore();
  const vw = useViewportWidth();
  const isMd = vw >= 768;
  const isLg = vw >= 1024;
  const isSm = vw >= 640;

  const queryItemId = parseItemId(tabCtx.query);
  const demoKey = parseDemoKey(tabCtx.query);
  const targetItem =
    (queryItemId ? state.items.find((i) => i.id === queryItemId) : undefined) ??
    (demoKey ? state.items.find((i) => i.demoKey === demoKey) : undefined);

  const [folder, setFolder] = useState<InboxFolder>("inbox");
  const [searchQuery, setSearchQuery] = useState("");
  const [layoutMode, setLayoutMode] = useState<InboxLayoutMode>(state.defaultLayout);
  const [openThreadId, setOpenThreadId] = useState<string | null>(() => {
    if (targetItem) return targetItem.id;
    return state.defaultLayout === "list" ? null : (state.items[0]?.id ?? null);
  });
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [draftReply, setDraftReply] = useState("");

  useEffect(() => {
    setLayoutMode(state.defaultLayout);
    if (targetItem) {
      setOpenThreadId(targetItem.id);
    } else if (state.defaultLayout === "list") {
      setOpenThreadId(null);
    } else if (!openThreadId) {
      setOpenThreadId(state.items[0]?.id ?? null);
    }
  }, [state.defaultLayout, demoKey, queryItemId]);

  const effectiveLayout: InboxLayoutMode = isMd
    ? layoutMode
    : layoutMode === "list"
      ? "list"
      : "thread";

  const allItems = state.items;
  const inboxItems = allItems.filter((i) => !i.archived && i.status === "open");
  const unreadInboxCount = inboxItems.filter((i) => i.unread).length;
  const starredCount = allItems.filter((i) => i.starred).length;
  const doneCount = allItems.filter((i) => i.status === "resolved" || i.archived).length;

  const q = searchQuery.trim().toLowerCase();
  const filtered = allItems.filter((item) => {
    if (folder === "inbox" && (item.archived || item.status !== "open")) return false;
    if (folder === "starred" && !item.starred) return false;
    if (folder === "done" && item.status !== "resolved" && !item.archived) return false;
    if (q) {
      const hay =
        `${item.briefing.headline ?? ""} ${item.rawSubject} ${item.rawPreview} ${item.campaignName} ${item.kindLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const activeThreadId =
    effectiveLayout === "split"
      ? (openThreadId ?? filtered[0]?.id ?? null)
      : effectiveLayout === "thread"
        ? (openThreadId ?? targetItem?.id ?? filtered[0]?.id ?? null)
        : openThreadId;
  const selected = activeThreadId ? (allItems.find((i) => i.id === activeThreadId) ?? null) : null;
  const selectedIdx = selected ? filtered.findIndex((i) => i.id === selected.id) : -1;

  // Filter Turn 1 (autonomous investigation turn) out of Thread replies so follow-ups never duplicate the briefing!
  const rawTurns = selected?.sessionId ? (state.sessions[selected.sessionId] ?? []) : [];
  const followUpTurns = rawTurns.filter(
    (t) => !t.isBriefingTurn && t.id !== selected?.briefing.turnId,
  );

  const visibleIds = filtered.map((i) => i.id);
  const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => checkedIds.has(id));
  const someVisibleChecked = visibleIds.some((id) => checkedIds.has(id));

  const openThread = (item: MockInboxItem) => {
    if (item.unread) updateItems([item.id], { unread: false });
    setOpenThreadId(item.id);
    if (effectiveLayout === "list") setLayoutMode("thread");
  };

  const toggleCheck = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setCheckedIds((prev) => {
      if (allVisibleChecked) {
        const next = new Set(prev);
        for (const id of visibleIds) next.delete(id);
        return next;
      }
      return new Set([...prev, ...visibleIds]);
    });
  };

  const handleSendReply = () => {
    if (!selected || !draftReply.trim()) return;
    sendInboxReply(selected.id, draftReply);
    setDraftReply("");
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendReply();
    }
  };

  const showThreadFull = effectiveLayout !== "split" && selected !== null;
  const showListPane = effectiveLayout === "split" || !showThreadFull;
  const showDetailPane = effectiveLayout === "split" || showThreadFull;

  const folderItems: readonly { id: InboxFolder; label: string; count?: number }[] = [
    { id: "inbox", label: "Inbox", count: unreadInboxCount || inboxItems.length },
    { id: "starred", label: "Starred", count: starredCount || undefined },
    { id: "done", label: "Done", count: doneCount || undefined },
    { id: "all", label: "All", count: allItems.length || undefined },
  ];

  const displaySubject = (item: MockInboxItem) =>
    item.briefing.status === "ready" && item.briefing.headline
      ? item.briefing.headline
      : item.rawSubject;

  const isNoModel = state.offVariant === "no-model";

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Inbox"
        meta={
          <span className="flex items-center gap-1.5">
            <span>{unreadInboxCount} unread</span>
            <span aria-hidden="true">·</span>
            <span>{inboxItems.length} in inbox</span>
          </span>
        }
        actions={
          <div className="flex items-center gap-1.5">
            {isMd && (
              <div className="flex items-center rounded-md border border-border bg-surface-header/60 p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setLayoutMode("list");
                    setOpenThreadId(null);
                  }}
                  aria-label="Gmail list view"
                  aria-pressed={layoutMode !== "split"}
                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs transition-colors ${
                    layoutMode !== "split"
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-soft hover:text-foreground"
                  }`}
                >
                  <ListIcon className="size-3.5" aria-hidden="true" />
                  <span>List</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLayoutMode("split")}
                  aria-label="Split reading pane"
                  aria-pressed={layoutMode === "split"}
                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-2 text-xs transition-colors ${
                    layoutMode === "split"
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-soft hover:text-foreground"
                  }`}
                >
                  <Columns2Icon className="size-3.5" aria-hidden="true" />
                  <span>Split</span>
                </button>
              </div>
            )}
            {unreadInboxCount > 0 && (
              <P.Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  updateItems(
                    inboxItems.filter((i) => i.unread).map((i) => i.id),
                    { unread: false },
                  )
                }
                className="h-7 rounded-md px-2.5 text-xs text-soft hover:text-foreground"
              >
                Mark all read
              </P.Button>
            )}
          </div>
        }
      />

      <div
        data-mg-surface="pane"
        className="flex min-h-0 flex-1 overflow-hidden bg-background"
      >
        {showListPane && (
          <div
            aria-label="Inbox messages"
            className={`flex min-h-0 min-w-0 flex-col bg-transparent ${
              effectiveLayout === "split" ? "flex-none border-r border-border" : "flex-1"
            }`}
            style={effectiveLayout === "split" ? { width: isLg ? 380 : 330 } : undefined}
          >
            {/* Inline Inbox / Starred / Done / All tabs + Search */}
            <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 sm:px-4">
              <M.Tabs
                label="Filter inbox"
                bare
                chosen={folder}
                onChoose={(id) => {
                  setFolder(id as InboxFolder);
                  if (effectiveLayout !== "split") setOpenThreadId(null);
                  setCheckedIds(new Set());
                }}
                tabs={folderItems.map((f) => ({
                  id: f.id,
                  label: f.label,
                  ...(f.count !== undefined && f.count > 0 ? { count: f.count } : {}),
                }))}
              />
              {effectiveLayout !== "split" && (
                <div
                  className="relative flex w-full items-center"
                  style={isSm ? { width: isLg ? 280 : 220 } : undefined}
                >
                  <SearchIcon
                    className="pointer-events-none absolute left-2.5 size-3.5 text-quiet"
                    aria-hidden="true"
                  />
                  <P.Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search inbox…"
                    aria-label="Search inbox"
                    className="h-7 bg-surface-header/60 pr-8 pl-8 text-base sm:text-xs"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setSearchQuery("")}
                      className="absolute right-2 cursor-pointer text-quiet hover:text-foreground"
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Bulk toolbar */}
            <div className="flex flex-none items-center justify-between gap-2 border-b border-border bg-surface-header/60 px-3 py-1.5 sm:px-4">
              <div className="flex items-center gap-2">
                <P.Checkbox
                  checked={allVisibleChecked}
                  onCheckedChange={() => toggleSelectAll()}
                  aria-label="Select all messages"
                />
                {someVisibleChecked ? (
                  <div className="flex items-center gap-1">
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        updateItems(Array.from(checkedIds), { archived: true });
                        setCheckedIds(new Set());
                      }}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <ArchiveIcon className="size-3.5" aria-hidden="true" />
                      <span>Done</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        updateItems(Array.from(checkedIds), { unread: false });
                        setCheckedIds(new Set());
                      }}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <MailOpenIcon className="size-3.5" aria-hidden="true" />
                      <span>Read</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        updateItems(Array.from(checkedIds), { unread: true });
                        setCheckedIds(new Set());
                      }}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <MailIcon className="size-3.5" aria-hidden="true" />
                      <span>Unread</span>
                    </P.Button>
                  </div>
                ) : (
                  <span className="text-xs text-quiet">
                    {folderItems.find((f) => f.id === folder)?.label}
                  </span>
                )}
              </div>
              <span className="font-mono text-[11px] text-quiet tabular-nums">
                {filtered.length === 0 ? "0" : `1–${filtered.length}`} of {filtered.length}
              </span>
            </div>

            {/* Rows */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filtered.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center">
                  <InboxIcon className="size-6 text-quiet" aria-hidden="true" />
                  <p className="text-sm font-medium text-foreground">All caught up</p>
                  <p className="text-xs text-soft">
                    No messages match this view{searchQuery ? ` for “${searchQuery}”` : ""}.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {filtered.map((item) => {
                    const isChecked = checkedIds.has(item.id);
                    const isSelected = effectiveLayout === "split" && selected?.id === item.id;
                    const isRowActive = activeRowId === item.id;
                    const isInvestigating = item.briefing.status === "investigating";
                    const rowFollowUps = (
                      item.sessionId ? (state.sessions[item.sessionId] ?? []) : []
                    ).filter((t) => !t.isBriefingTurn && t.id !== item.briefing.turnId).length;

                    return (
                      <div
                        key={item.id}
                        data-testid={`inbox-row-${item.id}`}
                        onMouseEnter={() => setActiveRowId(item.id)}
                        onMouseLeave={() =>
                          setActiveRowId((cur) => (cur === item.id ? null : cur))
                        }
                        className={`group flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors sm:px-4 ${
                          isSelected
                            ? "bg-chosen shadow-[inset_2px_0_0_var(--brand-accent)]"
                            : isChecked
                              ? "bg-chosen"
                              : item.unread
                                ? "bg-card hover:bg-muted/60"
                                : "bg-transparent hover:bg-muted/60"
                        }`}
                      >
                        {/* Checkbox + Star */}
                        <div className="flex shrink-0 items-center gap-2">
                          <P.Checkbox
                            checked={isChecked}
                            onCheckedChange={() => toggleCheck(item.id)}
                            aria-label={`Select ${displaySubject(item)}`}
                          />
                          <button
                            type="button"
                            aria-label={item.starred ? "Unstar message" : "Star message"}
                            onClick={() => updateItems([item.id], { starred: !item.starred })}
                            className={`cursor-pointer rounded-sm p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                              item.starred ? "text-needs" : "text-quiet hover:text-foreground"
                            }`}
                          >
                            <StarIcon
                              className="size-3.5"
                              fill={item.starred ? "currentColor" : "none"}
                              aria-hidden="true"
                            />
                          </button>
                        </div>

                        {/* Row button */}
                        <button
                          type="button"
                          onClick={() => openThread(item)}
                          className={`flex min-w-0 flex-1 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            effectiveLayout === "list"
                              ? "flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3"
                              : "flex-col gap-0.5"
                          }`}
                        >
                          <div
                            className="flex min-w-0 items-center gap-1.5"
                            style={
                              effectiveLayout === "list" && isSm
                                ? { width: 204, flexShrink: 0 }
                                : undefined
                            }
                          >
                            {item.unread && (
                              <M.Dot tone="needs" className="size-1.5 shrink-0" />
                            )}
                            <span
                              className={`truncate text-[13px] ${
                                item.unread
                                  ? "font-semibold text-foreground"
                                  : "font-normal text-soft"
                              }`}
                            >
                              Thermy
                            </span>
                            {rowFollowUps > 0 && (
                              <span className="shrink-0 font-mono text-[11px] text-quiet">
                                ({rowFollowUps + 1})
                              </span>
                            )}
                            <span className="truncate font-mono text-[11px] text-quiet">
                              · {item.campaignName}
                            </span>
                          </div>
                          <div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                            <P.Badge
                              variant="outline"
                              className="hidden shrink-0 px-1.5 text-[10px] font-medium text-soft sm:inline-flex"
                            >
                              {item.kindLabel}
                            </P.Badge>
                            {isInvestigating && (
                              <M.Status
                                tone="working"
                                className="shrink-0 text-[11px] font-medium"
                              >
                                Explaining…
                              </M.Status>
                            )}
                            <span
                              className={`truncate text-[13px] ${
                                item.unread
                                  ? "font-semibold text-foreground"
                                  : "font-normal text-soft"
                              }`}
                            >
                              {displaySubject(item)}
                            </span>
                            {effectiveLayout === "list" && item.rawPreview && (
                              <span className="hidden min-w-0 flex-1 truncate text-xs text-quiet sm:inline">
                                — {item.rawPreview}
                              </span>
                            )}
                          </div>
                        </button>

                        {/* Right timestamp / quick hover actions */}
                        <div
                          className="relative flex shrink-0 items-center justify-end gap-1.5"
                          style={{ minWidth: 54 }}
                        >
                          <div
                            className="flex items-center gap-1.5 transition-opacity"
                            style={{ opacity: isRowActive ? 0 : 1 }}
                          >
                            {item.status === "resolved" && item.resolvedLabel && isLg && (
                              <span className="font-mono text-[11px] text-good">
                                {item.resolvedLabel}
                              </span>
                            )}
                            <span
                              className={`font-mono text-[11px] tabular-nums ${
                                item.unread ? "font-semibold text-foreground" : "text-quiet"
                              }`}
                            >
                              {item.timeLabel}
                            </span>
                          </div>
                          <div
                            className="absolute right-0 flex items-center gap-0.5 transition-opacity"
                            style={{
                              opacity: isRowActive ? 1 : 0,
                              pointerEvents: isRowActive ? "auto" : "none",
                            }}
                          >
                            <button
                              type="button"
                              title={item.archived ? "Move to Inbox" : "Mark done"}
                              aria-label={item.archived ? "Move to Inbox" : "Mark done"}
                              onClick={() => updateItems([item.id], { archived: !item.archived })}
                              className="cursor-pointer rounded-sm p-1 text-soft outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <ArchiveIcon className="size-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={item.unread ? "Mark read" : "Mark unread"}
                              aria-label={item.unread ? "Mark read" : "Mark unread"}
                              onClick={() => updateItems([item.id], { unread: !item.unread })}
                              className="cursor-pointer rounded-sm p-1 text-soft outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {item.unread ? (
                                <MailOpenIcon className="size-3.5" aria-hidden="true" />
                              ) : (
                                <MailIcon className="size-3.5" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Thread Detail View */}
        {showDetailPane && (
          <section
            aria-label="Message thread"
            className="flex min-h-0 min-w-0 flex-1 flex-col bg-transparent"
          >
            {!selected ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
                <MailOpenIcon className="size-6 text-quiet" aria-hidden="true" />
                <p className="text-sm text-soft">
                  Select a message from Thermy to read or reply.
                </p>
              </div>
            ) : (
              <>
                {/* Thread action toolbar */}
                <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header/60 px-3 py-1.5 sm:px-4">
                  <div className="flex flex-wrap items-center gap-1">
                    {effectiveLayout !== "split" && (
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setOpenThreadId(null);
                          setLayoutMode("list");
                        }}
                        className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                      >
                        <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                        <span>Inbox</span>
                      </P.Button>
                    )}
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        updateItems([selected.id], { archived: !selected.archived });
                        if (effectiveLayout !== "split") {
                          setOpenThreadId(null);
                          setLayoutMode("list");
                        }
                      }}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <ArchiveIcon className="size-3.5" aria-hidden="true" />
                      <span>{selected.archived ? "Move to Inbox" : "Done"}</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => updateItems([selected.id], { unread: !selected.unread })}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      {selected.unread ? (
                        <MailOpenIcon className="size-3.5" aria-hidden="true" />
                      ) : (
                        <MailIcon className="size-3.5" aria-hidden="true" />
                      )}
                      <span>{selected.unread ? "Mark read" : "Mark unread"}</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={selected.starred ? "Unstar thread" : "Star thread"}
                      onClick={() => updateItems([selected.id], { starred: !selected.starred })}
                      className={selected.starred ? "text-needs" : "text-soft hover:text-foreground"}
                    >
                      <StarIcon
                        className="size-3.5"
                        fill={selected.starred ? "currentColor" : "none"}
                        aria-hidden="true"
                      />
                    </P.Button>
                  </div>

                  <div className="flex items-center gap-1">
                    {selected.runId && (
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        asChild
                        className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                      >
                        <a href={`#/runs/${encodeURIComponent(selected.runId)}`}>
                          <span>Open run</span>
                          <ExternalLinkIcon className="size-3" aria-hidden="true" />
                        </a>
                      </P.Button>
                    )}
                    {selectedIdx >= 0 && isSm && (
                      <div className="flex items-center gap-0.5 pl-1">
                        <span className="mr-1 font-mono text-[11px] text-quiet tabular-nums">
                          {selectedIdx + 1}/{filtered.length}
                        </span>
                        <P.Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={selectedIdx <= 0}
                          aria-label="Previous message"
                          onClick={() => {
                            const prev = filtered[selectedIdx - 1];
                            if (prev) openThread(prev);
                          }}
                        >
                          <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
                        </P.Button>
                        <P.Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={selectedIdx >= filtered.length - 1}
                          aria-label="Next message"
                          onClick={() => {
                            const next = filtered[selectedIdx + 1];
                            if (next) openThread(next);
                          }}
                        >
                          <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                        </P.Button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Scrollable thread body */}
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6">
                    {/* Subject + Kind + Campaign link */}
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold tracking-tight text-foreground">
                        {displaySubject(selected)}
                      </h2>
                      <P.Badge variant="outline" className="text-[11px] text-soft">
                        {selected.kindLabel}
                      </P.Badge>
                      {selected.runId && (
                        <a
                          href={`#/runs/${encodeURIComponent(selected.runId)}`}
                          className="rounded-md border border-border bg-surface-header/60 px-2 py-0.5 font-mono text-[11px] text-soft hover:text-foreground"
                        >
                          {selected.campaignName}
                        </a>
                      )}
                    </div>

                    {/* Single Primary Message Card (<article>) — Zero nested bubble cards, zero colored left stripes */}
                    <article
                      data-testid="inbox-briefing-article"
                      className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5"
                    >
                      {/* Sender Header + Quiet Briefing Status / Action */}
                      <div className="flex flex-wrap items-start justify-between gap-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Thermy
                            px={32}
                            still={selected.briefing.status !== "investigating"}
                            busy={selected.briefing.status === "investigating"}
                          />
                          <div className="flex min-w-0 flex-col">
                            <div className="flex flex-wrap items-baseline gap-1.5">
                              <span className="text-[13px] font-semibold text-foreground">
                                Thermy
                              </span>
                              <span className="truncate font-mono text-[11px] text-quiet">
                                &lt;thermy@thermite.local&gt;
                              </span>
                            </div>
                            <span className="text-xs text-quiet">
                              to you · {selected.timeLabel}
                            </span>
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          {selected.briefing.status === "ready" && (
                            <>
                              <M.Status tone="good" className="text-xs">
                                Briefing ready
                              </M.Status>
                              <P.Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                data-testid="inbox-reexplain-btn"
                                onClick={() => triggerBriefingRun(selected.id)}
                                className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                              >
                                <RefreshCwIcon className="size-3" aria-hidden="true" />
                                <span>Re-explain</span>
                              </P.Button>
                            </>
                          )}
                          {selected.briefing.status === "investigating" && (
                            <M.Status tone="working" className="text-xs">
                              Investigating
                            </M.Status>
                          )}
                          {selected.briefing.status === "disabled" && (
                            <P.Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              data-testid="inbox-explain-btn"
                              onClick={() => triggerBriefingRun(selected.id)}
                              className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                            >
                              <RefreshCwIcon className="size-3" aria-hidden="true" />
                              <span>Explain</span>
                            </P.Button>
                          )}
                          {selected.briefing.status === "no_model" && (
                            <P.Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled
                              data-testid="inbox-explain-disabled-btn"
                              title="Connect a model provider in Setup › Providers to generate plain-English briefings."
                              className="h-7 gap-1 px-2 text-xs text-quiet"
                            >
                              <RefreshCwIcon className="size-3" aria-hidden="true" />
                              <span>Explain</span>
                            </P.Button>
                          )}
                        </div>
                      </div>

                      {/* State 1: Ready (STE Briefing + Investigation Steps + Collapsed Original Technical Alert) */}
                      {selected.briefing.status === "ready" && selected.briefing.bodyMarkdown && (
                        <div className="flex flex-col gap-3">
                          <div
                            data-testid="inbox-ste-briefing-body"
                            className="flex flex-col gap-1.5 text-[13.5px] leading-relaxed text-foreground [&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-[13px] [&_h3]:font-semibold [&_h3]:tracking-tight [&_h3]:text-foreground [&_li]:my-0.5 [&_p]:my-0.5 [&_ul]:my-0.5"
                          >
                            <Chat.Markdown mode="static">
                              {selected.briefing.bodyMarkdown}
                            </Chat.Markdown>
                          </div>

                          {selected.briefing.steps && selected.briefing.steps.length > 0 && (
                            <InvestigationStepsFold
                              steps={selected.briefing.steps}
                              durationLabel={selected.briefing.durationLabel}
                            />
                          )}

                          <OriginalTechnicalAlertBlock item={selected} defaultExpanded={false} />
                        </div>
                      )}

                      {/* State 2: Investigating (Live Progress Callout + Streaming TraceSteps + Expanded Raw Alert) */}
                      {selected.briefing.status === "investigating" && (
                        <div className="flex flex-col gap-3">
                          <M.Callout
                            tone="info"
                            data-testid="inbox-investigating-callout"
                            eyebrow="INVESTIGATING"
                            title={
                              selected.briefing.activeStatusLine ||
                              "Thermy is inspecting the attempt diff, checks, and run state…"
                            }
                            action={
                              <P.Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                data-testid="inbox-stop-briefing-btn"
                                onClick={() => stopBriefingRun(selected.id)}
                                className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                              >
                                <SquareIcon className="size-3" aria-hidden="true" />
                                <span>Stop</span>
                              </P.Button>
                            }
                          >
                            <div className="mt-1.5 flex flex-col gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs text-soft">
                                <LoaderCircleIcon
                                  className="size-3.5 shrink-0 animate-spin text-working"
                                  aria-hidden="true"
                                />
                                <span>
                                  Read-only tools only · you can decide below right now without
                                  waiting.
                                </span>
                              </span>
                              {selected.briefing.steps && selected.briefing.steps.length > 0 && (
                                <Chat.TraceSteps
                                  steps={selected.briefing.steps}
                                  working
                                  toolLabels={TOOL_LABELS}
                                />
                              )}
                            </div>
                          </M.Callout>

                          <OriginalTechnicalAlertBlock item={selected} defaultExpanded />
                        </div>
                      )}

                      {/* State 3: Failed / Timed Out (Needs Callout + Retry + Expanded Raw Alert) */}
                      {selected.briefing.status === "failed" && (
                        <div className="flex flex-col gap-3">
                          <M.Callout
                            tone="needs"
                            data-testid="inbox-failed-callout"
                            title="Plain-English briefing could not finish"
                            action={
                              <P.Button
                                type="button"
                                variant="outline"
                                size="xs"
                                data-testid="inbox-retry-briefing-btn"
                                onClick={() => triggerBriefingRun(selected.id)}
                                className="h-7 gap-1 px-2.5 text-xs"
                              >
                                <RefreshCwIcon className="size-3" aria-hidden="true" />
                                <span>Retry briefing</span>
                              </P.Button>
                            }
                          >
                            {selected.briefing.error ||
                              "The background briefing failed. The original alert is shown below."}
                          </M.Callout>

                          <OriginalTechnicalAlertBlock item={selected} defaultExpanded />
                        </div>
                      )}

                      {/* State 4a: Disabled (Zero Banner Noise + Raw Alert Directly) */}
                      {selected.briefing.status === "disabled" && (
                        <div
                          data-testid="inbox-disabled-body"
                          className="flex flex-col gap-3 text-sm leading-relaxed text-foreground"
                        >
                          <Chat.Markdown mode="static">{selected.rawBody}</Chat.Markdown>
                          {selected.evidenceCode && (
                            <div className="grid gap-1.5">
                              {selected.evidenceLabel && (
                                <span className="font-mono text-xs text-quiet">
                                  {selected.evidenceLabel}
                                </span>
                              )}
                              <pre className="m-0 overflow-x-auto rounded-md border border-border bg-muted/60 px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground">
                                {selected.evidenceCode}
                              </pre>
                            </div>
                          )}
                          <p className="text-xs text-quiet">{selected.footnote}</p>
                        </div>
                      )}

                      {/* State 4b: No Model Configured (Quiet 1-Line Neutral Callout + Raw Alert) */}
                      {selected.briefing.status === "no_model" && (
                        <div className="flex flex-col gap-3">
                          <M.Callout
                            tone="neutral"
                            data-testid="inbox-no-model-callout"
                            action={
                              <M.TextLink
                                href="#/setup/providers"
                                onClick={(e) => {
                                  if (tabCtx.navigate) {
                                    e.preventDefault();
                                    tabCtx.navigate("#/setup/providers");
                                  }
                                }}
                                className="text-xs font-medium whitespace-nowrap"
                              >
                                Connect provider
                              </M.TextLink>
                            }
                          >
                            <span className="text-xs text-soft">
                              Automatic plain-English briefings require a connected model provider.
                            </span>
                          </M.Callout>

                          <div className="flex flex-col gap-3 text-sm leading-relaxed text-foreground">
                            <Chat.Markdown mode="static">{selected.rawBody}</Chat.Markdown>
                            {selected.evidenceCode && (
                              <div className="grid gap-1.5">
                                {selected.evidenceLabel && (
                                  <span className="font-mono text-xs text-quiet">
                                    {selected.evidenceLabel}
                                  </span>
                                )}
                                <pre className="m-0 overflow-x-auto rounded-md border border-border bg-muted/60 px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground">
                                  {selected.evidenceCode}
                                </pre>
                              </div>
                            )}
                            <p className="text-xs text-quiet">{selected.footnote}</p>
                          </div>
                        </div>
                      )}

                      {/* 1-click needs.resolve Action Bar (always enabled while open!) */}
                      {selected.status === "open" ? (
                        <div
                          data-testid="inbox-actions-bar"
                          className="flex flex-wrap items-center gap-2 border-t border-border pt-3"
                        >
                          {selected.actions.map((act) => (
                            <P.Button
                              key={act.resolution}
                              type="button"
                              size="sm"
                              variant={act.primary ? "default" : "outline"}
                              title={act.title}
                              onClick={() => resolveItem(selected.id, act.resolution)}
                            >
                              {act.label}
                            </P.Button>
                          ))}
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 border-t border-border pt-3 text-xs text-soft">
                          <M.Dot tone="good" className="size-1.5" />
                          <span>
                            Resolved ·{" "}
                            <strong className="font-medium text-foreground">
                              {selected.resolvedLabel || "Done"}
                            </strong>
                          </span>
                        </div>
                      )}
                    </article>

                    {/* Linked Follow-Up Thread Replies (Turn 1 autonomous briefing is filtered out!) */}
                    {followUpTurns.length > 0 ? (
                      <div
                        data-testid="inbox-thread-replies"
                        className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5"
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
                          <span className="text-xs font-semibold text-foreground">
                            Thread replies ({followUpTurns.length})
                          </span>
                          <P.Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              if (tabCtx.navigate) tabCtx.navigate("#/plugins/thermy");
                              else window.location.hash = "#/plugins/thermy";
                            }}
                            className="text-xs text-soft hover:text-foreground"
                          >
                            Open in Thermy
                          </P.Button>
                        </div>

                        <div className="flex flex-col gap-4">
                          {followUpTurns.map((turn) => (
                            <Fragment key={turn.id}>
                              {turn.userText && (
                                <Chat.Message align="end">
                                  <Chat.MessageContent>
                                    <Chat.Bubble align="end" variant="muted">
                                      <Chat.BubbleContent className="rounded-md text-sm">
                                        {turn.userText}
                                      </Chat.BubbleContent>
                                    </Chat.Bubble>
                                  </Chat.MessageContent>
                                </Chat.Message>
                              )}
                              {turn.reply && (
                                <Chat.Message align="start">
                                  <Chat.MessageContent className="gap-2">
                                    <div className="min-w-0 text-sm leading-relaxed text-foreground">
                                      <Chat.Markdown mode="static">{turn.reply}</Chat.Markdown>
                                    </div>
                                    <Chat.MessageFooter className="px-0 pt-0.5">
                                      <CopyReplyBtn text={turn.reply} />
                                    </Chat.MessageFooter>
                                  </Chat.MessageContent>
                                </Chat.Message>
                              )}
                            </Fragment>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="px-1 text-xs text-quiet">
                        {selected.briefing.status === "ready"
                          ? "Ask a follow-up below — Thermy already inspected this attempt's diff and logs."
                          : "Reply below to continue this thread with Thermy, or use the quick actions above."}
                      </p>
                    )}
                  </div>
                </div>

                {/* Bottom-docked Inbox Reply Composer */}
                <div className="flex-none border-t border-border bg-background/95 pt-3 pb-3.5">
                  <div className="mx-auto w-full max-w-3xl px-4 sm:px-6">
                    <div className="flex flex-col gap-1.5 rounded-lg border border-edge bg-card p-2">
                    <textarea
                      data-thermy-composer="inbox"
                      rows={2}
                      value={draftReply}
                      disabled={isNoModel}
                      onChange={(e) => setDraftReply(e.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      placeholder={
                        isNoModel
                          ? "Connect a model provider in Setup › Providers to reply…"
                          : `Reply to Thermy about ${selected.campaignName}…`
                      }
                      aria-label={`Reply to Thermy about ${selected.campaignName}`}
                      className="w-full resize-none bg-transparent px-1.5 py-1 text-base text-foreground placeholder:text-quiet outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:text-sm"
                    />
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span className="inline-flex items-center gap-1 text-[11px] text-quiet">
                        <PaperclipIcon className="size-3.5" aria-hidden="true" />
                        <span>
                          {selected.briefing.status === "ready"
                            ? "Continues briefing context · Enter to send"
                            : "Enter to send · Shift+Enter for newline"}
                        </span>
                      </span>
                      <P.Button
                        type="button"
                        size="icon-xs"
                        disabled={isNoModel || !draftReply.trim()}
                        aria-label="Send reply"
                        onClick={handleSendReply}
                      >
                        <ArrowUpIcon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </div>
                  </div>
                  </div>
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </M.Workbench>
  );
}

// =============================================================================
// Patched Surface 2: Setup › Thermy (`setup.section`, `#/setup/thermy`)
// =============================================================================

const EFFORT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
] as const;

const PERMISSION_OPTIONS = [
  {
    value: "ask",
    label: "Ask",
    about: "Asks you before anything other than a read-only lookup.",
  },
  {
    value: "auto",
    label: "Auto",
    about: "A reviewer model checks changes against what you said, and asks you when it's unsure.",
  },
  {
    value: "yolo",
    label: "Yolo",
    about:
      "Runs every action in Thermy's grant without asking, except Tier 3 judge edits (which still require per-call approval).",
  },
] as const;

function PatchedThermySetupSection({ navigate }: { navigate?: (hash: string) => void }) {
  const state = useMockStore();
  const cfg = state.config;
  const isNoModel = state.offVariant === "no-model";

  const [sectionTab, setSectionTab] = useState<"general" | "plugins" | "memories">("general");
  const [savedNotice, setSavedNotice] = useState("");
  const [instructionsDraft, setInstructionsDraft] = useState(cfg.instructions);
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [memDraft, setMemDraft] = useState("");
  const reactionsGroupRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!instructionsDirty) setInstructionsDraft(cfg.instructions);
  }, [cfg.instructions, instructionsDirty]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.location.hash.includes("focus=reactions") && reactionsGroupRef.current) {
      requestAnimationFrame(() => {
        reactionsGroupRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
      });
    }
  }, []);

  const notifySaved = (msg: string) => {
    setSavedNotice(msg);
    setTimeout(() => setSavedNotice(""), 2200);
  };

  const updateCfg = (patch: Partial<MockThermyConfig>, notice?: string) => {
    setStore((prev) => ({
      ...prev,
      config: { ...prev.config, ...patch },
    }));
    if (notice) notifySaved(notice);
  };

  const activeModeAbout =
    PERMISSION_OPTIONS.find((m) => m.value === cfg.permissionMode)?.about ?? "";

  const enabledKindsCount = cfg.kindToggles.filter((k) => k.enabled).length;

  return (
    <div className="flex flex-col gap-6">
      <M.Tabs
        label="Thermy settings"
        chosen={sectionTab}
        onChoose={(id) => setSectionTab(id as "general" | "plugins" | "memories")}
        tabs={[
          { id: "general", label: "General" },
          { id: "plugins", label: "Bot plugins", count: state.botPlugins.length },
          { id: "memories", label: "Memories", count: state.memories.length },
        ]}
      />

      {savedNotice && (
        <M.Callout tone="good" className="py-2">
          <span className="text-xs font-medium text-good">{savedNotice}</span>
        </M.Callout>
      )}

      {sectionTab === "general" && (
        <div className="flex flex-col gap-6">
          <M.Group
            title="Model & instructions"
            about="Thermy runs in-process on fxbot using providers connected in Setup › Providers."
          >
            {!isNoModel ? (
              <>
                <M.Field
                  label="Provider"
                  htmlFor="thermy-provider"
                  help="Synced automatically from Setup › Providers. Credentials stay on the server."
                >
                  <M.Select
                    id="thermy-provider"
                    value={cfg.providerId}
                    onChange={(e) => updateCfg({ providerId: e.target.value }, "Updated provider.")}
                  >
                    <P.NativeSelectOption value="prov_anthropic">Anthropic</P.NativeSelectOption>
                    <P.NativeSelectOption value="prov_openai">OpenAI</P.NativeSelectOption>
                    <P.NativeSelectOption value="prov_local">
                      llama.cpp (Local)
                    </P.NativeSelectOption>
                  </M.Select>
                </M.Field>
                <M.Field
                  label="Model"
                  htmlFor="thermy-model"
                  help="Default model used for Thermy chats, Inbox briefings, and Inbox replies."
                >
                  <M.Select
                    id="thermy-model"
                    value={cfg.model}
                    onChange={(e) =>
                      updateCfg({ model: e.target.value }, `Updated model to ${e.target.value}.`)
                    }
                  >
                    <P.NativeSelectOption value="claude-sonnet-4-6">
                      claude-sonnet-4-6
                    </P.NativeSelectOption>
                    <P.NativeSelectOption value="claude-opus-4-6">
                      claude-opus-4-6
                    </P.NativeSelectOption>
                    <P.NativeSelectOption value="gpt-5.2">gpt-5.2</P.NativeSelectOption>
                  </M.Select>
                </M.Field>
              </>
            ) : (
              <M.Callout
                tone="neutral"
                action={
                  <M.TextLink
                    href="#/setup/providers"
                    onClick={(e) => {
                      if (navigate) {
                        e.preventDefault();
                        navigate("#/setup/providers");
                      }
                    }}
                    className="text-xs font-medium whitespace-nowrap"
                  >
                    Connect provider
                  </M.TextLink>
                }
              >
                <span className="text-xs text-soft">
                  No model provider is enabled yet. Connect one in Setup › Providers to activate
                  Thermy and automatic Inbox briefings.
                </span>
              </M.Callout>
            )}

            <M.Field
              label="Thinking effort"
              help="How hard Thermy thinks before answering in interactive chats."
            >
              <M.Segmented
                label="Thinking effort"
                options={EFFORT_OPTIONS}
                chosen={cfg.effort}
                onChoose={(next) => updateCfg({ effort: next }, `Thinking effort set to ${next}.`)}
              />
            </M.Field>

            <M.Field
              label="Instructions"
              htmlFor="thermy-instructions"
              help="Persistent guidance included in every Thermy chat and Inbox thread."
            >
              <div className="flex flex-col gap-2">
                <M.TextArea
                  id="thermy-instructions"
                  rows={2}
                  value={instructionsDraft}
                  onChange={(e) => {
                    setInstructionsDraft(e.target.value);
                    setInstructionsDirty(true);
                  }}
                />
                {instructionsDirty && (
                  <div className="flex items-center gap-2">
                    <P.Button
                      type="button"
                      size="xs"
                      onClick={() => {
                        updateCfg({ instructions: instructionsDraft }, "Saved instructions.");
                        setInstructionsDirty(false);
                      }}
                    >
                      Save instructions
                    </P.Button>
                    <P.Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setInstructionsDraft(cfg.instructions);
                        setInstructionsDirty(false);
                      }}
                    >
                      Cancel
                    </P.Button>
                  </div>
                )}
              </div>
            </M.Field>
          </M.Group>

          {/* NEW: Event Reactions M.Group (strictly inside Setup › Thermy › General — 0 new slots!) */}
          <div ref={reactionsGroupRef} id="thermy-event-reactions" className="scroll-mt-4">
            <M.Group
              title="Event reactions"
              about="Automatically explain incoming Inbox flags and keep your Morning Desk Home summary written in plain English using strict read-only scope."
            >
              <div
                data-testid="thermy-event-reactions-group"
                className="flex flex-col gap-4"
              >
                {isNoModel && (
                  <M.Callout
                    tone="neutral"
                    action={
                      <M.TextLink
                        href="#/setup/providers"
                        onClick={(e) => {
                          if (navigate) {
                            e.preventDefault();
                            navigate("#/setup/providers");
                          }
                        }}
                        className="text-xs font-medium whitespace-nowrap"
                      >
                        Setup › Providers
                      </M.TextLink>
                    }
                  >
                    <span className="text-xs text-soft">
                      Automatic Inbox briefings and Morning Desk summaries pause with zero idle cost
                      until a model provider is connected.
                    </span>
                  </M.Callout>
                )}

                {/* Master Switch 1: Inbox */}
                <div className="flex max-w-[540px] items-start justify-between gap-4 rounded-md border border-border bg-background px-3.5 py-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <label
                      htmlFor="thermy-auto-brief-switch"
                      className="text-sm font-semibold text-foreground"
                    >
                      Auto-explain Inbox items
                    </label>
                    <p className="text-xs leading-relaxed text-soft">
                      Investigates new open Needs under a strict read-only, run-scoped grant (web
                      tools off). Thermy never resolves holds or modifies runs automatically.
                    </p>
                  </div>
                  <P.Switch
                    id="thermy-auto-brief-switch"
                    data-testid="thermy-auto-brief-switch"
                    checked={cfg.autoBriefInbox}
                    onCheckedChange={(checked) =>
                      updateCfg(
                        { autoBriefInbox: Boolean(checked) },
                        checked
                          ? "Enabled automatic Inbox briefings."
                          : "Disabled automatic Inbox briefings. Manual Explain stays available.",
                      )
                    }
                    className="mt-0.5 shrink-0"
                  />
                </div>

                {/* Master Switch 2: Morning Desk Home */}
                <div className="flex max-w-[540px] items-start justify-between gap-4 rounded-md border border-border bg-background px-3.5 py-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <label
                      htmlFor="thermy-auto-home-switch"
                      className="text-sm font-semibold text-foreground"
                    >
                      Auto-write Morning Desk summary
                    </label>
                    <p className="text-xs leading-relaxed text-soft">
                      Keeps the Home overview written in plain English when runs or holds change
                      (tool-free synthesis, debounced, zero tokens when the lab is quiet).
                    </p>
                  </div>
                  <P.Switch
                    id="thermy-auto-home-switch"
                    data-testid="thermy-auto-home-switch"
                    checked={cfg.autoBriefHome}
                    onCheckedChange={(checked) => {
                      const nextOn = Boolean(checked);
                      setStore((prev) => ({
                        ...prev,
                        config: { ...prev.config, autoBriefHome: nextOn },
                        homeBriefing: buildHomeBriefing(
                          nextOn ? "written" : "fallback",
                          nextOn,
                          prev.offVariant === "no-model",
                          prev.items,
                        ),
                      }));
                      notifySaved(
                        nextOn
                          ? "Enabled automatic Morning Desk summary."
                          : "Disabled automatic Morning Desk summary. Home now shows a clean live snapshot.",
                      );
                    }}
                    className="mt-0.5 shrink-0"
                  />
                </div>

                {/* Shared Briefing Effort Select — NO separate model picker per fxbot-sdk@0.18.0! */}
                <M.Field
                  label="Briefing effort"
                  htmlFor="thermy-auto-brief-effort"
                  help="Shared across Inbox and Morning Desk briefings. Reuses Thermy's configured provider and model so Inbox follow-ups continue the same session."
                >
                  <div className="flex flex-col gap-1.5">
                    <M.Select
                      id="thermy-auto-brief-effort"
                      data-testid="thermy-auto-brief-effort"
                      disabled={(!cfg.autoBriefInbox && !cfg.autoBriefHome) || isNoModel}
                      value={cfg.autoBriefEffort}
                      onChange={(e) =>
                        updateCfg(
                          { autoBriefEffort: e.target.value as BriefingEffort },
                          `Briefing effort set to ${e.target.value}.`,
                        )
                      }
                    >
                      <P.NativeSelectOption value="low">Low (recommended)</P.NativeSelectOption>
                      <P.NativeSelectOption value="default">Same as Thermy</P.NativeSelectOption>
                      <P.NativeSelectOption value="medium">Medium</P.NativeSelectOption>
                      <P.NativeSelectOption value="high">High</P.NativeSelectOption>
                    </M.Select>
                    <span className="text-xs text-quiet">
                      {isNoModel
                        ? "Uses Thermy's model once connected in Setup › Providers."
                        : `Runs on ${cfg.model} (same session as Inbox follow-up replies).`}
                    </span>
                  </div>
                </M.Field>

                {/* Collapsed Trigger Rules & Limits Fold */}
                <div className="max-w-[540px]">
                  <M.Fold
                    title={`Trigger rules & limits (${enabledKindsCount}/${cfg.kindToggles.length} alert types)`}
                  >
                    <div
                      data-testid="thermy-trigger-rules-fold"
                      className="flex flex-col gap-3"
                    >
                      <M.HairlineList>
                        {cfg.kindToggles.map((item) => (
                          <label
                            key={item.id}
                            className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm hover:bg-muted/40"
                          >
                            <P.Checkbox
                              checked={item.enabled}
                              disabled={!cfg.autoBriefInbox}
                              onCheckedChange={(checked) => {
                                const next = cfg.kindToggles.map((k) =>
                                  k.id === item.id ? { ...k, enabled: Boolean(checked) } : k,
                                );
                                updateCfg(
                                  { kindToggles: next },
                                  `${checked ? "Enabled" : "Disabled"} ${item.label}.`,
                                );
                              }}
                              className="mt-0.5"
                            />
                            <span className="flex min-w-0 flex-col gap-0.5">
                              <span className="text-xs font-medium text-foreground">
                                {item.label}
                              </span>
                              <span className="font-mono text-[11px] text-quiet">
                                {item.kinds}
                              </span>
                            </span>
                          </label>
                        ))}
                      </M.HairlineList>

                      <M.Facts
                        facts={[
                          {
                            label: "Inbox reactor",
                            value: "1 active turn (leaves 3 interactive slots) · 120s limit · cancels on resolve or reply",
                          },
                          {
                            label: "Morning Desk",
                            value: "Tool-free single-shot synthesis · 15s urgent / 5m routine cooldown · 0 tokens when quiet",
                          },
                          {
                            label: "Spend guard",
                            value: "Shares Thermy's daily spend cap · logged distinctly in Explorer",
                          },
                        ]}
                      />
                    </div>
                  </M.Fold>
                </div>
              </div>
            </M.Group>
          </div>

          <M.Group
            title="Permissions"
            about="Choose what Thermy can change without asking you first."
          >
            <M.Field
              label="Mode"
              help="Read-only checks always run automatically. Background Inbox briefings stay read-only regardless of mode."
            >
              <div className="flex flex-col gap-2">
                <M.Segmented
                  label="Permission mode"
                  options={PERMISSION_OPTIONS.map((m) => ({ value: m.value, label: m.label }))}
                  chosen={cfg.permissionMode}
                  onChoose={(next) =>
                    updateCfg({ permissionMode: next }, `Permissions set to ${next}.`)
                  }
                />
                <p className="text-xs text-soft">{activeModeAbout}</p>
              </div>
            </M.Field>
          </M.Group>

          <M.Group
            title="Compaction"
            about="Summarize idle threads automatically so long general and campaign chats stay within context limits."
          >
            <div className="grid max-w-[480px] gap-4 sm:grid-cols-2">
              <M.Field
                label="Idle timeout (min)"
                htmlFor="thermy-idle-minutes"
                help="Minutes of inactivity before idle compaction runs (default 30)."
              >
                <M.TextInput
                  id="thermy-idle-minutes"
                  type="number"
                  value={String(cfg.idleCompactMinutes)}
                  onChange={(e) =>
                    updateCfg({ idleCompactMinutes: Number(e.target.value) || 0 })
                  }
                  className="max-w-[160px] font-mono tabular-nums"
                />
              </M.Field>
              <M.Field
                label="Min tokens"
                htmlFor="thermy-idle-tokens"
                help="Minimum estimated tokens before idle compaction triggers (default 30000)."
              >
                <M.TextInput
                  id="thermy-idle-tokens"
                  type="number"
                  value={String(cfg.idleCompactTokens)}
                  onChange={(e) =>
                    updateCfg({ idleCompactTokens: Number(e.target.value) || 0 })
                  }
                  className="max-w-[160px] font-mono tabular-nums"
                />
              </M.Field>
            </div>
          </M.Group>

          <M.Group title="Status" about="Bot connection and action boundaries.">
            <M.Facts
              facts={[
                {
                  label: "Runtime",
                  value: (
                    <M.Status tone={isNoModel ? "needs" : "good"}>
                      {isNoModel ? "Awaiting model" : "Connected · fxbot"}
                    </M.Status>
                  ),
                },
                {
                  label: "Event reactors",
                  value: (
                    <M.Status
                      tone={
                        isNoModel
                          ? "needs"
                          : cfg.autoBriefInbox || cfg.autoBriefHome
                            ? "good"
                            : "idle"
                      }
                    >
                      {isNoModel
                        ? "Paused · no provider"
                        : cfg.autoBriefInbox && cfg.autoBriefHome
                          ? "Active · Inbox & Morning Desk synced"
                          : cfg.autoBriefInbox
                            ? "Active · Inbox only"
                            : cfg.autoBriefHome
                              ? "Active · Morning Desk only"
                              : "Off · manual refresh only"}
                    </M.Status>
                  ),
                },
                {
                  label: "Scope",
                  value:
                    "Runs, campaigns, machines, and knowledge. Cannot read credentials or judge attempts.",
                },
              ]}
            />
          </M.Group>
        </div>
      )}

      {sectionTab === "plugins" && (
        <div className="flex max-w-[680px] flex-col gap-4">
          <p className="text-sm text-soft">
            Enable vetted first-class fxbot plugins, MCP servers, and skills on Thermy.
          </p>
          <M.HairlineList>
            {state.botPlugins.map((plugin) => (
              <div
                key={plugin.id}
                className="flex items-center justify-between gap-4 px-3 py-3 text-sm"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold text-foreground">
                      {plugin.name}
                    </span>
                    <span className="text-xs text-quiet">{plugin.kind}</span>
                  </div>
                  <p className="text-xs text-soft">{plugin.summary}</p>
                </div>
                {plugin.core ? (
                  <span className="font-mono text-[11px] text-quiet">Core</span>
                ) : (
                  <P.Switch
                    aria-label={`Toggle ${plugin.name}`}
                    checked={plugin.enabled}
                    onCheckedChange={(on) => {
                      setStore((prev) => ({
                        ...prev,
                        botPlugins: prev.botPlugins.map((p) =>
                          p.id === plugin.id ? { ...p, enabled: Boolean(on) } : p,
                        ),
                      }));
                      notifySaved(`${on ? "Enabled" : "Disabled"} ${plugin.name}.`);
                    }}
                  />
                )}
              </div>
            ))}
          </M.HairlineList>
        </div>
      )}

      {sectionTab === "memories" && (
        <div className="flex max-w-[680px] flex-col gap-4">
          <p className="text-sm text-soft">
            Facts Thermy remembers across chats and Inbox threads.
          </p>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!memDraft.trim()) return;
              setStore((prev) => ({
                ...prev,
                memories: [
                  {
                    id: `mem_${Date.now().toString(36)}`,
                    text: memDraft.trim(),
                    updatedLabel: "Just now",
                    by: "You",
                  },
                  ...prev.memories,
                ],
              }));
              setMemDraft("");
              notifySaved("Saved memory.");
            }}
          >
            <M.TextInput
              aria-label="New memory"
              placeholder="Add something Thermy should remember…"
              value={memDraft}
              onChange={(e) => setMemDraft(e.target.value)}
              className="h-8 min-w-0 flex-1 text-base sm:text-xs"
            />
            <P.Button type="submit" size="sm" variant="outline" disabled={!memDraft.trim()}>
              Add memory
            </P.Button>
          </form>
          <M.HairlineList>
            {state.memories.map((mem) => (
              <div
                key={mem.id}
                className="flex items-start justify-between gap-4 px-3 py-3 text-sm"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <p className="leading-relaxed text-foreground">{mem.text}</p>
                  <span className="text-xs text-quiet">
                    {mem.updatedLabel} · {mem.by}
                  </span>
                </div>
                <P.Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setStore((prev) => ({
                      ...prev,
                      memories: prev.memories.filter((m) => m.id !== mem.id),
                    }));
                    notifySaved("Removed memory.");
                  }}
                  className="shrink-0 text-xs text-soft hover:text-foreground"
                >
                  Forget
                </P.Button>
              </div>
            ))}
          </M.HairlineList>
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Mockup Phase Registration + Live Thermy Async Re-Assertion Guard (#77)
// =============================================================================

function parseHomeStateToggle(raw: string | undefined): HomeStateMode {
  if (raw === "updating" || raw === "fallback" || raw === "quiet") return raw;
  return "written";
}

function parseLayoutToggle(raw: string | undefined): InboxLayoutMode {
  if (raw === "thread" || raw === "list") return raw;
  return "split";
}

function parseOffVariant(raw: string | undefined): OffVariant {
  return raw === "no-model" ? "no-model" : "off";
}

function applySurfaceStyle(raw: string | undefined) {
  const surface = raw === "glass" || raw === "crisp" ? raw : "cozy";
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surface;
  }
}

function createPhaseRouteOverrides(
  toggles: Readonly<Record<string, string>>,
): readonly MockRouteOverride[] {
  const offVariant = parseOffVariant(toggles.offVariant);
  const isNoModel = offVariant === "no-model";

  const thermyInboxOverride: MockRouteOverride = (ctx) => {
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/briefing") {
      const hb = storeState.homeBriefing;
      const openItems = storeState.items.filter((i) => i.status === "open" && !i.archived);
      return {
        body: {
          generatedAt: new Date().toISOString(),
          headline: hb.headline,
          summary: hb.narrativeMarkdown,
          narrative: hb.narrativeMarkdown,
          source: hb.source,
          status: hb.status,
          activeRunsCount: storeState.homeState === "quiet" ? 0 : 3,
          openNeedsCount: storeState.homeState === "quiet" ? 0 : openItems.length,
          unreadInboxCount:
            storeState.homeState === "quiet" ? 0 : openItems.filter((i) => i.unread).length,
          pendingAsksCount: 0,
          highlights: openItems.slice(0, 3).map((it) => ({
            kind: "need",
            id: it.id,
            title: (it.briefing.headline || `${it.kindLabel} on ${it.campaignName}`).slice(0, 90),
            detail: `${it.campaignName} · ${it.kindLabel}`,
            href: `#/plugins/inbox?item=${encodeURIComponent(it.id)}`,
          })),
        },
      };
    }
    if (ctx.method === "POST" && ctx.pathname === "/v1/plugins/thermy/briefing/refresh") {
      triggerHomeBriefingRefresh();
      return { body: { status: "updating", alreadyRunning: false } };
    }
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/inbox") {
      const items = storeState.items.map((it) => ({
        id: it.id,
        needId: it.needId,
        needKind: it.needKind,
        runId: it.runId,
        campaignName: it.campaignName,
        kindLabel: it.kindLabel,
        subject:
          it.briefing.status === "ready" && it.briefing.headline
            ? it.briefing.headline
            : it.rawSubject,
        preview: it.rawPreview,
        body: it.briefing.bodyMarkdown ?? it.rawBody,
        rawSummary: it.rawBody,
        footnote: it.footnote,
        createdAt: new Date(Date.now() - 6 * 60_000).toISOString(),
        unread: it.unread,
        starred: it.starred,
        archived: it.archived,
        status: it.status,
        actions: it.actions,
        briefing: it.briefing,
      }));
      const unreadCount = items.filter((i) => i.unread && !i.archived && i.status === "open").length;
      return { body: { items, unreadCount, totalCount: items.length } };
    }
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/status") {
      return {
        body: {
          enabled: true,
          backend: "fxbot",
          ready: !isNoModel,
          ...(isNoModel
            ? { degradedReason: "Connect a model provider in Setup › Providers." }
            : { providerId: "prov_anthropic", model: "claude-sonnet-4-6", effort: "medium" }),
          permissionMode: "ask",
          pendingAsksCount: 0,
          unreadInboxCount: storeState.items.filter(
            (i) => i.unread && !i.archived && i.status === "open",
          ).length,
          activeSessionId: "sess_inb_audit_fp8",
        },
      };
    }
    if (ctx.method === "GET" && ctx.pathname === "/v1/plugins/thermy/config") {
      return {
        body: {
          ...storeState.config,
          effectiveSoulSource: "default",
          soulCustomized: false,
          bundledSkillsCount: 7,
          docsCount: 65,
        },
      };
    }
    return null;
  };

  return [thermyInboxOverride];
}

const inboxBriefingsMockModule: MockupPhaseMockModule = {
  createRouteOverrides(toggles) {
    return createPhaseRouteOverrides(toggles);
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    clearAllTimers();
    const homeState = parseHomeStateToggle(ctx.toggles.homeState);
    const layout = parseLayoutToggle(ctx.toggles.inboxLayout);
    const offVariant = parseOffVariant(ctx.toggles.offVariant);
    applySurfaceStyle(ctx.toggles.surfaceStyle);

    storeState = buildSeedState(homeState, layout, offVariant);
    emit();

    const ourHomeSpec: PluginSlotSpec = {
      id: "thermy-home",
      slot: "home.main",
      pluginName: "thermy",
      order: 10,
      suppressesCorner: true,
      composerSelector: '[data-thermy-composer="inline"]',
      render: (slotCtx) => <PatchedHomeSurface slotCtx={slotCtx} />,
    };

    const ourInboxSpec: PluginTabSpec = {
      id: "inbox",
      label: "Inbox",
      pluginName: "thermy",
      icon: InboxIcon,
      endComponent: InboxUnreadBadge,
      navSection: "primary",
      navOrder: 10,
      suppressesCorner: true,
      hidesHomeNeedsBadge: true,
      composerSelector: '[data-thermy-composer="inbox"]',
      layout: "workbench",
      showInNav: true,
      render: (tabCtx) => <PatchedInboxScreen tabCtx={tabCtx} />,
    };

    const ourSetupSpec: PluginSlotSpec = {
      id: "thermy",
      slot: "setup.section",
      label: "Thermy",
      icon: FlameIcon,
      pluginName: "thermy",
      order: 5,
      width: "wide",
      render: (slotCtx) => <PatchedThermySetupSection navigate={slotCtx.navigate} />,
    };

    // Fallback Thermy nav tab if live /v1/plugins/thermy/ui.js cannot load (e.g. offline single-file export).
    const fallbackThermyTab: PluginTabSpec = {
      id: "thermy",
      label: "Thermy",
      pluginName: "thermy",
      iconNode: <ThermyNavGlyph />,
      navSection: "primary",
      navOrder: 20,
      suppressesCorner: true,
      layout: "workbench",
      showInNav: true,
      render: (tabCtx) => (
        <M.Workbench>
          <M.WorkbenchBar title="Thermy" />
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <Thermy px={64} still />
            <p className="text-sm font-medium text-foreground">
              Thermy workbench linked from Inbox
            </p>
            <P.Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => tabCtx.navigate?.("#/plugins/inbox?demo=ready")}
            >
              Return to Inbox
            </P.Button>
          </div>
        </M.Workbench>
      ),
    };

    let asserting = false;
    const assertPatchedSlots = () => {
      if (asserting) return;
      asserting = true;
      try {
        const curHome = getSlots("home.main").find((s) => s.id === "thermy-home");
        if (curHome?.render !== ourHomeSpec.render) {
          registerSlot(ourHomeSpec);
        }
        const curInbox = getTabs().find((t) => t.id === "inbox");
        if (curInbox?.render !== ourInboxSpec.render) {
          registerTab(ourInboxSpec);
        }
        const curSetup = getSlots("setup.section").find((s) => s.id === "thermy");
        if (curSetup?.render !== ourSetupSpec.render) {
          registerSlot(ourSetupSpec);
        }
        if (!getTabs().some((t) => t.id === "thermy")) {
          registerTab(fallbackThermyTab);
        }
      } finally {
        asserting = false;
      }
    };

    assertPatchedSlots();
    const unsub = subscribe(assertPatchedSlots);

    return () => {
      unsub();
      clearAllTimers();
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    clearAllTimers();
    const homeState = parseHomeStateToggle(ctx.toggles.homeState);
    const layout = parseLayoutToggle(ctx.toggles.inboxLayout);
    const offVariant = parseOffVariant(ctx.toggles.offVariant);
    applySurfaceStyle(ctx.toggles.surfaceStyle);
    storeState = buildSeedState(homeState, layout, offVariant);
    emit();
  },
};

export default inboxBriefingsMockModule;
