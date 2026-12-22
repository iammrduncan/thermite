import * as Chat from "@iammrduncan/magnesium/chat";
import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckIcon,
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
  MailIcon,
  MailOpenIcon,
  Maximize2Icon,
  MessageSquareIcon,
  PanelRightIcon,
  PaperclipIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  StarIcon,
  TagIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import * as Api from "../app/api.ts";
import {
  type PluginHomeSlotContext,
  type PluginRouteContext,
  type PluginSlotContext,
  registerSlot,
  registerTab,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import { formatRunSidebarWord, formatTokens, RunList } from "../app/ui.tsx";
import { Thermy } from "../brand/thermy.tsx";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";

// =============================================================================
// Domain Types & Seed Data (100% public-safe lab fixtures)
// =============================================================================

type HomeLayoutMode = "morning-desk" | "unified-morph" | "chief-of-staff" | "split-live-chat";
type ThermyToggleState = "active-ask" | "auto-mode" | "fresh-empty" | "no-model";
type PermissionMode = "ask" | "auto" | "yolo";
type InboxFilter = "inbox" | "starred" | "replied" | "done" | "all";

interface PermissionAsk {
  readonly id: string;
  readonly sessionId: string;
  readonly tool: string;
  readonly reason?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly state: "open" | "allowed" | "always" | "denied";
}

interface PermissionRule {
  readonly id: string;
  readonly tool: string;
  readonly addedLabel: string;
}

interface ChatTurn {
  readonly id: string;
  readonly userText?: string;
  readonly files?: readonly string[];
  readonly steps?: readonly Chat.TraceStep[];
  readonly reply?: string;
  readonly done: boolean;
}

interface ThermySession {
  readonly id: string;
  readonly title: string;
  readonly updatedLabel: string;
  readonly current?: boolean;
  readonly inboxItemId?: string;
  readonly turns: readonly ChatTurn[];
}

interface InboxActionSpec {
  readonly resolution: Api.NeedResolution;
  readonly label: string;
  readonly primary?: boolean;
}

interface InboxItem {
  readonly id: string;
  readonly needId: string;
  readonly runId: string;
  readonly campaignName: string;
  readonly kindLabel: string;
  readonly subject: string;
  readonly preview: string;
  readonly body: string;
  readonly evidenceLabel?: string;
  readonly evidenceCode?: string;
  readonly footnote: string;
  readonly timeLabel: string;
  readonly unread: boolean;
  readonly starred?: boolean;
  readonly archived?: boolean;
  readonly status: "open" | "resolved";
  readonly resolvedLabel?: string;
  readonly actions: readonly InboxActionSpec[];
  readonly sessionId?: string;
}

interface FxbotPluginItem {
  readonly id: string;
  readonly name: string;
  readonly kind: "code" | "mcp" | "skill";
  readonly summary: string;
  readonly meta: string;
  readonly enabled: boolean;
  readonly core?: boolean;
  readonly installed: boolean;
  readonly source: "Official" | "Listed" | "skills.sh";
}

interface FxbotMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly updatedLabel: string;
  readonly by: "Thermy" | "You";
}

interface FxbotLibraryItem {
  readonly id: string;
  readonly name: string;
  readonly group: "recent" | "older";
  readonly sizeLabel: string;
  readonly updatedLabel: string;
  readonly previewText: string;
}

interface ThermyStoreState {
  readonly homeLayout: HomeLayoutMode;
  readonly toggleState: ThermyToggleState;
  readonly permissionMode: PermissionMode;
  readonly reviewerModel: string;
  readonly reviewerEffort: "low" | "medium" | "high";
  readonly selectedProvider: string;
  readonly selectedModel: string;
  readonly effort: "default" | "low" | "medium" | "high";
  readonly instructions: string;
  readonly sessions: readonly ThermySession[];
  readonly activeSessionId: string;
  readonly inbox: readonly InboxItem[];
  readonly selectedInboxId: string;
  readonly asks: readonly PermissionAsk[];
  readonly rules: readonly PermissionRule[];
  readonly botPlugins: readonly FxbotPluginItem[];
  readonly memories: readonly FxbotMemoryItem[];
  readonly library: readonly FxbotLibraryItem[];
  readonly cornerForceOpen: boolean;
}

const SYNCED_PROVIDERS = [
  {
    id: "prv_anthropic",
    name: "Anthropic",
    models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    id: "prv_openai",
    name: "OpenAI",
    models: ["gpt-5.2", "gpt-5.2-mini", "o4-mini"],
  },
  {
    id: "prv_local",
    name: "Local LAN (llama.cpp)",
    models: ["qwen2.5-coder-32b", "deepseek-r1-distill-32b"],
  },
] as const;

const PERMISSION_MODES: readonly {
  readonly value: PermissionMode;
  readonly label: string;
  readonly about: string;
}[] = [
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
    about: "Runs every action in Thermy's grant without asking.",
  },
];

const THERMY_TOOL_LABELS: Readonly<Record<string, Chat.ToolLabelSpec>> = {
  runs_get: {
    icon: TerminalIcon,
    doing: "Checking run",
    done: "Checked run",
    failed: "Could not check run",
    gist: (i) => i?.runId,
  },
  runs_list: {
    icon: TerminalIcon,
    doing: "Listing runs",
    done: "Listed runs",
    failed: "Could not list runs",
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
  machines_list: {
    icon: ServerIcon,
    doing: "Checking machines",
    done: "Checked machines",
    failed: "Could not check machines",
  },
  campaigns_dry_run: {
    icon: TerminalIcon,
    doing: "Validating campaign",
    done: "Validated campaign",
    failed: "Campaign validation failed",
    gist: (i) => i?.name,
  },
  runs_directives_mutate: {
    icon: TerminalIcon,
    doing: "Updating steering rule",
    done: "Updated steering rule",
    failed: "Could not update steering rule",
    gist: (i) => i?.runId,
  },
  needs_resolve: {
    icon: CheckIcon,
    doing: "Resolving inbox item",
    done: "Resolved inbox item",
    failed: "Could not resolve inbox item",
    gist: (i) => i?.needId,
  },
  runs_pause: {
    icon: TerminalIcon,
    doing: "Pausing run",
    done: "Paused run",
    failed: "Could not pause run",
    gist: (i) => i?.runId,
  },
};

const SEED_RULES: readonly PermissionRule[] = [
  { id: "rule_dry_run", tool: "campaigns_dry_run", addedLabel: "Yesterday" },
];

const SEED_BOT_PLUGINS: readonly FxbotPluginItem[] = [
  {
    id: "fx_permissions",
    name: "permissions",
    kind: "code",
    summary: "Holds non-safe tool calls behind Ask / Auto / Yolo approval cards.",
    meta: "Code · Ask mode",
    enabled: true,
    core: true,
    installed: true,
    source: "Official",
  },
  {
    id: "fx_thermite_bridge",
    name: "thermite-bridge",
    kind: "code",
    summary: "Gives Thermy full Thermite MCP actions with read-only tools marked safe.",
    meta: "Code · 88 tools (40 read-only)",
    enabled: true,
    core: true,
    installed: true,
    source: "Official",
  },
  {
    id: "fx_guard",
    name: "guard",
    kind: "code",
    summary: "Checks untrusted web pages and fetched outputs for prompt injection before Thermy reads them.",
    meta: "Code · On",
    enabled: true,
    installed: true,
    source: "Official",
  },
  {
    id: "fx_cron",
    name: "cron",
    kind: "code",
    summary: "Lets Thermy schedule recurring lab checks and morning campaign digests.",
    meta: "Code · 1 schedule",
    enabled: true,
    installed: true,
    source: "Official",
  },
  {
    id: "fx_github_mcp",
    name: "github",
    kind: "mcp",
    summary: "Inspect pull requests, issues, and CI runs directly from Thermy conversations.",
    meta: "MCP server · Connected · 14 of 22 tools",
    enabled: true,
    installed: true,
    source: "Official",
  },
  {
    id: "fx_skill_cuda",
    name: "cuda-profiling",
    kind: "skill",
    summary: "Register-pressure and occupancy checklist for Hopper/Ada CUDA kernels ($cuda-profiling).",
    meta: "Skill · skills.sh",
    enabled: true,
    installed: true,
    source: "skills.sh",
  },
  {
    id: "fx_skill_audit",
    name: "audit-diff",
    kind: "skill",
    summary: "Structured numerical accuracy and benchmark-cheating audit checklist ($audit-diff).",
    meta: "Skill · skills.sh",
    enabled: true,
    installed: true,
    source: "skills.sh",
  },
  // Browseable (not yet installed)
  {
    id: "fx_discord",
    name: "discord",
    kind: "code",
    summary: "Talk to Thermy and receive Inbox alerts in a private Discord channel.",
    meta: "Code · Channel bridge",
    enabled: false,
    installed: false,
    source: "Official",
  },
  {
    id: "fx_telegram",
    name: "telegram",
    kind: "code",
    summary: "Send Thermy quick lab steers and approve holds from Telegram on your phone.",
    meta: "Code · Channel bridge",
    enabled: false,
    installed: false,
    source: "Official",
  },
  {
    id: "fx_arxiv",
    name: "arxiv-search",
    kind: "mcp",
    summary: "Search and fetch arXiv preprints to save directly into Thermite Knowledge.",
    meta: "MCP server · 4 tools",
    enabled: false,
    installed: false,
    source: "Listed",
  },
];

const SEED_MEMORIES: readonly FxbotMemoryItem[] = [
  {
    id: "mem_1",
    text: "Never relax numerical accuracy tolerances below 1e-3 on FP8 kernel campaigns without explicit approval.",
    updatedLabel: "2d ago",
    by: "You",
  },
  {
    id: "mem_2",
    text: "Prefer staged two-tile epilogue writes on gpu-box-1 (RTX 4090) when register count exceeds 168 per thread.",
    updatedLabel: "Yesterday",
    by: "Thermy",
  },
  {
    id: "mem_3",
    text: "Keep mac-studio-1 reserved for MLX quantization benchmarks during daytime hours.",
    updatedLabel: "4d ago",
    by: "You",
  },
];

const SEED_LIBRARY: readonly FxbotLibraryItem[] = [
  {
    id: "lib_1",
    name: "fp8-epilogue-register-audit.md",
    group: "recent",
    sizeLabel: "3.4 KB",
    updatedLabel: "18m ago",
    previewText:
      "# FP8 Epilogue Register Spill Notes\n\nAttempt #2 peaked at 196 regs/thread during fused scale+cast writeback.\nSplitting writeback into two 64x64 warp tiles brings register usage to 160 regs/thread and recovers ~34 TFLOP/s.",
  },
  {
    id: "lib_2",
    name: "matmul-cpu-v2-draft.yaml",
    group: "recent",
    sizeLabel: "1.1 KB",
    updatedLabel: "1h ago",
    previewText:
      "name: matmul-cpu-v2\nmode: hill_climb\nscore:\n  direction: maximize\n  min_effect: 0.01\neditable:\n  - src/matmul.c",
  },
  {
    id: "lib_3",
    name: "weekly-fleet-wall-check.txt",
    group: "older",
    sizeLabel: "620 B",
    updatedLabel: "5d ago",
    previewText:
      "gpu-box-1: wall-container ok (network_egress=blocked)\nmac-studio-1: wall-host ok (boundary=app)",
  },
];

function buildSeedInbox(): readonly InboxItem[] {
  return [
    {
      id: "inb_audit_cuda",
      needId: "need_audit_01",
      runId: "run_goal_cuda",
      campaignName: "cuda-kernel-port",
      kindLabel: "Audit hold",
      subject: "Review tolerance comment near accuracy check on attempt #5",
      preview: "Auditor flagged a comment touching the accuracy tolerance helper before promoting.",
      body: "Attempt #5 reached 428.1 TFLOP/s (+38.7 TFLOP/s over frontier) and passed all four automated goals, including numerical accuracy (max relative error 0.00041 <= 0.001).\n\nThe independent auditor placed an audit hold because the patch added a comment near the tolerance helper in `kernels/fp8_gemm.cu`. The judge harness itself is untouched and read-only, so this looks like a benign comment rather than a relaxed threshold, but promotion is paused until you confirm.",
      evidenceLabel: "Flagged excerpt · kernels/fp8_gemm.cu (attempt #5)",
      evidenceCode:
        "+ // Keep accumulators in FP32 so relative error stays well inside 1e-3 tol\n+ float acc = __fmaf_rn(a_val, b_val, prev);",
      footnote: "Other worker lanes continue exploring autonomously while this waits.",
      timeLabel: "12m ago",
      unread: true,
      status: "open",
      actions: [
        { resolution: "approve", label: "Approve promotion", primary: true },
        { resolution: "reject", label: "Decline" },
      ],
    },
    {
      id: "inb_research_kv",
      needId: "need_research_02",
      runId: "run_research_kv",
      campaignName: "kv-cache-quant-survey",
      kindLabel: "Research question",
      subject: "Add follow-up question: KV cache eviction + 2-bit key quantization",
      preview: "Planner found strong evidence for 2-bit keys and proposes testing combined eviction.",
      body: "The planner finished evaluating 4-bit vs. 2-bit key quantization on long-context recall and found < 0.4% perplexity drift when sink tokens stay in FP16.\n\nIt proposes adding a follow-up question combining **H2O-style heavy-hitter eviction** with **2-bit key quantization** to see if memory drops below 18% of baseline without hurting needle-in-a-haystack retrieval.",
      footnote: "Estimated ~4 attempts on gpu-box-1. Existing research questions keep running.",
      timeLabel: "41m ago",
      unread: true,
      status: "open",
      actions: [
        { resolution: "approve", label: "Add to research", primary: true },
        { resolution: "dismiss", label: "Dismiss" },
      ],
    },
    {
      id: "inb_matmul_done",
      needId: "need_boot_00",
      runId: "run_hc_matmul",
      campaignName: "matmul-cpu",
      kindLabel: "Bootstrap confirmed",
      subject: "Baseline verified on cpu-node-1 (0.16% CV noise floor)",
      preview: "A/A baseline completed cleanly across 5 interleaved pairs; workers started.",
      body: "Completed 5 interleaved A/A baseline measurements on `cpu-node-1`. Observed coefficient of variation is **0.16%**, cleanly below the 1.0% effect floor configured in `thermite.yaml`.",
      footnote: "Resolved automatically after your bootstrap confirmation.",
      timeLabel: "Yesterday",
      unread: false,
      status: "resolved",
      resolvedLabel: "Approved",
      actions: [],
    },
  ];
}

function buildSeedState(
  toggleState: ThermyToggleState,
  homeLayout: HomeLayoutMode,
): ThermyStoreState {
  const isEmpty = toggleState === "fresh-empty" || toggleState === "no-model";
  const isAuto = toggleState === "auto-mode";

  const pastSessions: ThermySession[] = [
    {
      id: "sess_matmul_followup",
      title: "Draft matmul-cpu follow-up",
      updatedLabel: "1h ago",
      turns: [
        {
          id: "m_1",
          done: true,
          userText:
            "Validate a follow-up matmul-cpu campaign with a stricter 1% minimum improvement.",
          steps: [
            {
              type: "tool",
              id: "call_dry_run",
              name: "campaigns_dry_run",
              input: { name: "matmul-cpu-v2", min_effect: 0.01 },
              output: '{"valid":true,"warnings":[],"editablePaths":["src/matmul.c"]}',
              done: true,
              durationMs: 124,
            },
          ],
          reply:
            "Validation passed with no warnings. Baseline noise on cpu-node-1 is 0.16% CV, so a 1% effect floor stays well above hardware jitter.\n\nSay **create campaign** when you want me to save it.",
        },
      ],
    },
    {
      id: "sess_fleet_health",
      title: "Check machine walls and GPUs",
      updatedLabel: "Yesterday",
      turns: [
        {
          id: "f_1",
          done: true,
          userText: "Are all enrolled machines healthy and passing wall self-tests?",
          steps: [
            {
              type: "tool",
              id: "call_machines",
              name: "machines_list",
              input: {},
              output:
                '{"online":2,"machines":[{"id":"gpu-box-1","wall":"wall-container","ok":true},{"id":"mac-studio-1","wall":"wall-host","ok":true}]}',
              done: true,
              durationMs: 31,
            },
          ],
          reply:
            "Both runners are online and passing their wall checks:\n\n- **gpu-box-1** — container wall healthy, RTX 4090 idle.\n- **mac-studio-1** — host wall active, M2 Ultra ready.",
        },
      ],
    },
  ];

  const currentSession: ThermySession = isEmpty
    ? {
        id: "sess_current",
        title: "Current chat",
        updatedLabel: "Just now",
        current: true,
        turns: [],
      }
    : {
        id: "sess_current",
        title: "Diagnose cuda-kernel-port stall",
        updatedLabel: "2m ago",
        current: true,
        turns: [
          {
            id: "t_1",
            done: true,
            userText:
              "Why is cuda-kernel-port stuck at 389.4 TFLOP/s, and what should lane-1 try next?",
            steps: [
              {
                type: "reasoning",
                text: "Check run frontier, failing throughput goal, and recent attempts before recommending a steer.",
              },
              {
                type: "tool",
                id: "call_runs_get",
                name: "runs_get",
                input: { runId: "run_goal_cuda" },
                output:
                  '{"runId":"run_goal_cuda","status":"running","goalsMet":"3/4","failingGoal":"g_throughput (389.4 / 420 TFLOP/s: register spill in epilogue)"}',
                done: true,
                durationMs: 42,
              },
              {
                type: "tool",
                id: "call_attempts",
                name: "attempts_list",
                input: { runId: "run_goal_cuda", limit: 4 },
                output:
                  '[{"attempt":"#2","outcome":"partial","tflops":389.4,"max_rel_err":0.0004},{"attempt":"#1","outcome":"promoted","tflops":352.1,"max_rel_err":0.0005}]',
                done: true,
                durationMs: 58,
              },
            ],
            reply:
              "Three of four goals already pass on **cuda-kernel-port**. Throughput is **30.6 TFLOP/s short** of the 420 target because the FP8 epilogue spills registers.\n\nThe cleanest next move for lane-1 is to split the epilogue writeback into two staged warp tiles so register usage stays under 168 per thread without changing the accuracy path.\n\nConfirm below if you want me to add that focus rule.",
          },
        ],
      };

  const openAsks: PermissionAsk[] = isEmpty
    ? []
    : [
        {
          id: "ask_dir_cuda",
          sessionId: currentSession.id,
          tool: "runs_directives_mutate",
          reason: isAuto
            ? "Reviewer escalated because this changes active run steering."
            : undefined,
          input: {
            runId: "run_goal_cuda",
            op: "add",
            kind: "focus",
            laneId: "lane-1",
            text: "Stage FP8 epilogue writeback in 2 warp tiles below 168 regs/thread without changing accuracy scaling.",
          },
          state: "open",
        },
      ];

  const inbox = buildSeedInbox();

  return {
    homeLayout,
    toggleState,
    permissionMode: isAuto ? "auto" : "ask",
    reviewerModel: "claude-haiku-4-5",
    reviewerEffort: "low",
    selectedProvider: toggleState === "no-model" ? "" : "prv_anthropic",
    selectedModel: toggleState === "no-model" ? "" : "claude-sonnet-4-6",
    effort: "medium",
    instructions:
      "Be concise, cite exact attempt IDs and metric deltas, and prefer read-only checks before suggesting run changes.",
    sessions: [currentSession, ...pastSessions],
    activeSessionId: currentSession.id,
    inbox,
    selectedInboxId: inbox[0]!.id,
    asks: openAsks,
    rules: [...SEED_RULES],
    botPlugins: SEED_BOT_PLUGINS.map((p) => ({ ...p })),
    memories: [...SEED_MEMORIES],
    library: [...SEED_LIBRARY],
    cornerForceOpen:
      window.location.hash.includes("thermyCorner=1") &&
      !window.location.hash.startsWith("#/?") &&
      window.location.hash !== "#/",
  };
}

// =============================================================================
// Reactive Store
// =============================================================================

let storeState: ThermyStoreState = buildSeedState("active-ask", "morning-desk");
const listeners = new Set<() => void>();

function emitStore() {
  for (const fn of listeners) fn();
}

function setStore(updater: (prev: ThermyStoreState) => ThermyStoreState) {
  storeState = updater(storeState);
  emitStore();
}

function useThermyStore(): ThermyStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => storeState,
    () => storeState,
  );
}

let disposeThermyNavTab: (() => void) | null = null;

function syncThermyNavVisibility(homeLayout: HomeLayoutMode) {
  if (disposeThermyNavTab) {
    disposeThermyNavTab();
    disposeThermyNavTab = null;
  }
  disposeThermyNavTab = registerTab({
    id: "thermy",
    label: "Thermy",
    pluginName: "thermy",
    iconNode: <ThermyNavGlyph />,
    layout: "workbench",
    showInNav: homeLayout !== "unified-morph",
    render: (tabCtx) => <ThermyWorkbenchScreen navigate={tabCtx.navigate} />,
  });
}

function syncStoreFromToggles(toggles: Readonly<Record<string, string>>, scenario: string) {
  const validLayouts: readonly HomeLayoutMode[] = [
    "morning-desk",
    "unified-morph",
    "chief-of-staff",
    "split-live-chat",
  ];
  const validStates: readonly ThermyToggleState[] = [
    "active-ask",
    "auto-mode",
    "fresh-empty",
    "no-model",
  ];
  const rawLayout = toggles.homeLayout as HomeLayoutMode | undefined;
  const rawState = toggles.thermyState as ThermyToggleState | undefined;
  const homeLayout = validLayouts.includes(rawLayout!) ? rawLayout! : "morning-desk";
  const toggleState: ThermyToggleState = validStates.includes(rawState!)
    ? rawState!
    : scenario === "fresh-install"
      ? "fresh-empty"
      : "active-ask";

  storeState = buildSeedState(toggleState, homeLayout);
  emitStore();
  syncThermyNavVisibility(homeLayout);

  const rawSurface = toggles.surfaceStyle;
  const surface =
    rawSurface === "glass" || rawSurface === "crisp" || rawSurface === "cozy"
      ? rawSurface
      : "cozy";
  if (typeof document !== "undefined") {
    document.documentElement.dataset.uiStyle = surface;
  }
}

/**
 * Starts a fresh thread and sends the owner's prompt immediately — used by
 * Morning Desk / Unified Canvas / Chief of Staff ignition prompts.
 */
function launchNewThreadWithPrompt(text: string, files: readonly string[] = []) {
  const clean = text.trim();
  if (!clean && files.length === 0) return;
  const id = `sess_${Date.now().toString(36)}`;
  setStore((prev) => ({
    ...prev,
    sessions: [
      {
        id,
        title: "Current chat",
        updatedLabel: "Just now",
        current: true,
        turns: [],
      },
      ...prev.sessions.map((s) => ({
        ...s,
        current: false,
        title: s.title === "Current chat" ? "Earlier chat" : s.title,
      })),
    ],
    activeSessionId: id,
  }));
  sendThermyMessage(clean, { files, sessionId: id });
}

function startFreshThread() {
  const id = `sess_${Date.now().toString(36)}`;
  setStore((prev) => ({
    ...prev,
    sessions: [
      {
        id,
        title: "Current chat",
        updatedLabel: "Just now",
        current: true,
        turns: [],
      },
      ...prev.sessions.map((s) => ({
        ...s,
        current: false,
        title: s.title === "Current chat" ? "Earlier chat" : s.title,
      })),
    ],
    activeSessionId: id,
    asks: prev.asks.filter((a) => a.sessionId !== prev.activeSessionId),
  }));
}

function resolvePermissionAsk(
  askId: string,
  decision: "allowed" | "always" | "denied",
  note?: string,
) {
  setStore((prev) => {
    const ask = prev.asks.find((a) => a.id === askId && a.state === "open");
    if (!ask) return prev;

    const nextAsks = prev.asks.filter((a) => a.id !== askId);
    const nextRules =
      decision === "always" && !prev.rules.some((r) => r.tool === ask.tool)
        ? [
            {
              id: `rule_${Date.now().toString(36)}`,
              tool: ask.tool,
              addedLabel: "Just now",
            },
            ...prev.rules,
          ]
        : prev.rules;

    // If this permission ask resolves a Need from inside an Inbox reply session, also update the Inbox item!
    let nextInbox = prev.inbox;
    if (decision !== "denied" && ask.tool === "needs_resolve") {
      const targetNeedId = String(ask.input.needId ?? "");
      const resLabel = ask.input.resolution === "reject" ? "Declined" : "Approved";
      nextInbox = prev.inbox.map((item) =>
        item.needId !== targetNeedId
          ? item
          : { ...item, status: "resolved", unread: false, resolvedLabel: resLabel },
      );
    }

    const followTurn: ChatTurn =
      decision === "denied"
        ? {
            id: `turn_${Date.now().toString(36)}`,
            done: true,
            reply: note?.trim()
              ? `Skipped that action ("${note.trim()}"). Tell me what you want to try instead.`
              : "Skipped that action and left the run unchanged. Tell me if you want a different approach.",
          }
        : {
            id: `turn_${Date.now().toString(36)}`,
            done: true,
            steps: [
              {
                type: "tool",
                id: `exec_${ask.id}`,
                name: ask.tool,
                input: ask.input,
                output: '{"ok":true,"applied":true}',
                done: true,
                durationMs: 36,
              },
            ],
            reply:
              decision === "always"
                ? `Done — ran **${ask.tool}** and saved it to your allowed tools in Setup › Thermy.`
                : ask.tool === "needs_resolve"
                  ? "Done — resolved the inbox item and resumed promotion."
                  : "Done — lane-1 will pick up the epilogue focus rule on its next attempt.",
          };

    const nextSessions = prev.sessions.map((s) =>
      s.id !== ask.sessionId
        ? s
        : { ...s, updatedLabel: "Just now", turns: [...s.turns, followTurn] },
    );

    return {
      ...prev,
      inbox: nextInbox,
      asks: nextAsks,
      rules: nextRules,
      sessions: nextSessions,
    };
  });
}

function sendThermyMessage(
  rawText: string,
  opts?: { routeContext?: PluginRouteContext; files?: readonly string[]; sessionId?: string },
) {
  const text = rawText.trim();
  const files = opts?.files ?? [];
  if (!text && files.length === 0) return;

  if (text === "/fresh") {
    startFreshThread();
    return;
  }

  setStore((prev) => {
    const targetSessionId = opts?.sessionId ?? prev.activeSessionId;
    const lower = text.toLowerCase();
    const wantsMutation =
      /\b(pause|resume|start|create|steer|directive|update|close|approve|switch)\b/.test(lower);
    const toolName = lower.includes("pause") ? "runs_pause" : "runs_directives_mutate";
    const ruleAllowed = prev.rules.some((r) => r.tool === toolName);
    const shouldAsk =
      wantsMutation &&
      !ruleAllowed &&
      (prev.permissionMode === "ask" || prev.permissionMode === "auto");

    const runId = opts?.routeContext?.runId ?? "run_goal_cuda";
    const turnId = `turn_${Date.now().toString(36)}`;

    const newAsk: PermissionAsk | null = shouldAsk
      ? {
          id: `ask_${Date.now().toString(36)}`,
          sessionId: targetSessionId,
          tool: toolName,
          reason:
            prev.permissionMode === "auto"
              ? "Reviewer escalated because this modifies an active run."
              : undefined,
          input:
            toolName === "runs_pause"
              ? { runId, reason: "Requested via Thermy" }
              : { runId, op: "add", kind: "focus", text },
          state: "open",
        }
      : null;

    const turn: ChatTurn = {
      id: turnId,
      done: true,
      userText: text || `Attached ${files.join(", ")}`,
      ...(files.length > 0 ? { files } : {}),
      steps: [
        {
          type: "tool",
          id: `chk_${turnId}`,
          name: opts?.routeContext?.machineId ? "machines_list" : "runs_get",
          input: opts?.routeContext?.machineId ? {} : { runId },
          output: '{"status":"running","openNeeds":2}',
          done: true,
          durationMs: 32,
        },
      ],
      reply: shouldAsk
        ? "I checked the run and prepared that change. Confirm below when you want me to apply it."
        : wantsMutation
          ? "Applied that change to the run."
          : "Three runs are active across two healthy machines, and two items are waiting in Inbox. Tell me if you want to inspect a diff or steer a lane.",
    };

    const nextSessions = prev.sessions.map((s) => {
      if (s.id !== targetSessionId) return s;
      const nextTitle =
        s.turns.length === 0 && text
          ? text.length > 36
            ? `${text.slice(0, 36)}…`
            : text
          : s.title;
      return {
        ...s,
        title: nextTitle,
        updatedLabel: "Just now",
        turns: [...s.turns, turn],
      };
    });

    return {
      ...prev,
      sessions: nextSessions,
      asks: newAsk ? [...prev.asks, newAsk] : prev.asks,
    };
  });
}

/**
 * Replying to an Inbox item turns it into a dedicated fxbot session (`fx.chats.newSession`)
 * scoped to that blocker, visible both inside Inbox and in Thermy's Sessions list.
 */
function replyToInboxItem(itemId: string, rawText: string) {
  const text = rawText.trim();
  if (!text) return;

  setStore((prev) => {
    const item = prev.inbox.find((i) => i.id === itemId);
    if (!item) return prev;

    const lower = text.toLowerCase();
    const wantsResolve = /\b(approve|promote|decline|reject|dismiss|add it|go ahead)\b/.test(lower);
    const wantsReject = /\b(decline|reject|dismiss)\b/.test(lower);
    const ruleAllowed = prev.rules.some((r) => r.tool === "needs_resolve");
    const shouldAsk =
      wantsResolve &&
      item.status === "open" &&
      !ruleAllowed &&
      (prev.permissionMode === "ask" || prev.permissionMode === "auto");

    const sessionId = item.sessionId ?? `sess_inbox_${item.id}`;
    const turnId = `turn_${Date.now().toString(36)}`;

    const turn: ChatTurn = {
      id: turnId,
      done: true,
      userText: text,
      steps: [
        {
          type: "tool",
          id: `diff_${turnId}`,
          name: item.kindLabel === "Audit hold" ? "attempts_diff" : "runs_get",
          input:
            item.kindLabel === "Audit hold"
              ? { runId: item.runId, attemptId: "att_cuda_05" }
              : { runId: item.runId },
          output:
            item.kindLabel === "Audit hold"
              ? '{"files":["kernels/fp8_gemm.cu"],"judgeModified":false,"maxRelErr":0.00041}'
              : '{"status":"running","openQuestions":2}',
          done: true,
          durationMs: 44,
        },
      ],
      reply: shouldAsk
        ? `I inspected **${item.campaignName}** and prepared the resolution. Confirm below or click the button above.`
        : wantsResolve && item.status === "open"
          ? `Resolved **${item.subject}** on **${item.campaignName}**.`
          : item.kindLabel === "Audit hold"
            ? "I pulled the full diff for attempt #5 (`kernels/fp8_gemm.cu`). Only the epilogue accumulator loop and that explanatory comment changed — the judge tolerance (`<= 0.001`) is untouched and measured max relative error is **0.00041**. Safe to approve whenever you're ready."
            : "Checking the planner's evidence on **kv-cache-quant-survey**: 2-bit keys alone cut KV memory by 72% with 0.38% perplexity drift. Adding heavy-hitter eviction takes ~4 attempts on `gpu-box-1` and leaves current questions running.",
    };

    const existingSession = prev.sessions.find((s) => s.id === sessionId);
    const nextSessions: ThermySession[] = existingSession
      ? prev.sessions.map((s) =>
          s.id !== sessionId ? s : { ...s, updatedLabel: "Just now", turns: [...s.turns, turn] },
        )
      : [
          ...prev.sessions,
          {
            id: sessionId,
            title: `Inbox: ${item.subject}`,
            updatedLabel: "Just now",
            inboxItemId: item.id,
            turns: [turn],
          },
        ];

    const newAsk: PermissionAsk | null = shouldAsk
      ? {
          id: `ask_${Date.now().toString(36)}`,
          sessionId,
          tool: "needs_resolve",
          reason:
            prev.permissionMode === "auto"
              ? "Reviewer escalated because resolving a hold promotes a candidate."
              : undefined,
          input: {
            needId: item.needId,
            runId: item.runId,
            resolution: wantsReject ? "reject" : "approve",
          },
          state: "open",
        }
      : null;

    const autoResolved = wantsResolve && !shouldAsk && item.status === "open";
    const nextInbox = prev.inbox.map((entry) =>
      entry.id !== item.id
        ? entry
        : {
            ...entry,
            unread: false,
            sessionId,
            ...(autoResolved
              ? {
                  status: "resolved" as const,
                  resolvedLabel: wantsReject ? "Declined" : "Approved",
                }
              : {}),
          },
    );

    return {
      ...prev,
      inbox: nextInbox,
      sessions: nextSessions,
      asks: newAsk ? [...prev.asks, newAsk] : prev.asks,
    };
  });
}

function resolveInboxDirectly(itemId: string, resolution: Api.NeedResolution, label: string) {
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) =>
      item.id !== itemId
        ? item
        : {
            ...item,
            unread: false,
            status: "resolved",
            resolvedLabel:
              resolution === "approve"
                ? label === "Add to research"
                  ? "Added to research"
                  : "Approved"
                : resolution === "dismiss"
                  ? "Dismissed"
                  : "Declined",
          },
    ),
  }));
}

function setInboxUnread(itemId: string, unread: boolean) {
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) => (item.id === itemId ? { ...item, unread } : item)),
  }));
}

function markAllInboxRead() {
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) => ({ ...item, unread: false })),
  }));
}

function toggleInboxStar(itemId: string) {
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) =>
      item.id === itemId ? { ...item, starred: !item.starred } : item,
    ),
  }));
}

function setInboxUnreadBatch(ids: ReadonlySet<string>, unread: boolean) {
  if (ids.size === 0) return;
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) => (ids.has(item.id) ? { ...item, unread } : item)),
  }));
}

function archiveInboxItems(ids: ReadonlySet<string>, archived = true) {
  if (ids.size === 0) return;
  setStore((prev) => ({
    ...prev,
    inbox: prev.inbox.map((item) =>
      ids.has(item.id) ? { ...item, archived, unread: archived ? false : item.unread } : item,
    ),
  }));
}

// =============================================================================
// Shared Calm Chat Components (fxbot + Magnesium)
// =============================================================================

function ThermyNavGlyph() {
  return (
    <span className="inline-flex size-4.5 items-center justify-center">
      <Thermy px={18} still />
    </span>
  );
}

function InboxUnreadBadge() {
  const state = useThermyStore();
  const unread = state.inbox.filter((i) => i.unread).length;
  if (unread <= 0) return null;
  return <M.Count>{unread}</M.Count>;
}

function CollapsedTrace({ steps }: { steps: readonly Chat.TraceStep[] }) {
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;

  const tools = steps.filter((s): s is Chat.TraceToolStep => s.type === "tool");
  const failed = tools.filter((t) => t.error).length;
  const thought = steps.some((s) => s.type === "reasoning");
  const title = !tools.length
    ? "Thought"
    : `${thought ? "Thought and used" : "Used"} ${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;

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
              {failed
                ? `${failed} failed`
                : `${steps.length} ${steps.length === 1 ? "step" : "steps"}`}
            </Chat.TraceDescription>
          </Chat.TraceLine>
        </Chat.TraceCollapsibleTrigger>
        <Chat.TraceCollapsibleContent>
          <Chat.TraceSteps steps={steps} toolLabels={THERMY_TOOL_LABELS} />
        </Chat.TraceCollapsibleContent>
      </Chat.TraceCollapsible>
    </Chat.Trace>
  );
}

function CopyReplyButton({ text }: { text: string }) {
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
        window.setTimeout(() => setCopied(false), 1800);
      }}
      className="text-quiet hover:text-foreground"
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </P.Button>
  );
}

function PermissionCallCard({
  ask,
  compact = false,
  onResolve,
}: {
  ask: PermissionAsk;
  compact?: boolean;
  onResolve: (decision: "allowed" | "always" | "denied", note?: string) => void;
}) {
  const [denying, setDenying] = useState(false);
  const [note, setNote] = useState("");
  const [expanded, setExpanded] = useState(false);

  const formatted = JSON.stringify(ask.input, null, 2);
  const long = formatted.length > 260;

  return (
    <section
      data-testid={`thermy-ask-${ask.id}`}
      aria-label={`Thermy wants to use ${ask.tool}`}
      className={`grid rounded-md border border-border bg-background text-sm ${
        compact ? "gap-2 p-2.5" : "gap-2.5 p-3"
      }`}
    >
      <p className="font-medium text-foreground">
        Thermy wants to use <code className="font-mono text-[13px]">{ask.tool}</code>
      </p>

      <div className="grid gap-1">
        <pre
          className={`m-0 overflow-auto rounded-sm bg-muted px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground ${
            compact ? "max-h-24" : "max-h-40"
          }`}
        >
          {long && !expanded ? `${formatted.slice(0, 260)}…` : formatted}
        </pre>
        {long && (
          <P.Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setExpanded((v) => !v)}
            className="justify-self-start text-xs text-soft"
          >
            {expanded ? "Show less" : "Show all"}
          </P.Button>
        )}
      </div>

      {ask.reason && <p className="text-xs text-soft">{ask.reason}</p>}

      {denying ? (
        <div className="flex flex-wrap items-center gap-2">
          <M.TextInput
            aria-label="Say why, if you like"
            placeholder="Say why, if you like"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="h-8 min-w-[10rem] flex-1 text-xs"
          />
          <P.Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={() => onResolve("denied", note)}
          >
            Deny
          </P.Button>
          <P.Button type="button" size="sm" variant="ghost" onClick={() => setDenying(false)}>
            Back
          </P.Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <P.Button type="button" size="sm" onClick={() => onResolve("allowed")}>
            Approve once
          </P.Button>
          <P.Button type="button" size="sm" variant="outline" onClick={() => onResolve("always")}>
            Always allow {ask.tool}
          </P.Button>
          <P.Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setDenying(true)}
            className="text-soft hover:text-foreground"
          >
            Deny
          </P.Button>
        </div>
      )}
    </section>
  );
}

function PermissionModeButton({
  mode,
  onPick,
  disabled = false,
}: {
  mode: PermissionMode;
  onPick: (next: PermissionMode) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const label = PERMISSION_MODES.find((m) => m.value === mode)?.label ?? "Ask";

  return (
    <>
      <P.InputGroupButton
        type="button"
        size="icon-sm"
        disabled={disabled}
        aria-label={`Permissions: ${label}`}
        title={`Permissions: ${label}`}
        data-testid="thermy-mode-button"
        onClick={() => setOpen(true)}
        className="rounded-md text-soft hover:text-foreground"
      >
        <ShieldIcon className="size-4" aria-hidden="true" />
      </P.InputGroupButton>

      <M.ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title="What Thermy can do alone"
        description="Read-only lookups run automatically. Choose how Thermy handles changes."
        className="sm:max-w-md"
      >
        <div className="grid gap-2 pt-1" role="radiogroup" aria-label="Permission mode">
          {PERMISSION_MODES.map((opt) => {
            const active = mode === opt.value;
            return (
              <P.Button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                variant={active ? "default" : "outline"}
                onClick={() => {
                  onPick(opt.value);
                  setOpen(false);
                }}
                className="h-auto justify-start rounded-md px-3 py-2.5 text-left whitespace-normal"
              >
                <span className="text-sm leading-snug font-normal">
                  <strong className="font-semibold">{opt.label}.</strong> {opt.about}
                </span>
              </P.Button>
            );
          })}
        </div>
      </M.ResponsiveDialog>
    </>
  );
}

/**
 * Full fxbot-style composer: paperclip attach, Shield permissions button (via fxbot places.composer),
 * inline $skill picker for enabled fxbot skills, auto-growing textarea, crisp send button.
 */
function FxbotComposer({
  state,
  placeholder,
  composerKind = "inline",
  showAttach = false,
  onSend,
}: {
  state: ThermyStoreState;
  placeholder: string;
  composerKind?: "inline" | "corner" | "inbox";
  showAttach?: boolean;
  onSend: (text: string, files: readonly string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [attached, setAttached] = useState<string[]>([]);
  const boxRef = useRef<HTMLTextAreaElement | null>(null);

  const enabledSkills = state.botPlugins.filter(
    (p) => p.installed && p.enabled && p.kind === "skill",
  );
  const skillMatch = /(?:^|\s)\$([a-z0-9-]*)$/i.exec(draft);
  const skillQuery = skillMatch ? skillMatch[1].toLowerCase() : null;
  const matchingSkills =
    skillQuery !== null
      ? enabledSkills.filter((s) => s.name.toLowerCase().includes(skillQuery))
      : [];

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  const submit = () => {
    if (!draft.trim() && attached.length === 0) return;
    onSend(draft, attached);
    setDraft("");
    setAttached([]);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="relative w-full"
    >
      {matchingSkills.length > 0 && (
        <div
          role="listbox"
          aria-label="Skills"
          className="absolute right-0 bottom-full left-0 z-20 mb-1.5 overflow-hidden rounded-md border border-edge bg-popover p-1 shadow-md"
        >
          {matchingSkills.map((skill) => (
            <button
              key={skill.id}
              type="button"
              onClick={() => {
                setDraft((cur) => cur.replace(/\$[a-z0-9-]*$/i, `$${skill.name} `));
                boxRef.current?.focus();
              }}
              className="flex w-full cursor-pointer items-baseline justify-between gap-3 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-chosen"
            >
              <span className="font-mono font-medium text-foreground">${skill.name}</span>
              <span className="truncate text-quiet">{skill.summary}</span>
            </button>
          ))}
        </div>
      )}

      <P.InputGroup className="h-auto flex-wrap items-end rounded-md border-edge bg-background px-1">
        {attached.length > 0 && (
          <div className="order-first flex w-full flex-wrap gap-1.5 px-2 pt-2">
            {attached.map((file, idx) => (
              <span
                key={`${file}-${idx}`}
                className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-muted px-2 py-0.5 text-xs text-foreground"
              >
                <FileTextIcon className="size-3 text-quiet" aria-hidden="true" />
                <span className="font-mono">{file}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file}`}
                  onClick={() => setAttached((cur) => cur.filter((_, i) => i !== idx))}
                  className="cursor-pointer text-quiet hover:text-foreground"
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}

        <P.InputGroupAddon align="inline-start" className="gap-0.5 pb-1.5 pl-1">
          {showAttach && (
            <P.InputGroupButton
              type="button"
              size="icon-sm"
              aria-label="Attach file"
              title="Attach file"
              onClick={() => {
                const sample = attached.length === 0 ? "kernel-profile.log" : "attempt-05.diff";
                if (!attached.includes(sample)) setAttached((cur) => [...cur, sample]);
              }}
              className="rounded-md text-soft hover:text-foreground"
            >
              <PaperclipIcon className="size-4" aria-hidden="true" />
            </P.InputGroupButton>
          )}
          <PermissionModeButton
            mode={state.permissionMode}
            onPick={(next) => setStore((prev) => ({ ...prev, permissionMode: next }))}
          />
        </P.InputGroupAddon>

        <P.InputGroupTextarea
          ref={boxRef}
          rows={1}
          data-thermy-composer={composerKind}
          aria-label={placeholder}
          placeholder={placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          className="max-h-40 min-h-0 py-2.5 text-sm"
        />

        <P.InputGroupAddon align="inline-end" className="pr-1 pb-1.5">
          <P.InputGroupButton
            type="submit"
            variant="default"
            size="icon-sm"
            disabled={!draft.trim() && attached.length === 0}
            aria-label="Send"
            className="rounded-md"
          >
            <ArrowUpIcon className="size-4" aria-hidden="true" />
          </P.InputGroupButton>
        </P.InputGroupAddon>
      </P.InputGroup>
    </form>
  );
}

function TurnsStream({ turns }: { turns: readonly ChatTurn[] }) {
  return (
    <>
      {turns.map((turn) => (
        <Fragment key={turn.id}>
          {turn.userText && (
            <Chat.Message align="end">
              <Chat.MessageContent>
                {turn.files && turn.files.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {turn.files.map((f) => (
                      <span
                        key={f}
                        className="inline-flex items-center gap-1 rounded-sm border border-border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-soft"
                      >
                        <FileTextIcon className="size-3" aria-hidden="true" />
                        {f}
                      </span>
                    ))}
                  </div>
                )}
                <Chat.Bubble align="end" variant="muted">
                  <Chat.BubbleContent className="rounded-md text-sm">
                    {turn.userText}
                  </Chat.BubbleContent>
                </Chat.Bubble>
              </Chat.MessageContent>
            </Chat.Message>
          )}
          {(turn.steps?.length || turn.reply) && (
            <Chat.Message align="start">
              <Chat.MessageContent className="gap-2.5">
                {turn.steps && turn.steps.length > 0 && <CollapsedTrace steps={turn.steps} />}
                {turn.reply && (
                  <div className="min-w-0 text-sm leading-relaxed text-foreground">
                    <Chat.Markdown mode="static">{turn.reply}</Chat.Markdown>
                  </div>
                )}
                {turn.done && turn.reply && (
                  <Chat.MessageFooter className="px-0 pt-0.5">
                    <CopyReplyButton text={turn.reply} />
                  </Chat.MessageFooter>
                )}
              </Chat.MessageContent>
            </Chat.Message>
          )}
        </Fragment>
      ))}
    </>
  );
}

function ThreadMenu({
  sessions,
  activeSession,
  onSelect,
  onNew,
}: {
  sessions: readonly ThermySession[];
  activeSession: ThermySession;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <P.DropdownMenu>
        <P.DropdownMenuTrigger asChild>
          <P.Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Switch Thermy thread"
            className="h-7 max-w-[260px] gap-1.5 rounded-md px-2 text-xs font-medium text-soft hover:text-foreground"
          >
            <span className="truncate">{activeSession.title}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
          </P.Button>
        </P.DropdownMenuTrigger>
        <P.DropdownMenuContent align="start" className="w-72">
          <P.DropdownMenuLabel className="text-xs font-medium text-quiet">
            Threads
          </P.DropdownMenuLabel>
          {sessions.map((s) => (
            <P.DropdownMenuItem
              key={s.id}
              onSelect={() => onSelect(s.id)}
              className="flex items-center justify-between gap-2 text-xs"
            >
              <span className="min-w-0 flex-1 truncate">{s.title}</span>
              <span className="shrink-0 font-mono text-[11px] text-quiet">{s.updatedLabel}</span>
            </P.DropdownMenuItem>
          ))}
          <P.DropdownMenuSeparator />
          <P.DropdownMenuItem onSelect={onNew} className="gap-1.5 text-xs">
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <span>New thread</span>
          </P.DropdownMenuItem>
        </P.DropdownMenuContent>
      </P.DropdownMenu>

      <P.Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="New thread"
        title="New thread"
        onClick={onNew}
        className="text-quiet hover:text-foreground"
      >
        <PlusIcon className="size-3.5" aria-hidden="true" />
      </P.Button>
    </div>
  );
}

function ThermyChatPane({
  state,
  routeContext,
  navigate,
  inlineFlow = false,
  mobileFlow = false,
  compact = false,
  showThreadMenu = false,
  showAttach = false,
  backToDesk,
  composerKind = "inline",
  placeholder,
}: {
  state: ThermyStoreState;
  routeContext?: PluginRouteContext;
  navigate?: (hash: string) => void;
  inlineFlow?: boolean;
  mobileFlow?: boolean;
  compact?: boolean;
  showThreadMenu?: boolean;
  showAttach?: boolean;
  backToDesk?: () => void;
  composerKind?: "inline" | "corner";
  placeholder?: string;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const activeSession =
    state.sessions.find((s) => s.id === state.activeSessionId) ?? state.sessions[0]!;
  const viewingPast = !activeSession.current;
  const isNoModel = state.toggleState === "no-model" || !state.selectedModel;
  const empty = activeSession.turns.length === 0;
  const openAsks = state.asks.filter(
    (a) => a.state === "open" && a.sessionId === activeSession.id,
  );
  const hasSkills = state.botPlugins.some((p) => p.installed && p.enabled && p.kind === "skill");

  const prevCountRef = useRef(activeSession.turns.length);
  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = activeSession.turns.length;
    if (activeSession.turns.length > prev && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }, [activeSession.id, activeSession.turns.length]);

  const maxW = compact ? "max-w-none" : "max-w-3xl";
  const padX = compact ? "px-3" : "px-4 sm:px-6";

  const composer = isNoModel ? null : (
    <div className={`mx-auto w-full ${maxW} ${padX} ${compact ? "pb-3" : "pb-4"}`}>
      <FxbotComposer
        state={state}
        composerKind={composerKind}
        showAttach={showAttach}
        placeholder={
          placeholder ?? (hasSkills ? "Message Thermy, or $ for a skill" : "Message Thermy")
        }
        onSend={(text, files) =>
          sendThermyMessage(text, { routeContext, files, sessionId: activeSession.id })
        }
      />
    </div>
  );

  const asksBlock =
    openAsks.length > 0 ? (
      <div className={`mx-auto grid w-full ${maxW} gap-2 ${padX} pb-2.5`}>
        {openAsks.map((ask) => (
          <PermissionCallCard
            key={ask.id}
            ask={ask}
            compact={compact}
            onResolve={(dec, note) => resolvePermissionAsk(ask.id, dec, note)}
          />
        ))}
      </div>
    ) : null;

  const threadContent = (
    <div
      className={`mx-auto flex w-full ${maxW} flex-col gap-5 ${padX} ${compact ? "py-3" : "py-5"}`}
    >
      <TurnsStream turns={activeSession.turns} />
    </div>
  );

  return (
    <div
      className={`flex min-w-0 flex-col bg-background ${
        inlineFlow ? "" : mobileFlow ? "lg:min-h-0 lg:flex-1" : "min-h-0 flex-1"
      }`}
    >
      {(showThreadMenu || viewingPast || backToDesk) && (
        <div className={`flex flex-none items-center justify-between gap-2 ${padX} pt-2 pb-1`}>
          {backToDesk ? (
            <div className="flex min-w-0 items-center gap-1.5 text-xs">
              <P.Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={backToDesk}
                className="gap-1 text-soft hover:text-foreground"
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>Morning desk</span>
              </P.Button>
              <span aria-hidden="true" className="text-quiet">
                /
              </span>
              <span className="truncate font-medium text-foreground">{activeSession.title}</span>
            </div>
          ) : viewingPast ? (
            <div className="flex min-w-0 items-center gap-1.5 text-xs">
              <P.Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  const cur = state.sessions.find((s) => s.current) ?? state.sessions[0]!;
                  setStore((prev) => ({ ...prev, activeSessionId: cur.id }));
                }}
                className="gap-1 text-soft hover:text-foreground"
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>Current chat</span>
              </P.Button>
              <span aria-hidden="true" className="text-quiet">
                /
              </span>
              <span className="truncate font-medium text-foreground">{activeSession.title}</span>
              {activeSession.inboxItemId && (
                <M.TextLink
                  href="#/plugins/inbox"
                  onClick={(e) => {
                    setStore((prev) => ({
                      ...prev,
                      selectedInboxId: activeSession.inboxItemId!,
                    }));
                    if (navigate) {
                      e.preventDefault();
                      navigate("#/plugins/inbox");
                    }
                  }}
                  className="ml-2 shrink-0 text-xs"
                >
                  View in Inbox
                </M.TextLink>
              )}
            </div>
          ) : (
            <ThreadMenu
              sessions={state.sessions}
              activeSession={activeSession}
              onSelect={(id) => setStore((prev) => ({ ...prev, activeSessionId: id }))}
              onNew={startFreshThread}
            />
          )}
        </div>
      )}

      {isNoModel ? (
        <div
          className={`flex flex-col items-center justify-center gap-3 text-center ${padX} ${
            inlineFlow ? "py-14" : "min-h-0 flex-1 pb-[10dvh]"
          }`}
        >
          <Thermy size={compact ? "small" : "medium"} asleep />
          <div className="flex max-w-sm flex-col gap-1">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Thermy has no provider
            </h2>
            <p className="text-sm text-soft">
              Connect a model provider in Setup › Providers to start chatting.
            </p>
          </div>
          <M.Act
            look="main"
            href="#/setup/providers"
            onClick={(e) => {
              if (navigate) {
                e.preventDefault();
                navigate("#/setup/providers");
              }
            }}
            className="mt-1 h-8 px-3 text-xs"
          >
            Open Providers
          </M.Act>
        </div>
      ) : empty ? (
        <div
          className={`flex flex-col items-center justify-center gap-5 ${
            inlineFlow ? "py-12" : "min-h-0 flex-1 pb-[12dvh]"
          }`}
        >
          <div className="flex flex-col items-center gap-3 text-center">
            <Thermy size={compact ? "small" : "medium"} />
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              Talk to Thermy
            </h2>
          </div>
          {composer}
        </div>
      ) : inlineFlow ? (
        <>
          {threadContent}
          {asksBlock}
          {composer}
        </>
      ) : (
        <>
          <div
            ref={viewportRef}
            className={
              mobileFlow
                ? "lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
                : "min-h-0 flex-1 overflow-y-auto"
            }
          >
            {threadContent}
          </div>
          {asksBlock}
          {composer}
        </>
      )}
    </div>
  );
}

// =============================================================================
// Home Operations Summary (Calm Inbox summary + Active runs — ZERO amber walls!)
// =============================================================================

function CompactRunList({
  runs,
  blockedRunIds,
}: {
  runs: readonly Api.RunSummary[];
  blockedRunIds: ReadonlySet<string>;
}) {
  if (runs.length === 0) {
    return (
      <p className="border-y py-3 text-xs text-soft">
        No runs yet. Ask Thermy to draft one or start a{" "}
        <M.TextLink href="#/campaigns/new">new campaign</M.TextLink>.
      </p>
    );
  }
  return (
    <M.HairlineList>
      {runs.map((r) => {
        const tone = r.openNeedsCount || blockedRunIds.has(r.runId) ? "needs" : Api.runTone(r.status);
        const word = formatRunSidebarWord(r);
        const modeLabel =
          r.mode === "hill_climb" ? "Hill-climb" : r.mode === "research" ? "Research" : "Goal";
        const tokens = r.usage
          ? Math.max(0, r.usage.inputTokens) + Math.max(0, r.usage.outputTokens)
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
              {word && (
                <span className="flex-none font-mono text-[11.5px] font-medium text-soft tabular-nums">
                  {word}
                </span>
              )}
            </div>
            <div className="flex min-w-0 items-center justify-between gap-2 text-[11.5px] text-quiet">
              <span className="truncate">
                {modeLabel} · {r.status.replace(/_/g, " ")}
              </span>
              {tokens > 0 && (
                <span className="flex-none font-mono text-[11px] tabular-nums">
                  {formatTokens(tokens)} tok
                </span>
              )}
            </div>
          </M.HairlineRow>
        );
      })}
    </M.HairlineList>
  );
}

function HomeSummaryBody({
  ctx,
  state,
  navigate,
  compact = false,
}: {
  ctx: PluginHomeSlotContext;
  state: ThermyStoreState;
  navigate?: (hash: string) => void;
  compact?: boolean;
}) {
  if (ctx.loading) {
    return (
      <div className="p-4">
        <M.Loading what="Loading workspace" />
      </div>
    );
  }
  if (ctx.error) {
    return (
      <div className="p-4">
        <M.Failure said={ctx.error} again={ctx.onReload} />
      </div>
    );
  }

  const openItems = state.inbox.filter((i) => i.status === "open");
  const unreadCount = openItems.filter((i) => i.unread).length;

  const openInboxItem = (itemId: string) => {
    setStore((prev) => ({
      ...prev,
      selectedInboxId: itemId,
      inbox: prev.inbox.map((i) => (i.id === itemId ? { ...i, unread: false } : i)),
    }));
    if (navigate) navigate("#/plugins/inbox");
    else window.location.hash = "#/plugins/inbox";
  };

  return (
    <div className={`flex flex-col gap-6 ${compact ? "p-4" : "py-6"}`}>
      {ctx.actionError && <M.Wrong said={ctx.actionError} />}

      {!ctx.readinessDismissed && ctx.readinessMissing.length > 0 && (
        <M.Callout
          tone="neutral"
          className="px-3 py-2"
          action={
            <M.Act
              type="button"
              look="text"
              onClick={ctx.onDismissReadiness}
              className="h-auto text-xs"
            >
              Dismiss
            </M.Act>
          }
        >
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
            <strong className="font-semibold text-soft">Finish setup</strong>
            {ctx.readinessMissing.map(([label, href]) => (
              <Fragment key={href}>
                <span aria-hidden="true" className="text-quiet">
                  ·
                </span>
                <M.TextLink href={href}>{label}</M.TextLink>
              </Fragment>
            ))}
          </span>
        </M.Callout>
      )}

      <section aria-label="Active runs" className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-[14px] font-semibold tracking-tight text-foreground tabular-nums">
            Active runs ({ctx.activeRuns.length})
          </h2>
          <M.TextLink href="#/campaigns" className="text-xs font-medium">
            View all
          </M.TextLink>
        </div>
        {compact ? (
          <CompactRunList runs={ctx.shownRuns} blockedRunIds={ctx.blockedRunIds} />
        ) : (
          <RunList
            runs={ctx.shownRuns}
            blockedRunIds={ctx.blockedRunIds}
            emptyText="No runs yet. Ask Thermy to draft one or start a new campaign."
            emptyAction={<M.Act href="#/campaigns/new">New campaign</M.Act>}
          />
        )}
      </section>

      {/* Calm Inbox Summary — replaces stacked amber NeedCard boxes on Home */}
      <section aria-label="Inbox summary" className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <h2 className="text-[14px] font-semibold tracking-tight text-foreground">Inbox</h2>
            <span className="font-mono text-xs text-quiet tabular-nums">
              {unreadCount > 0 ? `${unreadCount} unread` : `${openItems.length} open`}
            </span>
          </div>
          <M.TextLink
            href="#/plugins/inbox"
            onClick={(e) => {
              if (navigate) {
                e.preventDefault();
                navigate("#/plugins/inbox");
              }
            }}
            className="text-xs font-medium"
          >
            Open inbox
          </M.TextLink>
        </div>

        {openItems.length === 0 ? (
          <p className="border-y py-3 text-xs text-soft">
            Inbox clear — nothing waiting on you.
          </p>
        ) : (
          <M.HairlineList>
            {openItems.map((item) => {
              const linked = item.sessionId
                ? state.sessions.find((s) => s.id === item.sessionId)
                : undefined;
              const replies = linked?.turns.length ?? 0;
              return (
                <M.HairlineRow
                  key={item.id}
                  onClick={() => openInboxItem(item.id)}
                  className="flex-col items-stretch gap-1 px-2.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {item.unread && <M.Dot tone="needs" className="size-1.5" />}
                      <span
                        className={`truncate text-[13px] ${
                          item.unread ? "font-semibold text-foreground" : "font-medium text-soft"
                        }`}
                      >
                        {item.subject}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                      {item.timeLabel}
                    </span>
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-2 text-[11.5px] text-quiet">
                    <span className="truncate">
                      {item.campaignName} · {item.kindLabel}
                    </span>
                    {replies > 0 && (
                      <span className="shrink-0 font-mono text-[11px]">
                        {replies} {replies === 1 ? "reply" : "replies"}
                      </span>
                    )}
                  </div>
                </M.HairlineRow>
              );
            })}
          </M.HairlineList>
        )}
      </section>
    </div>
  );
}

// =============================================================================
// Gmail-Style Inbox Screen (`nav.item` · `#/plugins/inbox`)
// =============================================================================

function ThermyInboxScreen({ navigate }: { navigate?: (hash: string) => void }) {
  const state = useThermyStore();
  const [folder, setFolder] = useState<InboxFilter>("inbox");
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [layoutMode, setLayoutMode] = useState<"list" | "split">("list");
  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());

  const inboxItems = state.inbox.filter((i) => !i.archived && i.status === "open");
  const unreadInboxCount = inboxItems.filter((i) => i.unread).length;
  const starredCount = state.inbox.filter((i) => i.starred).length;
  const repliedCount = state.inbox.filter((i) => Boolean(i.sessionId)).length;
  const doneCount = state.inbox.filter((i) => i.status === "resolved" || i.archived).length;

  const uniqueLabels = Array.from(new Set(state.inbox.map((i) => i.kindLabel)));

  const q = searchQuery.trim().toLowerCase();
  const filtered = state.inbox.filter((item) => {
    if (folder === "inbox" && (item.archived || item.status !== "open")) return false;
    if (folder === "starred" && !item.starred) return false;
    if (folder === "replied" && !item.sessionId) return false;
    if (folder === "done" && item.status !== "resolved" && !item.archived) return false;
    if (labelFilter && item.kindLabel !== labelFilter) return false;
    if (q) {
      const hay = `${item.subject} ${item.preview} ${item.body} ${item.campaignName} ${item.kindLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const activeThreadId =
    layoutMode === "split"
      ? (openThreadId ?? state.selectedInboxId ?? filtered[0]?.id ?? null)
      : openThreadId;
  const selected = activeThreadId
    ? (state.inbox.find((i) => i.id === activeThreadId) ?? null)
    : null;
  const selectedIdx = selected ? filtered.findIndex((i) => i.id === selected.id) : -1;

  const linkedSession = selected?.sessionId
    ? state.sessions.find((s) => s.id === selected.sessionId)
    : undefined;
  const openAsks = linkedSession
    ? state.asks.filter((a) => a.state === "open" && a.sessionId === linkedSession.id)
    : [];

  const visibleIds = filtered.map((i) => i.id);
  const allVisibleChecked =
    visibleIds.length > 0 && visibleIds.every((id) => checkedIds.has(id));
  const someVisibleChecked = visibleIds.some((id) => checkedIds.has(id));

  const openThread = (item: InboxItem) => {
    setStore((prev) => ({
      ...prev,
      selectedInboxId: item.id,
      inbox: prev.inbox.map((x) => (x.id === item.id ? { ...x, unread: false } : x)),
    }));
    setOpenThreadId(item.id);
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

  const runBulk = (fn: (ids: ReadonlySet<string>) => void) => {
    fn(checkedIds);
    setCheckedIds(new Set());
  };

  const openLinkedInThermy = (sessionId: string) => {
    setStore((prev) => ({ ...prev, activeSessionId: sessionId }));
    if (navigate) navigate("#/plugins/thermy");
    else window.location.hash = "#/plugins/thermy";
  };

  const showThreadFull = layoutMode === "list" && selected !== null;
  const showListPane = layoutMode === "split" || !showThreadFull;
  const showDetailPane = layoutMode === "split" || showThreadFull;

  const folderItems: ReadonlyArray<{
    id: InboxFilter;
    label: string;
    count?: number;
    icon: typeof InboxIcon;
  }> = [
    { id: "inbox", label: "Inbox", count: unreadInboxCount || inboxItems.length, icon: InboxIcon },
    { id: "starred", label: "Starred", count: starredCount || undefined, icon: StarIcon },
    { id: "replied", label: "Replied", count: repliedCount || undefined, icon: MessageSquareIcon },
    { id: "done", label: "Done", count: doneCount || undefined, icon: CircleCheckIcon },
    { id: "all", label: "All mail", count: state.inbox.length || undefined, icon: MailIcon },
  ];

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
            <div className="hidden items-center rounded-md border border-border bg-surface-header/60 p-0.5 md:flex">
              <button
                type="button"
                onClick={() => {
                  setLayoutMode("list");
                  setOpenThreadId(null);
                }}
                aria-label="Gmail list view"
                aria-pressed={layoutMode === "list"}
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors ${
                  layoutMode === "list"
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
                className={`inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors ${
                  layoutMode === "split"
                    ? "bg-card font-medium text-foreground shadow-xs"
                    : "text-soft hover:text-foreground"
                }`}
              >
                <Columns2Icon className="size-3.5" aria-hidden="true" />
                <span>Split</span>
              </button>
            </div>
            {unreadInboxCount > 0 && (
              <P.Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={markAllInboxRead}
                className="h-7.5 rounded-md px-2.5 text-xs text-soft hover:text-foreground"
              >
                Mark all read
              </P.Button>
            )}
          </div>
        }
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Gmail-style Left Folder & Label Rail */}
        <aside
          aria-label="Inbox folders"
          className="flex flex-none flex-row items-center gap-1 overflow-x-auto border-b bg-sidebar/30 px-2.5 py-2 md:w-[196px] md:flex-col md:items-stretch md:gap-0.5 md:overflow-y-auto md:border-r md:border-b-0 md:px-2.5 md:py-3"
        >
          <P.Button
            type="button"
            variant="default"
            size="sm"
            onClick={() => {
              if (navigate) navigate("#/plugins/thermy");
              else window.location.hash = "#/plugins/thermy";
            }}
            className="mb-0 mr-1.5 h-8 shrink-0 gap-1.5 rounded-md px-3 text-xs md:mb-2.5 md:mr-0 md:w-full md:justify-start"
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <span>Ask Thermy</span>
          </P.Button>

          {folderItems.map((f) => {
            const Icon = f.icon;
            const active = folder === f.id && !labelFilter;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => {
                  setFolder(f.id);
                  setLabelFilter(null);
                  setOpenThreadId(null);
                  setCheckedIds(new Set());
                }}
                className={`flex shrink-0 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs transition-colors ${
                  active
                    ? "bg-chosen font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                    : "text-soft hover:bg-chosen/50 hover:text-foreground"
                }`}
              >
                <span className="flex items-center gap-2">
                  <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{f.label}</span>
                </span>
                {f.count !== undefined && f.count > 0 && (
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      active ? "font-semibold text-foreground" : "text-quiet"
                    }`}
                  >
                    {f.count}
                  </span>
                )}
              </button>
            );
          })}

          {uniqueLabels.length > 0 && (
            <div className="hidden pt-3 md:flex md:flex-col md:gap-0.5">
              <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wider text-quiet uppercase">
                Labels
              </div>
              {uniqueLabels.map((lbl) => {
                const active = labelFilter === lbl;
                return (
                  <button
                    key={lbl}
                    type="button"
                    onClick={() => {
                      setLabelFilter(active ? null : lbl);
                      setFolder("all");
                      setOpenThreadId(null);
                    }}
                    className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                      active
                        ? "bg-chosen font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "text-soft hover:bg-chosen/50 hover:text-foreground"
                    }`}
                  >
                    <TagIcon className="size-3 shrink-0 text-quiet" aria-hidden="true" />
                    <span className="truncate">{lbl}</span>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        {/* Main Gmail Mail List Pane */}
        {showListPane && (
          <div
            aria-label="Inbox messages"
            className={`flex min-h-0 min-w-0 flex-col bg-background ${
              layoutMode === "split"
                ? "border-r md:w-[380px] md:flex-none lg:w-[420px]"
                : "flex-1"
            }`}
          >
            {/* Gmail Search Bar */}
            <div className="flex flex-none items-center gap-2 border-b px-3 py-2 sm:px-4">
              <div className="relative flex flex-1 items-center">
                <SearchIcon
                  className="pointer-events-none absolute left-2.5 size-3.5 text-quiet"
                  aria-hidden="true"
                />
                <P.Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search mail by campaign, subject, or body…"
                  aria-label="Search inbox"
                  className="h-8 bg-surface-header/60 pl-8 pr-8 text-xs"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2 text-quiet hover:text-foreground"
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {/* Gmail Bulk Selection & Action Toolbar */}
            <div className="flex flex-none items-center justify-between gap-2 border-b bg-surface-header/30 px-3 py-1.5 sm:px-4">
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
                      onClick={() => runBulk((ids) => archiveInboxItems(ids, true))}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <ArchiveIcon className="size-3.5" aria-hidden="true" />
                      <span>Done</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => runBulk((ids) => setInboxUnreadBatch(ids, false))}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <MailOpenIcon className="size-3.5" aria-hidden="true" />
                      <span>Read</span>
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => runBulk((ids) => setInboxUnreadBatch(ids, true))}
                      className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                    >
                      <MailIcon className="size-3.5" aria-hidden="true" />
                      <span>Unread</span>
                    </P.Button>
                  </div>
                ) : (
                  <span className="text-xs text-quiet">
                    {labelFilter
                      ? `Label: ${labelFilter}`
                      : folderItems.find((f) => f.id === folder)?.label}
                  </span>
                )}
              </div>
              <span className="font-mono text-[11px] text-quiet tabular-nums">
                {filtered.length === 0 ? "0" : `1–${filtered.length}`} of {filtered.length}
              </span>
            </div>

            {/* Gmail Message Rows */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filtered.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
                  <InboxIcon className="size-6 text-quiet" aria-hidden="true" />
                  <p className="text-sm font-medium text-foreground">All caught up</p>
                  <p className="text-xs text-soft">
                    No messages match this folder{searchQuery ? ` for “${searchQuery}”` : ""}.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {filtered.map((item) => {
                    const isChecked = checkedIds.has(item.id);
                    const isSelected = layoutMode === "split" && selected?.id === item.id;
                    const thread = item.sessionId
                      ? state.sessions.find((s) => s.id === item.sessionId)
                      : undefined;
                    const replyCount = thread?.turns.length ?? 0;

                    return (
                      <div
                        key={item.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => openThread(item)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openThread(item);
                          }
                        }}
                        className={`group flex cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors sm:px-4 ${
                          isSelected
                            ? "bg-chosen shadow-[inset_2px_0_0_var(--brand-accent)]"
                            : isChecked
                              ? "bg-chosen/60"
                              : item.unread
                                ? "bg-card hover:bg-chosen/40"
                                : "bg-surface-header/25 hover:bg-chosen/40"
                        }`}
                      >
                        {/* Checkbox + Star */}
                        <div
                          className="flex shrink-0 items-center gap-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <P.Checkbox
                            checked={isChecked}
                            onCheckedChange={() => toggleCheck(item.id)}
                            aria-label={`Select ${item.subject}`}
                          />
                          <button
                            type="button"
                            aria-label={item.starred ? "Unstar message" : "Star message"}
                            onClick={() => toggleInboxStar(item.id)}
                            className={`rounded p-0.5 transition-colors ${
                              item.starred
                                ? "text-needs"
                                : "text-quiet/60 hover:text-foreground"
                            }`}
                          >
                            <StarIcon
                              className={`size-3.5 ${item.starred ? "fill-current" : ""}`}
                              aria-hidden="true"
                            />
                          </button>
                        </div>

                        {/* Gmail Row Body: 1-line horizontal on wide list, compact 2-line in split/mobile */}
                        <div
                          className={`flex min-w-0 flex-1 ${
                            layoutMode === "list"
                              ? "flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3"
                              : "flex-col gap-0.5"
                          }`}
                        >
                          {/* Sender + campaign */}
                          <div
                            className={`flex min-w-0 items-center gap-1.5 ${
                              layoutMode === "list" ? "sm:w-48 sm:shrink-0" : ""
                            }`}
                          >
                            {item.unread && <M.Dot tone="needs" className="size-1.5 shrink-0" />}
                            <span
                              className={`truncate text-[13px] ${
                                item.unread
                                  ? "font-semibold text-foreground"
                                  : "font-normal text-soft"
                              }`}
                            >
                              Thermy
                            </span>
                            {replyCount > 0 && (
                              <span className="shrink-0 font-mono text-[11px] text-quiet">
                                ({replyCount + 1})
                              </span>
                            )}
                            <span className="truncate font-mono text-[11px] text-quiet">
                              · {item.campaignName}
                            </span>
                          </div>

                          {/* Label + Subject — Snippet */}
                          <div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                            <P.Badge
                              variant="outline"
                              className="hidden h-4.5 shrink-0 px-1.5 text-[10px] font-medium text-soft sm:inline-flex"
                            >
                              {item.kindLabel}
                            </P.Badge>
                            <span
                              className={`truncate text-[13px] ${
                                item.unread
                                  ? "font-semibold text-foreground"
                                  : "font-normal text-foreground/85"
                              }`}
                            >
                              {item.subject}
                            </span>
                            <span className="hidden min-w-0 flex-1 truncate text-xs text-quiet sm:inline">
                              — {item.preview}
                            </span>
                          </div>
                        </div>

                        {/* Right status / timestamp / Gmail hover quick actions */}
                        <div
                          className="flex shrink-0 items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {item.status === "resolved" && item.resolvedLabel && (
                            <span className="hidden font-mono text-[11px] text-good lg:inline">
                              {item.resolvedLabel}
                            </span>
                          )}
                          <div className="hidden items-center gap-0.5 group-hover:flex">
                            <button
                              type="button"
                              title={item.archived ? "Move to Inbox" : "Mark done"}
                              aria-label={item.archived ? "Move to Inbox" : "Mark done"}
                              onClick={() =>
                                archiveInboxItems(new Set([item.id]), !item.archived)
                              }
                              className="rounded p-1 text-soft hover:bg-chosen hover:text-foreground"
                            >
                              <ArchiveIcon className="size-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={item.unread ? "Mark read" : "Mark unread"}
                              aria-label={item.unread ? "Mark read" : "Mark unread"}
                              onClick={() => setInboxUnread(item.id, !item.unread)}
                              className="rounded p-1 text-soft hover:bg-chosen hover:text-foreground"
                            >
                              {item.unread ? (
                                <MailOpenIcon className="size-3.5" aria-hidden="true" />
                              ) : (
                                <MailIcon className="size-3.5" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                          <span
                            className={`font-mono text-[11px] tabular-nums group-hover:hidden ${
                              item.unread ? "font-semibold text-foreground" : "text-quiet"
                            }`}
                          >
                            {item.timeLabel}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Gmail-Style Thread Reading + Direct Action + Reply View */}
        {showDetailPane && (
          <section
            aria-label="Message thread"
            className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
          >
            {!selected ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
                <MailOpenIcon className="size-6 text-quiet" aria-hidden="true" />
                <p className="text-sm text-soft">Select a message from Thermy to read or reply.</p>
              </div>
            ) : (
              <>
                {/* Gmail Thread Action Toolbar */}
                <div className="flex flex-none items-center justify-between gap-2 border-b bg-surface-header/30 px-3 py-1.5 sm:px-4">
                  <div className="flex items-center gap-1">
                    {layoutMode === "list" && (
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setOpenThreadId(null)}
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
                        archiveInboxItems(new Set([selected.id]), !selected.archived);
                        if (layoutMode === "list") setOpenThreadId(null);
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
                      onClick={() => setInboxUnread(selected.id, !selected.unread)}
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
                      onClick={() => toggleInboxStar(selected.id)}
                      className={selected.starred ? "text-needs" : "text-soft hover:text-foreground"}
                    >
                      <StarIcon
                        className={`size-3.5 ${selected.starred ? "fill-current" : ""}`}
                        aria-hidden="true"
                      />
                    </P.Button>
                  </div>

                  <div className="flex items-center gap-1">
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
                    {selectedIdx >= 0 && (
                      <div className="hidden items-center gap-0.5 pl-1 sm:flex">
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

                {/* Scrollable Gmail Thread Body */}
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6">
                    {/* Subject + Labels */}
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[18px] font-semibold tracking-tight text-foreground">
                        {selected.subject}
                      </h2>
                      <P.Badge variant="outline" className="text-[11px] text-soft">
                        {selected.kindLabel}
                      </P.Badge>
                      <a
                        href={`#/runs/${encodeURIComponent(selected.runId)}`}
                        className="rounded-md border border-border bg-surface-header/60 px-2 py-0.5 font-mono text-[11px] text-soft hover:text-foreground"
                      >
                        {selected.campaignName}
                      </a>
                    </div>

                    {/* Original Message Card (Gmail-style sender header + body) */}
                    <article className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <Thermy px={32} still />
                          <div className="flex flex-col">
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-[13px] font-semibold text-foreground">
                                Thermy
                              </span>
                              <span className="font-mono text-[11px] text-quiet">
                                &lt;thermy@thermite.local&gt;
                              </span>
                            </div>
                            <span className="text-[11.5px] text-quiet">to you</span>
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[11px] text-quiet">
                          {selected.timeLabel}
                        </span>
                      </div>

                      <div className="flex flex-col gap-3.5 text-sm leading-relaxed text-foreground">
                        <Chat.Markdown mode="static">{selected.body}</Chat.Markdown>

                        {selected.evidenceCode && (
                          <div className="grid gap-1.5">
                            {selected.evidenceLabel && (
                              <span className="font-mono text-[11.5px] text-quiet">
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

                      {/* 1-Click Resolution Action Bar */}
                      {selected.status === "open" && selected.actions.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-2 border-t pt-3.5">
                          {selected.actions.map((act) => (
                            <P.Button
                              key={act.resolution}
                              type="button"
                              size="sm"
                              variant={act.primary ? "default" : "outline"}
                              onClick={() =>
                                resolveInboxDirectly(selected.id, act.resolution, act.label)
                              }
                            >
                              {act.label}
                            </P.Button>
                          ))}
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 border-t pt-3 text-xs text-soft">
                          <M.Dot tone="good" className="size-1.5" />
                          <span>
                            Resolved ·{" "}
                            <strong className="font-medium text-foreground">
                              {selected.resolvedLabel ?? "Done"}
                            </strong>
                          </span>
                        </div>
                      )}
                    </article>

                    {/* Linked Thermy Session (email thread replies) */}
                    {linkedSession && linkedSession.turns.length > 0 ? (
                      <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4 sm:p-5">
                        <div className="flex items-center justify-between gap-2 border-b pb-2.5">
                          <span className="text-xs font-semibold text-foreground">
                            Thread replies ({linkedSession.turns.length})
                          </span>
                          <P.Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => openLinkedInThermy(linkedSession.id)}
                            className="text-xs text-soft hover:text-foreground"
                          >
                            Open in Thermy
                          </P.Button>
                        </div>
                        <TurnsStream turns={linkedSession.turns} />
                      </div>
                    ) : (
                      <p className="px-1 text-xs text-quiet">
                        Reply below to continue this thread with Thermy, or use the quick actions above.
                      </p>
                    )}
                  </div>
                </div>

                {/* Docked Permission Card if Thermy proposes a resolution in reply */}
                {openAsks.length > 0 && (
                  <div className="mx-auto grid w-full max-w-3xl gap-2 px-4 pb-2.5 sm:px-6">
                    {openAsks.map((ask) => (
                      <PermissionCallCard
                        key={ask.id}
                        ask={ask}
                        onResolve={(dec, note) => resolvePermissionAsk(ask.id, dec, note)}
                      />
                    ))}
                  </div>
                )}

                {/* Direct Reply Composer — turns this Inbox item into a live fxbot session */}
                <div className="mx-auto w-full max-w-3xl flex-none px-4 pb-4 sm:px-6">
                  <FxbotComposer
                    state={state}
                    composerKind="inbox"
                    placeholder={`Reply to Thermy about ${selected.campaignName}…`}
                    onSend={(text) => replyToInboxItem(selected.id, text)}
                  />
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
// Full fxbot Right Panel (`Details` | `Library` | `Memories`) on `#/plugins/thermy`
// =============================================================================

function ThermyBotPanel({
  state,
  navigate,
  labContent,
  onSelectSession,
  onNew,
  onClose,
}: {
  state: ThermyStoreState;
  navigate?: (hash: string) => void;
  /** Optional first tab (`Lab`) used by Model 2 Unified Canvas so Active runs + Inbox sit beside Details/Library/Memories. */
  labContent?: ReactNode;
  onSelectSession: (id: string) => void;
  onNew: () => void;
  onClose?: () => void;
}) {
  const [tab, setTab] = useState<"lab" | "details" | "library" | "memories">(
    labContent ? "lab" : "details",
  );
  const [memQuery, setMemQuery] = useState("");
  const [memDraft, setMemDraft] = useState("");
  const [previewItem, setPreviewItem] = useState<FxbotLibraryItem | null>(null);

  const providerName =
    SYNCED_PROVIDERS.find((p) => p.id === state.selectedProvider)?.name ?? "None";
  const modeLabel =
    PERMISSION_MODES.find((m) => m.value === state.permissionMode)?.label ?? "Ask";
  const activePlugins = state.botPlugins.filter((p) => p.installed && p.enabled);

  const filteredMemories = state.memories.filter((m) =>
    m.text.toLowerCase().includes(memQuery.trim().toLowerCase()),
  );
  const recentLib = state.library.filter((i) => i.group === "recent");
  const olderLib = state.library.filter((i) => i.group === "older");

  const tabs = [
    ...(labContent ? [{ id: "lab", label: "Lab" }] : []),
    { id: "details", label: "Details" },
    { id: "library", label: "Library", count: state.library.length },
    { id: "memories", label: "Memories", count: state.memories.length },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex flex-none items-center justify-between gap-2 border-b px-3.5">
        <M.Tabs
          label="Thermy panel"
          bare
          chosen={tab}
          onChoose={(id) => setTab(id as "lab" | "details" | "library" | "memories")}
          tabs={tabs}
        />
        {onClose && (
          <P.Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close panel"
            onClick={onClose}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </P.Button>
        )}
      </div>

      <div
        className={`flex min-h-0 flex-1 flex-col overflow-y-auto text-sm ${
          tab === "lab" ? "" : "gap-5 p-4"
        }`}
      >
        {tab === "lab" && labContent}
        {tab === "details" && (
          <>
            <dl className="grid gap-3 text-xs">
              <div className="grid gap-0.5">
                <dt className="text-quiet">Provider</dt>
                <dd className="text-foreground">{providerName}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-quiet">Model</dt>
                <dd className="font-mono text-foreground">{state.selectedModel || "None"}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-quiet">Permissions</dt>
                <dd className="text-foreground">{modeLabel}</dd>
              </div>
              <div className="grid gap-1">
                <div className="flex items-center justify-between">
                  <dt className="text-quiet">Bot plugins ({activePlugins.length})</dt>
                  <M.TextLink
                    href="#/setup/thermy"
                    onClick={(e) => {
                      if (navigate) {
                        e.preventDefault();
                        navigate("#/setup/thermy");
                      }
                    }}
                    className="text-xs"
                  >
                    Manage
                  </M.TextLink>
                </div>
                <dd className="text-xs leading-relaxed text-foreground">
                  {activePlugins.map((p) => p.name).join(", ")}
                </dd>
              </div>
            </dl>

            <section aria-label="Sessions" className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">Sessions</h3>
                <P.Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={onNew}
                  className="gap-1 text-xs text-soft hover:text-foreground"
                >
                  <PlusIcon className="size-3" aria-hidden="true" />
                  <span>New</span>
                </P.Button>
              </div>

              <M.HairlineList>
                {state.sessions.map((s) => {
                  const selected = s.id === state.activeSessionId;
                  return (
                    <M.HairlineRow
                      key={s.id}
                      selected={selected}
                      onClick={() => onSelectSession(s.id)}
                      className="flex-col items-start gap-0.5 px-2.5 py-2"
                    >
                      <span className="w-full truncate text-[13px] font-medium text-foreground">
                        {s.title}
                      </span>
                      <span className="flex items-center gap-1.5 font-mono text-[11px] text-quiet">
                        <span>{s.updatedLabel}</span>
                        {s.inboxItemId && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Inbox</span>
                          </>
                        )}
                      </span>
                    </M.HairlineRow>
                  );
                })}
              </M.HairlineList>
            </section>
          </>
        )}

        {tab === "library" && (
          <div className="flex flex-col gap-5">
            {recentLib.length > 0 && (
              <section aria-label="This week" className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold text-foreground">This week</h3>
                <M.HairlineList>
                  {recentLib.map((item) => (
                    <M.HairlineRow
                      key={item.id}
                      onClick={() => setPreviewItem(item)}
                      className="gap-2.5 px-2.5 py-2"
                    >
                      <FileTextIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {item.name}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-quiet">
                        {item.sizeLabel}
                      </span>
                    </M.HairlineRow>
                  ))}
                </M.HairlineList>
              </section>
            )}

            {olderLib.length > 0 && (
              <section aria-label="Older" className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold text-foreground">Older</h3>
                <M.HairlineList>
                  {olderLib.map((item) => (
                    <M.HairlineRow
                      key={item.id}
                      onClick={() => setPreviewItem(item)}
                      className="gap-2.5 px-2.5 py-2"
                    >
                      <FileTextIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {item.name}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-quiet">
                        {item.sizeLabel}
                      </span>
                    </M.HairlineRow>
                  ))}
                </M.HairlineList>
              </section>
            )}
          </div>
        )}

        {tab === "memories" && (
          <div className="flex flex-col gap-3">
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const text = memDraft.trim();
                if (!text) return;
                setStore((prev) => ({
                  ...prev,
                  memories: [
                    { id: `mem_${Date.now().toString(36)}`, text, updatedLabel: "Just now", by: "You" },
                    ...prev.memories,
                  ],
                }));
                setMemDraft("");
              }}
            >
              <M.TextInput
                aria-label="Add a memory for Thermy"
                placeholder="Something Thermy should remember…"
                value={memDraft}
                onChange={(e) => setMemDraft(e.target.value)}
                className="h-8 text-xs"
              />
              {memDraft.trim() && (
                <P.Button type="submit" size="xs" className="self-start">
                  Add memory
                </P.Button>
              )}
            </form>

            <div className="relative">
              <SearchIcon
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
                aria-hidden="true"
              />
              <M.TextInput
                aria-label="Search memories"
                placeholder="Search memories"
                value={memQuery}
                onChange={(e) => setMemQuery(e.target.value)}
                className="h-8 pl-8 text-xs"
              />
            </div>

            {filteredMemories.length === 0 ? (
              <p className="text-xs text-soft">No memories match.</p>
            ) : (
              <M.HairlineList>
                {filteredMemories.map((mem) => (
                  <div key={mem.id} className="flex flex-col gap-1.5 px-2.5 py-2.5 text-xs">
                    <p className="leading-relaxed text-foreground">{mem.text}</p>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-quiet">
                      <span>
                        {mem.updatedLabel} · {mem.by}
                      </span>
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          setStore((prev) => ({
                            ...prev,
                            memories: prev.memories.filter((m) => m.id !== mem.id),
                          }))
                        }
                        className="h-auto px-1 text-[11px] text-soft hover:text-foreground"
                      >
                        Forget
                      </P.Button>
                    </div>
                  </div>
                ))}
              </M.HairlineList>
            )}
          </div>
        )}
      </div>

      <M.ResponsiveDialog
        open={Boolean(previewItem)}
        onOpenChange={(open) => !open && setPreviewItem(null)}
        title={previewItem?.name ?? ""}
        description={
          previewItem ? `${previewItem.sizeLabel} · Saved ${previewItem.updatedLabel}` : undefined
        }
      >
        {previewItem && (
          <pre className="m-0 max-h-80 overflow-auto rounded-md border border-border bg-muted/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
            {previewItem.previewText}
          </pre>
        )}
      </M.ResponsiveDialog>
    </div>
  );
}

// =============================================================================
// Shared Morning Desk Components (Models 1, 2 & 3)
// =============================================================================

function MorningBriefHero({
  state,
  subtitle,
  navigate,
  onOpenInboxItem,
  onIgnite,
}: {
  state: ThermyStoreState;
  subtitle?: string;
  navigate?: (hash: string) => void;
  onOpenInboxItem: (itemId: string) => void;
  onIgnite: (text: string, files: readonly string[]) => void;
}) {
  const isNoModel = state.toggleState === "no-model" || !state.selectedModel;
  const isFresh = state.toggleState === "fresh-empty";
  const hasSkills = state.botPlugins.some((p) => p.installed && p.enabled && p.kind === "skill");

  return (
    <div className="flex w-full flex-col gap-5">
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center gap-2.5">
          <Thermy size="small" />
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h2 className="text-[18px] font-semibold tracking-tight text-foreground">
              Good morning
            </h2>
            {subtitle && (
              <span className="font-mono text-xs text-quiet">{subtitle}</span>
            )}
          </div>
        </div>

        {isNoModel ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm leading-relaxed text-soft">
              Connect a model provider in Setup › Providers so Thermy can brief you on overnight runs
              and start conversations.
            </p>
            <M.Act
              look="main"
              href="#/setup/providers"
              onClick={(e) => {
                if (navigate) {
                  e.preventDefault();
                  navigate("#/setup/providers");
                }
              }}
              className="h-8 px-3 text-xs"
            >
              Open Providers
            </M.Act>
          </div>
        ) : isFresh ? (
          <p className="text-sm leading-relaxed text-soft">
            Your lab is ready. Describe what you want to optimize, drop a paper, or ask Thermy to
            check your enrolled machines.
          </p>
        ) : (
          <p className="text-[14.5px] leading-relaxed text-foreground">
            Overnight,{" "}
            <M.TextLink href="#/runs/run_hc_matmul">matmul-cpu</M.TextLink> climbed to{" "}
            <strong className="font-semibold">+66.7%</strong> across 9 attempts, and{" "}
            <M.TextLink href="#/runs/run_goal_cuda">cuda-kernel-port</M.TextLink> beat its 420
            TFLOP/s target on attempt #5 — waiting in{" "}
            <M.TextLink
              href="#/plugins/inbox"
              onClick={(e) => {
                e.preventDefault();
                onOpenInboxItem("inb_audit_cuda");
              }}
            >
              Inbox
            </M.TextLink>{" "}
            for a quick comment check. Both machines are healthy and zero breakers tripped.
          </p>
        )}
      </div>

      {!isNoModel && (
        <FxbotComposer
          state={state}
          composerKind="inline"
          showAttach
          placeholder={
            hasSkills ? "Ask Thermy, or $ for a skill" : "Ask Thermy anything about your lab…"
          }
          onSend={onIgnite}
        />
      )}
    </div>
  );
}

function RecentThreadsList({
  sessions,
  onOpenSession,
  onOpenAll,
}: {
  sessions: readonly ThermySession[];
  onOpenSession: (id: string) => void;
  onOpenAll?: () => void;
}) {
  const nonEmpty = sessions.filter((s) => s.turns.length > 0).slice(0, 3);
  if (nonEmpty.length === 0) return null;

  return (
    <section aria-label="Recent Thermy threads" className="flex w-full flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-semibold text-quiet">Recent threads</h3>
        {onOpenAll && (
          <button
            type="button"
            onClick={onOpenAll}
            className="cursor-pointer text-xs font-medium text-soft hover:text-foreground"
          >
            All threads
          </button>
        )}
      </div>
      <M.HairlineList>
        {nonEmpty.map((s) => (
          <M.HairlineRow
            key={s.id}
            onClick={() => onOpenSession(s.id)}
            className="justify-between gap-3 px-2.5 py-2"
          >
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
              {s.title}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
              {s.updatedLabel}
            </span>
          </M.HairlineRow>
        ))}
      </M.HairlineList>
    </section>
  );
}

// =============================================================================
// Slot 1: Home (`home.main`) — Comparing All 3 Morning Integration Models + v3
// =============================================================================

function ThermyHomeSurface({ slotCtx }: { slotCtx: PluginSlotContext }) {
  const state = useThermyStore();
  const home = slotCtx.homeContext;
  const [unifiedMode, setUnifiedMode] = useState<"desk" | "chat">("desk");
  const [unifiedRailOpen, setUnifiedRailOpen] = useState(true);

  useEffect(() => {
    setUnifiedMode("desk");
  }, [state.homeLayout, state.toggleState]);

  if (!home) return slotCtx.renderDefault?.() ?? null;

  const unreadCount = state.inbox.filter((i) => i.unread).length;

  const barMeta = (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="whitespace-nowrap">{home.activeRuns.length} active</span>
      <span aria-hidden="true">·</span>
      <span className="whitespace-nowrap">
        {home.onlineCount} {home.onlineCount === 1 ? "machine" : "machines"}
      </span>
      {unreadCount > 0 && (
        <>
          <span aria-hidden="true">·</span>
          <span className="whitespace-nowrap">{unreadCount} unread</span>
        </>
      )}
    </span>
  );

  const newCampaignBtn = (
    <M.Act icon={PlusIcon} href="#/campaigns/new" className="h-8 px-3 text-xs">
      New campaign
    </M.Act>
  );

  const openInboxItem = (itemId: string) => {
    setStore((prev) => ({
      ...prev,
      selectedInboxId: itemId,
      inbox: prev.inbox.map((i) => (i.id === itemId ? { ...i, unread: false } : i)),
    }));
    if (slotCtx.navigate) slotCtx.navigate("#/plugins/inbox");
    else window.location.hash = "#/plugins/inbox";
  };

  const liftToThermyWithPrompt = (text: string, files: readonly string[] = []) => {
    launchNewThreadWithPrompt(text, files);
    if (slotCtx.navigate) slotCtx.navigate("#/plugins/thermy");
    else window.location.hash = "#/plugins/thermy";
  };

  const liftToThermySession = (sessionId: string) => {
    setStore((prev) => ({ ...prev, activeSessionId: sessionId }));
    if (slotCtx.navigate) slotCtx.navigate("#/plugins/thermy");
    else window.location.hash = "#/plugins/thermy";
  };

  // ---------------------------------------------------------------------------
  // MODEL 1: Morning Desk -> Seamless Lift into Thermy (Lovable x Lab Chief-of-Staff)
  // ---------------------------------------------------------------------------
  if (state.homeLayout === "morning-desk") {
    return (
      <M.Workbench>
        <M.WorkbenchBar title="Home" meta={barMeta} actions={newCampaignBtn} />
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          <div className="flex min-w-0 flex-col border-b bg-background lg:min-h-0 lg:flex-[2] lg:overflow-y-auto lg:border-r lg:border-b-0">
            <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-8 px-5 py-10 sm:px-8">
              <MorningBriefHero
                state={state}
                navigate={slotCtx.navigate}
                onOpenInboxItem={openInboxItem}
                onIgnite={liftToThermyWithPrompt}
              />
              <RecentThreadsList
                sessions={state.sessions}
                onOpenSession={liftToThermySession}
                onOpenAll={() => slotCtx.navigate?.("#/plugins/thermy")}
              />
            </div>
          </div>

          <aside
            aria-label="Active runs and inbox summary"
            className="min-w-0 flex-none bg-sidebar/25 lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
          >
            <HomeSummaryBody ctx={home} state={state} navigate={slotCtx.navigate} compact />
          </aside>
        </main>
      </M.Workbench>
    );
  }

  // ---------------------------------------------------------------------------
  // MODEL 2: Unified Morphing Canvas (Home IS Thermy — zero duplicate sidebar tab!)
  // ---------------------------------------------------------------------------
  if (state.homeLayout === "unified-morph") {
    return (
      <M.Workbench>
        <M.WorkbenchBar
          title="Home"
          meta={barMeta}
          actions={
            <>
              <P.Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Toggle lab and Thermy panel"
                title="Toggle panel"
                aria-expanded={unifiedRailOpen}
                onClick={() => setUnifiedRailOpen((v) => !v)}
                className="size-8 rounded-md text-soft hover:text-foreground"
              >
                <PanelRightIcon className="size-4" aria-hidden="true" />
              </P.Button>
              <M.Act
                icon={SlidersHorizontalIcon}
                href="#/setup/thermy"
                className="hidden h-8 px-2.5 text-xs sm:inline-flex"
              >
                Thermy
              </M.Act>
              {newCampaignBtn}
            </>
          }
        />

        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          <div
            className={`flex min-w-0 flex-col border-b bg-background lg:min-h-0 lg:flex-[2] lg:border-b-0 ${
              unifiedRailOpen ? "lg:border-r" : ""
            }`}
          >
            {unifiedMode === "desk" ? (
              <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-8 px-5 py-10 sm:px-8">
                <MorningBriefHero
                  state={state}
                  subtitle="Unified Home · Thermy"
                  navigate={slotCtx.navigate}
                  onOpenInboxItem={openInboxItem}
                  onIgnite={(text, files) => {
                    launchNewThreadWithPrompt(text, files);
                    setUnifiedMode("chat");
                  }}
                />
                <RecentThreadsList
                  sessions={state.sessions}
                  onOpenSession={(id) => {
                    setStore((prev) => ({ ...prev, activeSessionId: id }));
                    setUnifiedMode("chat");
                  }}
                />
              </div>
            ) : (
              <ThermyChatPane
                state={state}
                navigate={slotCtx.navigate}
                showAttach
                mobileFlow
                backToDesk={() => setUnifiedMode("desk")}
              />
            )}
          </div>

          {unifiedRailOpen && (
            <aside
              aria-label="Lab overview and Thermy panel"
              className="flex min-w-0 flex-none flex-col bg-sidebar/25 lg:min-h-0 lg:w-[348px] lg:overflow-hidden"
            >
              <ThermyBotPanel
                state={state}
                navigate={slotCtx.navigate}
                labContent={
                  <HomeSummaryBody ctx={home} state={state} navigate={slotCtx.navigate} compact />
                }
                onSelectSession={(id) => {
                  setStore((prev) => ({ ...prev, activeSessionId: id }));
                  setUnifiedMode("chat");
                }}
                onNew={() => {
                  startFreshThread();
                  setUnifiedMode("chat");
                }}
              />
            </aside>
          )}
        </main>
      </M.Workbench>
    );
  }

  // ---------------------------------------------------------------------------
  // MODEL 3: Chief-of-Staff Desk (Overnight Brief + Suggested Moves + Active Runs + Inbox)
  // ---------------------------------------------------------------------------
  if (state.homeLayout === "chief-of-staff") {
    const isFresh = state.toggleState === "fresh-empty";
    const isNoModel = state.toggleState === "no-model" || !state.selectedModel;

    const suggestedMoves =
      isFresh || isNoModel
        ? []
        : [
            {
              id: "move_audit",
              title: "Attempt #5 on cuda-kernel-port only added a comment near accuracy checks",
              detail: "428.1 TFLOP/s · all 4 goals pass · waiting in Inbox",
              actionLabel: "Review in Inbox",
              run: () => openInboxItem("inb_audit_cuda"),
            },
            {
              id: "move_matmul",
              title: "matmul-cpu climbed +14.2% overnight (#19 promoted on cpu-node-1)",
              detail: "See which kernel change drove the speedup and what to try next",
              actionLabel: "Ask Thermy why",
              run: () =>
                liftToThermyWithPrompt(
                  "Explain what changed in matmul-cpu attempt #19 that gave +14.2% overnight and suggest the next optimization.",
                ),
            },
            {
              id: "move_idle",
              title: "mac-studio-1 is idle with zero queued jobs",
              detail: "M2 Ultra · ready for an MLX quantization or eval campaign",
              actionLabel: "Draft campaign",
              run: () =>
                liftToThermyWithPrompt(
                  "Draft a minimal thermite.yaml for a new benchmark campaign targeting mac-studio-1.",
                ),
            },
          ];

    return (
      <M.Workbench>
        <M.WorkbenchBar title="Home" meta={barMeta} actions={newCampaignBtn} />
        <main className="min-h-0 flex-1 overflow-y-auto bg-background">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-8 sm:px-6">
            <MorningBriefHero
              state={state}
              subtitle="since 11:40 PM"
              navigate={slotCtx.navigate}
              onOpenInboxItem={openInboxItem}
              onIgnite={liftToThermyWithPrompt}
            />

            {suggestedMoves.length > 0 && (
              <section aria-label="Suggested next moves" className="flex flex-col gap-2">
                <h2 className="text-[14px] font-semibold tracking-tight text-foreground">
                  Suggested next moves
                </h2>
                <M.HairlineList>
                  {suggestedMoves.map((move) => (
                    <div
                      key={move.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-2.5 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-[13.5px] font-medium text-foreground">
                          {move.title}
                        </span>
                        <span className="text-xs text-quiet">{move.detail}</span>
                      </div>
                      <P.Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={move.run}
                        className="h-7.5 shrink-0 px-2.5 text-xs"
                      >
                        {move.actionLabel}
                      </P.Button>
                    </div>
                  ))}
                </M.HairlineList>
              </section>
            )}

            <HomeSummaryBody ctx={home} state={state} navigate={slotCtx.navigate} />
          </div>
        </main>
      </M.Workbench>
    );
  }

  // ---------------------------------------------------------------------------
  // v3 Comparison: 2/3 Live Chat + 1/3 Active Runs (top) & Inbox (below)
  // ---------------------------------------------------------------------------
  return (
    <M.Workbench>
      <M.WorkbenchBar title="Home" meta={barMeta} actions={newCampaignBtn} />
      <main className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        <div className="flex min-w-0 flex-col border-b lg:min-h-0 lg:flex-[2] lg:border-r lg:border-b-0">
          <ThermyChatPane
            state={state}
            navigate={slotCtx.navigate}
            showThreadMenu
            showAttach
            mobileFlow
          />
        </div>
        <aside
          aria-label="Active runs and inbox summary"
          className="min-w-0 flex-none bg-sidebar/25 lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
        >
          <HomeSummaryBody ctx={home} state={state} navigate={slotCtx.navigate} compact />
        </aside>
      </main>
    </M.Workbench>
  );
}

// =============================================================================
// Slot 2: Dedicated Thermy Workbench (`nav.item`, `#/plugins/thermy`)
// =============================================================================

function ThermyWorkbenchScreen({ navigate }: { navigate?: (hash: string) => void }) {
  const state = useThermyStore();
  const [panelOpen, setPanelOpen] = useState(
    () => typeof window !== "undefined" && window.innerWidth >= 768,
  );

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Thermy"
        meta={state.selectedModel || undefined}
        actions={
          <>
            <P.Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Details, library and memories"
              title="Details, library and memories"
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen((v) => !v)}
              className="size-8 rounded-md text-soft hover:text-foreground"
            >
              <PanelRightIcon className="size-4" aria-hidden="true" />
            </P.Button>
            <M.Act
              icon={SlidersHorizontalIcon}
              href="#/setup/thermy"
              className="h-8 px-2.5 text-xs"
            >
              Settings
            </M.Act>
          </>
        }
      />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ThermyChatPane state={state} navigate={navigate} showAttach />
        </div>

        {panelOpen && (
          <aside
            aria-label="Thermy details, library and memories"
            className="absolute inset-y-0 right-0 z-30 flex w-[312px] max-w-[90vw] flex-col border-l bg-background shadow-md md:static md:shadow-none"
          >
            <ThermyBotPanel
              state={state}
              navigate={navigate}
              onSelectSession={(id) => {
                setStore((prev) => ({ ...prev, activeSessionId: id }));
                if (window.innerWidth < 768) setPanelOpen(false);
              }}
              onNew={() => {
                startFreshThread();
                if (window.innerWidth < 768) setPanelOpen(false);
              }}
              onClose={() => setPanelOpen(false)}
            />
          </aside>
        )}
      </div>
    </M.Workbench>
  );
}

// =============================================================================
// Slot 3: Page-Aware Corner Popover (`shell.corner` · ⌘J / Ctrl+J)
// =============================================================================

function ThermyCornerSurface({ slotCtx }: { slotCtx: PluginSlotContext }) {
  const state = useThermyStore();
  const route = slotCtx.routeContext;
  const externalOpen = Boolean(slotCtx.cornerOpen);
  const setOpen = slotCtx.onCornerOpenChange;

  const isInlineChatRoute =
    route?.kind === "home" ||
    (route?.kind === "plugin" && (route.pluginId === "thermy" || route.pluginId === "inbox"));

  useEffect(() => {
    if (isInlineChatRoute) {
      if (state.cornerForceOpen) {
        setStore((prev) => (prev.cornerForceOpen ? { ...prev, cornerForceOpen: false } : prev));
      }
      if (externalOpen) setOpen?.(false);
      return;
    }
    if (window.location.hash.includes("thermyCorner=1") && !externalOpen) {
      setOpen?.(true);
    }
  }, [route?.hash, isInlineChatRoute]);

  if (isInlineChatRoute) return null;

  const open = externalOpen || state.cornerForceOpen;

  const closeCorner = () => {
    setStore((prev) => (prev.cornerForceOpen ? { ...prev, cornerForceOpen: false } : prev));
    setOpen?.(false);
  };

  const pendingAsks = state.asks.filter((a) => a.state === "open").length;

  if (!open) {
    if (route?.kind === "setup" && route.setupSection === "thermy") return null;
    return (
      <div className="fixed right-4 bottom-4 z-40">
        <button
          type="button"
          onClick={() => setOpen?.(true)}
          aria-label="Open Thermy (⌘J)"
          className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-edge bg-background px-2.5 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-chosen focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ThermyNavGlyph />
          <span>Thermy</span>
          {pendingAsks > 0 && <M.Dot tone="needs" className="size-1.5" />}
          <kbd className="hidden font-mono text-[11px] font-normal text-quiet sm:inline">⌘J</kbd>
        </button>
      </div>
    );
  }

  const contextShort = route?.label?.split(" · ")[0] ?? "this page";

  return (
    <section
      aria-label="Thermy assistant"
      data-testid="thermy-corner-popover"
      className="fixed inset-x-2 bottom-2 z-40 flex h-[min(540px,76dvh)] flex-col overflow-hidden rounded-md border border-edge bg-background shadow-lg sm:inset-x-auto sm:right-4 sm:bottom-4 sm:w-[400px]"
    >
      <header className="flex h-11 flex-none items-center justify-between gap-2 border-b px-3">
        <div className="flex min-w-0 items-center gap-2">
          <ThermyNavGlyph />
          <span className="text-[13px] font-semibold text-foreground">Thermy</span>
          <span className="truncate font-mono text-[11px] text-quiet">{contextShort}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <P.Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="Open full screen"
            aria-label="Open full screen"
            onClick={() => {
              closeCorner();
              slotCtx.navigate?.("#/plugins/thermy");
            }}
          >
            <Maximize2Icon className="size-3.5" aria-hidden="true" />
          </P.Button>
          <P.Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="Close (⌘J)"
            aria-label="Close Thermy"
            onClick={closeCorner}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </P.Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        <ThermyChatPane
          state={state}
          routeContext={route}
          navigate={(h) => {
            closeCorner();
            slotCtx.navigate?.(h);
          }}
          compact
          composerKind="corner"
          placeholder={`Ask about ${contextShort}…`}
        />
      </div>
    </section>
  );
}

// =============================================================================
// Slot 4: Setup › Thermy (`setup.section` · `#/setup/thermy`)
// Full fxbot Bot Configuration: General | Bot plugins (fxbot registry/MCP/skills) | Memories
// =============================================================================

function ThermySetupSection({ navigate }: { navigate?: (hash: string) => void }) {
  const state = useThermyStore();
  const [sectionTab, setSectionTab] = useState<"general" | "plugins" | "memories">("general");
  const [pluginView, setPluginView] = useState<"installed" | "browse">("installed");
  const [pluginQuery, setPluginQuery] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [memDraft, setMemDraft] = useState("");
  const [savedNotice, setSavedNotice] = useState("");

  const currentProvider =
    SYNCED_PROVIDERS.find((p) => p.id === state.selectedProvider) ?? SYNCED_PROVIDERS[0];

  const notifySaved = (msg: string) => {
    setSavedNotice(msg);
    window.setTimeout(() => setSavedNotice(""), 2400);
  };

  const activeModeAbout =
    PERMISSION_MODES.find((m) => m.value === state.permissionMode)?.about ?? "";

  const installedPlugins = state.botPlugins.filter((p) => p.installed);
  const browseablePlugins = state.botPlugins.filter(
    (p) =>
      !p.installed &&
      (!pluginQuery.trim() ||
        p.name.toLowerCase().includes(pluginQuery.toLowerCase()) ||
        p.summary.toLowerCase().includes(pluginQuery.toLowerCase())),
  );

  return (
    <div className="flex flex-col gap-6">
      <M.Tabs
        label="Thermy settings"
        chosen={sectionTab}
        onChoose={(id) => setSectionTab(id as "general" | "plugins" | "memories")}
        tabs={[
          { id: "general", label: "General" },
          { id: "plugins", label: "Bot plugins", count: installedPlugins.length },
          { id: "memories", label: "Memories", count: state.memories.length },
        ]}
      />

      {savedNotice && (
        <M.Callout tone="good" className="py-2">
          <span className="text-xs font-medium text-good">{savedNotice}</span>
        </M.Callout>
      )}

      {sectionTab === "general" && (
        <div className="flex flex-col gap-7">
          <M.Group
            title="Model & instructions"
            about="Thermy runs as a full fxbot bot using providers connected in Setup › Providers."
          >
            <M.Field
              label="Provider"
              htmlFor="thermy-provider"
              help="Synced automatically from Setup › Providers. Credentials stay on the server."
            >
              <M.Select
                id="thermy-provider"
                value={state.selectedProvider || SYNCED_PROVIDERS[0].id}
                onChange={(e) => {
                  const nextPrv =
                    SYNCED_PROVIDERS.find((p) => p.id === e.target.value) ?? SYNCED_PROVIDERS[0];
                  setStore((prev) => ({
                    ...prev,
                    toggleState: prev.toggleState === "no-model" ? "active-ask" : prev.toggleState,
                    selectedProvider: nextPrv.id,
                    selectedModel: nextPrv.models[0],
                  }));
                  notifySaved(`Switched provider to ${nextPrv.name}.`);
                }}
              >
                {SYNCED_PROVIDERS.map((p) => (
                  <P.NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
            </M.Field>

            <M.Field
              label="Model"
              htmlFor="thermy-model"
              help="Default model used for Thermy chats and Inbox replies."
            >
              <M.Select
                id="thermy-model"
                value={state.selectedModel || currentProvider.models[0]}
                onChange={(e) => {
                  setStore((prev) => ({
                    ...prev,
                    toggleState: prev.toggleState === "no-model" ? "active-ask" : prev.toggleState,
                    selectedModel: e.target.value,
                  }));
                  notifySaved(`Updated model to ${e.target.value}.`);
                }}
              >
                {currentProvider.models.map((m) => (
                  <P.NativeSelectOption key={m} value={m}>
                    {m}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
            </M.Field>

            <M.Field
              label="Thinking effort"
              help="How hard Thermy thinks before answering. Higher is slower and uses more tokens."
            >
              <M.Segmented
                label="Thinking effort"
                options={[
                  { value: "default", label: "Default" },
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ]}
                chosen={state.effort}
                onChoose={(next) => {
                  setStore((prev) => ({ ...prev, effort: next }));
                  notifySaved(`Thinking effort set to ${next}.`);
                }}
              />
            </M.Field>

            <M.Field
              label="Instructions"
              htmlFor="thermy-instructions"
              help="Persistent guidance included in every Thermy chat and Inbox thread."
            >
              <M.TextArea
                id="thermy-instructions"
                rows={3}
                value={state.instructions}
                onChange={(e) =>
                  setStore((prev) => ({ ...prev, instructions: e.target.value }))
                }
              />
            </M.Field>

            <div>
              <M.TextLink
                href="#/setup/providers"
                onClick={(e) => {
                  if (navigate) {
                    e.preventDefault();
                    navigate("#/setup/providers");
                  }
                }}
                className="text-xs"
              >
                Manage providers
              </M.TextLink>
            </div>
          </M.Group>

          <M.Group
            title="Permissions"
            about="Choose what Thermy can change without asking you first."
          >
            <M.Field
              label="Mode"
              help="Read-only checks always run automatically. Mode applies to changes on runs, campaigns, and machines."
            >
              <div className="flex flex-col gap-2">
                <M.Segmented
                  label="Permission mode"
                  options={PERMISSION_MODES.map((m) => ({ value: m.value, label: m.label }))}
                  chosen={state.permissionMode}
                  onChoose={(next) => {
                    setStore((prev) => ({ ...prev, permissionMode: next }));
                    notifySaved(`Permissions set to ${next}.`);
                  }}
                />
                <p className="text-xs text-soft">{activeModeAbout}</p>
              </div>
            </M.Field>

            {state.permissionMode === "auto" && (
              <>
                <M.Field
                  label="Reviewer model"
                  htmlFor="thermy-reviewer-model"
                  help="Checks changes against your request in Auto mode and asks you when unsure."
                >
                  <M.Select
                    id="thermy-reviewer-model"
                    value={state.reviewerModel}
                    onChange={(e) => {
                      setStore((prev) => ({ ...prev, reviewerModel: e.target.value }));
                      notifySaved(`Reviewer model set to ${e.target.value}.`);
                    }}
                  >
                    <P.NativeSelectOption value="claude-haiku-4-5">
                      claude-haiku-4-5
                    </P.NativeSelectOption>
                    <P.NativeSelectOption value="gpt-5.2-mini">gpt-5.2-mini</P.NativeSelectOption>
                    <P.NativeSelectOption value="claude-sonnet-4-6">
                      claude-sonnet-4-6
                    </P.NativeSelectOption>
                  </M.Select>
                </M.Field>

                <M.Field
                  label="Reviewer effort"
                  help="Higher effort thinks longer before approving or escalating."
                >
                  <M.Segmented
                    label="Reviewer effort"
                    options={[
                      { value: "low", label: "Low" },
                      { value: "medium", label: "Medium" },
                      { value: "high", label: "High" },
                    ]}
                    chosen={state.reviewerEffort}
                    onChoose={(next) => {
                      setStore((prev) => ({ ...prev, reviewerEffort: next }));
                      notifySaved(`Reviewer effort set to ${next}.`);
                    }}
                  />
                </M.Field>
              </>
            )}

            <div className="flex max-w-[540px] flex-col gap-2">
              <span className="text-sm font-semibold text-foreground">
                Always allowed ({state.rules.length})
              </span>
              {state.rules.length === 0 ? (
                <p className="border-y py-3 text-xs text-soft">
                  No standing allow rules saved. Thermy will ask before making changes.
                </p>
              ) : (
                <M.HairlineList>
                  {state.rules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between gap-3 px-2.5 py-2 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <code className="truncate font-mono font-medium text-foreground">
                          {rule.tool}
                        </code>
                        <span className="shrink-0 text-quiet">{rule.addedLabel}</span>
                      </span>
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setStore((prev) => ({
                            ...prev,
                            rules: prev.rules.filter((r) => r.id !== rule.id),
                          }));
                          notifySaved(`Removed allow rule for ${rule.tool}.`);
                        }}
                        className="text-xs text-soft hover:text-foreground"
                      >
                        Remove
                      </P.Button>
                    </div>
                  ))}
                </M.HairlineList>
              )}
            </div>
          </M.Group>

          <M.Group title="Status" about="Bot connection and action boundaries.">
            <M.Facts
              facts={[
                {
                  label: "Runtime",
                  value: (
                    <M.Status tone={state.toggleState === "no-model" ? "needs" : "good"}>
                      {state.toggleState === "no-model" ? "Awaiting model" : "Connected · fxbot"}
                    </M.Status>
                  ),
                },
                {
                  label: "Scope",
                  value:
                    "Runs, campaigns, machines, and knowledge. Cannot read credentials or judge attempts.",
                },
                {
                  label: "Audit trail",
                  value: (
                    <M.TextLink href="#/explorer" className="text-xs">
                      Inspect Thermy actions in Explorer
                    </M.TextLink>
                  ),
                },
              ]}
            />
          </M.Group>
        </div>
      )}

      {sectionTab === "plugins" && (
        <div className="flex max-w-[680px] flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-soft">
              Install and enable full fxbot plugins, MCP servers, and skills on Thermy.
            </p>
            <M.Segmented
              label="Bot plugins view"
              small
              chosen={pluginView}
              onChoose={setPluginView}
              options={[
                { value: "installed", label: `Installed (${installedPlugins.length})` },
                { value: "browse", label: "Browse" },
              ]}
            />
          </div>

          {pluginView === "installed" ? (
            <M.HairlineList>
              {installedPlugins.map((plugin) => (
                <div
                  key={plugin.id}
                  className="flex items-center justify-between gap-4 px-3 py-3 text-sm"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[13px] font-semibold text-foreground">
                        {plugin.name}
                      </span>
                      <span className="text-xs text-quiet">{plugin.meta}</span>
                    </div>
                    <p className="text-xs text-soft">{plugin.summary}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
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
                              p.id === plugin.id ? { ...p, enabled: on } : p,
                            ),
                          }));
                          notifySaved(`${on ? "Enabled" : "Disabled"} ${plugin.name} on Thermy.`);
                        }}
                      />
                    )}
                  </div>
                </div>
              ))}
            </M.HairlineList>
          ) : (
            <div className="flex flex-col gap-5">
              <div className="relative max-w-[420px]">
                <SearchIcon
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
                  aria-hidden="true"
                />
                <M.TextInput
                  aria-label="Search fxbot plugins, MCP servers, and skills"
                  placeholder="Search fxbot registry, MCP servers, or skills.sh…"
                  value={pluginQuery}
                  onChange={(e) => setPluginQuery(e.target.value)}
                  className="h-8.5 pl-8 text-xs"
                />
              </div>

              {browseablePlugins.length === 0 ? (
                <p className="border-y py-3 text-xs text-soft">
                  All listed plugins in this filter are already installed.
                </p>
              ) : (
                <M.HairlineList>
                  {browseablePlugins.map((plugin) => (
                    <div
                      key={plugin.id}
                      className="flex items-center justify-between gap-4 px-3 py-3 text-sm"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13px] font-semibold text-foreground">
                            {plugin.name}
                          </span>
                          <span className="text-xs text-quiet">
                            {plugin.meta} · {plugin.source}
                          </span>
                        </div>
                        <p className="text-xs text-soft">{plugin.summary}</p>
                      </div>
                      <P.Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setStore((prev) => ({
                            ...prev,
                            botPlugins: prev.botPlugins.map((p) =>
                              p.id === plugin.id ? { ...p, installed: true, enabled: true } : p,
                            ),
                          }));
                          notifySaved(`Installed ${plugin.name} on Thermy.`);
                        }}
                      >
                        Install
                      </P.Button>
                    </div>
                  ))}
                </M.HairlineList>
              )}

              <M.Group
                title="Add from repository"
                about="Install any fxbot plugin package or skill directly from a GitHub repository."
              >
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const clean = repoUrl.trim();
                    if (!clean) return;
                    const slug = clean.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") || "custom-plugin";
                    setStore((prev) => ({
                      ...prev,
                      botPlugins: [
                        ...prev.botPlugins,
                        {
                          id: `fx_custom_${Date.now().toString(36)}`,
                          name: slug,
                          kind: "code",
                          summary: `Installed from ${clean}.`,
                          meta: "Code · Custom repo",
                          enabled: true,
                          installed: true,
                          source: "Listed",
                        },
                      ],
                    }));
                    setRepoUrl("");
                    setPluginView("installed");
                    notifySaved(`Installed ${slug} from repository.`);
                  }}
                >
                  <M.TextInput
                    aria-label="GitHub repository URL"
                    placeholder="owner/repo or https://github.com/owner/repo"
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    className="h-8.5 min-w-[260px] flex-1 text-xs"
                  />
                  <P.Button type="submit" size="sm" variant="outline" disabled={!repoUrl.trim()}>
                    Install
                  </P.Button>
                </form>
              </M.Group>
            </div>
          )}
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
              const text = memDraft.trim();
              if (!text) return;
              setStore((prev) => ({
                ...prev,
                memories: [
                  { id: `mem_${Date.now().toString(36)}`, text, updatedLabel: "Just now", by: "You" },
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
              className="h-8.5 min-w-[260px] flex-1 text-xs"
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
// Phase Mock Module Export
// =============================================================================

const thermyMockModule: MockupPhaseMockModule = {
  createRouteOverrides() {
    return [
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/plugins") {
          const thermyEntry = {
            name: "thermy",
            version: "1.0.0",
            description:
              "Full fxbot research assistant with chat-first Home, email-style Inbox, bot plugins/skills/memories/library, and ⌘J corner.",
            category: "extensions",
            enabled: true,
            core: true,
            defaultEnabled: true,
            bundled: true,
            provides: ["thermy.chat", "thermy.inbox", "thermy.fxbot"],
            uiSlots: ["home.main", "nav.item", "shell.corner", "setup.section"],
          };
          const filtered = ctx.state.plugins
            .filter((p) => p.name !== "thermy")
            .map(({ uiEntry: _ignored, ...rest }) => rest);
          return {
            body: {
              plugins: [thermyEntry, ...filtered],
              available: ctx.state.availablePlugins,
            },
          };
        }
        return null;
      },
      (ctx) => {
        if (
          (ctx.method === "PATCH" || ctx.method === "DELETE") &&
          ctx.pathname === "/v1/plugins/thermy"
        ) {
          return {
            status: 403,
            body: {
              error: {
                code: "FORBIDDEN",
                message: "thermy is a core plugin and cannot be disabled or uninstalled.",
              },
            },
          };
        }
        return null;
      },
    ];
  },

  installRuntime(ctx: MockupPhaseRuntimeContext) {
    const disposeInbox = registerTab({
      id: "inbox",
      label: "Inbox",
      pluginName: "thermy",
      icon: InboxIcon,
      endComponent: InboxUnreadBadge,
      navSection: "primary",
      layout: "workbench",
      showInNav: true,
      render: (tabCtx) => <ThermyInboxScreen navigate={tabCtx.navigate} />,
    });

    const disposeHome = registerSlot({
      id: "thermy-home",
      slot: "home.main",
      pluginName: "thermy",
      order: 10,
      render: (slotCtx) => <ThermyHomeSurface slotCtx={slotCtx} />,
    });

    const disposeCorner = registerSlot({
      id: "thermy-corner",
      slot: "shell.corner",
      pluginName: "thermy",
      order: 10,
      render: (slotCtx) => <ThermyCornerSurface slotCtx={slotCtx} />,
    });

    const disposeSetup = registerSlot({
      id: "thermy",
      slot: "setup.section",
      label: "Thermy",
      icon: FlameIcon,
      pluginName: "thermy",
      order: 5,
      render: (slotCtx) => <ThermySetupSection navigate={slotCtx.navigate} />,
    });

    syncStoreFromToggles(ctx.toggles, ctx.scenario);

    return () => {
      disposeInbox();
      if (disposeThermyNavTab) {
        disposeThermyNavTab();
        disposeThermyNavTab = null;
      }
      disposeHome();
      disposeCorner();
      disposeSetup();
      unregisterPlugin("thermy");
    };
  },

  resetRuntime(ctx: MockupPhaseRuntimeContext) {
    syncStoreFromToggles(ctx.toggles, ctx.scenario);
  },
};

export default thermyMockModule;
