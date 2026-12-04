import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import {
  CheckIcon,
  CopyIcon,
  FileCode2Icon,
  LoaderCircleIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import * as MP from "./ModelPicker.tsx";
import { formatUsageCompact, formatUsageTooltip, notifyRunsChanged } from "./ui.tsx";

const GUARD_OPS: readonly Api.GuardOp[] = ["<", "<=", ">", ">=", "=="];

const DEFAULT_STAGES = [
  { id: "mirroring", label: "Mirroring repo" },
  { id: "inspecting", label: "Inspecting codebase" },
  { id: "proposing", label: "Proposing config" },
  { id: "validating", label: "Validating YAML" },
] as const;

type MetricDraft = {
  key: string;
  metric: string;
  direction: Api.MetricDirection;
  unit: string;
  label: string;
};

type GuardDraft = {
  key: string;
  metric: string;
  op: Api.GuardOp;
  value: string;
  label: string;
};

type GoalDraft = {
  key: string;
  id: string;
  run: string;
  metric: string;
  op: "" | Api.GuardOp;
  value: string;
  review: boolean;
};

let bootstrapRowSeq = 0;
const nextBootstrapRowKey = (prefix: string) => `${prefix}-${++bootstrapRowSeq}`;

type ProposalEditDraft = {
  build: string;
  run: string;
  check: string;
  metric: string;
  direction: Api.MetricDirection;
  goals: GoalDraft[];
  secondaryMetrics: MetricDraft[];
  tertiaryMetrics: MetricDraft[];
  guards: GuardDraft[];
  editablePaths: string;
};

interface ToolCallRow {
  key: string;
  name: string;
  argsPreview: string;
  status: "running" | "ok" | "error";
  durationMs?: number;
  body?: string;
}

interface ParsedBootstrapStream {
  thinking: string;
  output: string;
  stage: string;
  stageMessage: string;
  seenStages: readonly string[];
  tools: readonly ToolCallRow[];
  error: string;
  ready: boolean;
}

const YAML_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const YAML_LITS = new Set(["true", "false", "null", "~"]);

function yamlScalar(value: string, inFlow = false): string {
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
    (inFlow && /[,{}[\]]/.test(value));
  return unsafeStart || unsafeBody ? JSON.stringify(value) : value;
}

function formatElapsed(startedAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function stringifyCompact(v: unknown, maxLen = 120): string {
  if (v === undefined || v === null) return "";
  const raw = typeof v === "string" ? v : JSON.stringify(v);
  if (!raw) return "";
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
}

function normalizeStageKey(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (s.includes("mirror") || s.includes("clone") || s.includes("worktree")) return "mirroring";
  if (s.includes("inspect") || s.includes("read") || s.includes("scan") || s.includes("analy"))
    return "inspecting";
  if (s.includes("propos") || s.includes("draft") || s.includes("generat")) return "proposing";
  if (s.includes("valid") || s.includes("check") || s.includes("verify")) return "validating";
  return s;
}

function reduceBootstrapStream(
  entries: readonly Api.LiveMessage[],
  initialStage?: string,
): ParsedBootstrapStream {
  let thinking = "";
  let output = "";
  let stage = initialStage ? normalizeStageKey(initialStage) : "";
  let stageMessage = initialStage ?? "";
  const seenStages: string[] = [];
  if (stage) seenStages.push(stage);
  const tools: ToolCallRow[] = [];
  const toolIndexById = new Map<string, number>();
  let error = "";
  let ready = false;

  const pushStage = (rawStage: string, msg?: string) => {
    const key = normalizeStageKey(rawStage);
    if (!key) return;
    stage = key;
    stageMessage = msg || rawStage;
    if (!seenStages.includes(key)) seenStages.push(key);
  };

  for (const m of entries) {
    const obj = m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null;
    const rawType =
      (obj && typeof obj.type === "string" && obj.type) ||
      (obj && typeof obj.kind === "string" && obj.kind) ||
      "";
    const subj = m.subject || "";

    if (rawType === "reasoning_delta" || subj.endsWith(".reasoning_delta")) {
      const chunk =
        (obj && typeof obj.delta === "string" && obj.delta) ||
        (obj && typeof obj.text === "string" && obj.text) ||
        "";
      if (chunk) thinking += chunk;
      continue;
    }

    if (rawType === "text_delta" || subj.endsWith(".text_delta")) {
      const chunk =
        (obj && typeof obj.delta === "string" && obj.delta) ||
        (obj && typeof obj.text === "string" && obj.text) ||
        "";
      if (chunk) output += chunk;
      continue;
    }

    if (rawType === "bootstrap.stage" || subj.includes("bootstrap.stage")) {
      const st =
        (obj && typeof obj.stage === "string" && obj.stage) ||
        (obj && typeof obj.label === "string" && obj.label) ||
        "";
      const msg =
        (obj && typeof obj.message === "string" && obj.message) ||
        (obj && typeof obj.detail === "string" && obj.detail) ||
        st;
      if (st) pushStage(st, msg);
      continue;
    }

    if (rawType === "tool_start") {
      const callId =
        (obj && typeof obj.callId === "string" && obj.callId) ||
        (obj && typeof obj.toolCallId === "string" && obj.toolCallId) ||
        (obj && typeof obj.id === "string" && obj.id) ||
        `tool-${tools.length + 1}`;
      const name =
        (obj && typeof obj.name === "string" && obj.name) ||
        (obj && typeof obj.tool === "string" && obj.tool) ||
        "tool";
      const argsVal = obj?.args ?? obj?.input ?? obj?.arguments;
      const argsPreview = stringifyCompact(argsVal, 100);
      const row: ToolCallRow = {
        key: `${callId}-${tools.length}`,
        name,
        argsPreview,
        status: "running",
        body:
          argsVal !== undefined
            ? `Arguments:\n${typeof argsVal === "string" ? argsVal : JSON.stringify(argsVal, null, 2)}`
            : undefined,
      };
      toolIndexById.set(callId, tools.length);
      tools.push(row);
      if (name === "propose_campaign_config") pushStage("proposing", "Proposing campaign config");
      else if (name === "list_files" || name === "read_file")
        pushStage("inspecting", "Inspecting repository");
      continue;
    }

    if (rawType === "tool_end") {
      const callId =
        (obj && typeof obj.callId === "string" && obj.callId) ||
        (obj && typeof obj.toolCallId === "string" && obj.toolCallId) ||
        (obj && typeof obj.id === "string" && obj.id) ||
        "";
      const name =
        (obj && typeof obj.name === "string" && obj.name) ||
        (obj && typeof obj.tool === "string" && obj.tool) ||
        "tool";
      const ok = obj?.ok !== false && !obj?.error;
      const durationMs =
        typeof obj?.durationMs === "number" && Number.isFinite(obj.durationMs)
          ? Math.round(obj.durationMs)
          : undefined;
      const outVal = obj?.error ?? obj?.output ?? obj?.result;
      const outText =
        outVal !== undefined
          ? typeof outVal === "string"
            ? outVal
            : JSON.stringify(outVal, null, 2)
          : "";
      const existingIdx = callId ? toolIndexById.get(callId) : undefined;
      if (existingIdx !== undefined && tools[existingIdx]) {
        const prev = tools[existingIdx];
        tools[existingIdx] = {
          ...prev,
          status: ok ? "ok" : "error",
          durationMs,
          body: [prev.body, outText ? `Result:\n${outText}` : ""].filter(Boolean).join("\n\n"),
        };
      } else {
        tools.push({
          key: `${callId || name}-${tools.length}`,
          name,
          argsPreview: "",
          status: ok ? "ok" : "error",
          durationMs,
          body: outText || undefined,
        });
      }
      continue;
    }

    if (
      rawType === "bootstrap.ready" ||
      rawType === "run.bootstrap_proposed" ||
      subj.includes("bootstrap.ready")
    ) {
      ready = true;
      pushStage("validating", "Proposal ready for review");
      continue;
    }

    if (
      rawType === "bootstrap.error" ||
      rawType === "run.bootstrap_failed" ||
      subj.includes("bootstrap.error")
    ) {
      error =
        (obj && typeof obj.error === "string" && obj.error) ||
        (obj && typeof obj.message === "string" && obj.message) ||
        "Teacher bootstrap failed.";
    }
  }

  return { thinking, output, stage, stageMessage, seenStages, tools, error, ready };
}

function proposalToDraft(
  p?: Api.BootstrapProposal,
  mode?: Api.RunDetail["mode"],
): ProposalEditDraft {
  return {
    build: p?.build ?? "",
    run: p?.run ?? "",
    check: p?.check ?? "",
    metric: p?.metric ?? (mode === "goal" ? "" : "time_ms"),
    direction: p?.direction ?? "min",
    goals: (p?.goals ?? []).map((g) => ({
      key: nextBootstrapRowKey("goal"),
      id: g.id,
      run: g.run,
      metric: g.metric ?? "",
      op: g.op ?? "",
      value: g.value !== undefined ? String(g.value) : "",
      review: Boolean(g.review),
    })),
    secondaryMetrics: (p?.secondaryMetrics ?? []).map((m) => ({
      key: nextBootstrapRowKey("sec"),
      metric: m.metric,
      direction: m.direction ?? "min",
      unit: m.unit ?? "",
      label: m.label ?? "",
    })),
    tertiaryMetrics: (p?.tertiaryMetrics ?? []).map((m) => ({
      key: nextBootstrapRowKey("ter"),
      metric: m.metric,
      direction: m.direction ?? "min",
      unit: m.unit ?? "",
      label: m.label ?? "",
    })),
    guards: (p?.guards ?? []).map((g) => ({
      key: nextBootstrapRowKey("grd"),
      metric: g.metric,
      op: g.op,
      value: String(g.value),
      label: g.label ?? "",
    })),
    editablePaths: (p?.editablePaths ?? []).join(", "),
  };
}

const MANAGED_TOP_KEYS = new Set([
  "build",
  "run",
  "check",
  "score",
  "goals",
  "secondary_metrics",
  "secondaryMetrics",
  "tertiary_metrics",
  "tertiaryMetrics",
  "guards",
  "editable_paths",
]);

function applyProposalEditsToYaml(
  baseYaml: string,
  edits: ProposalEditDraft,
  mode: Api.RunDetail["mode"],
): string {
  const kept: string[] = [];
  let liveLine = "";
  let skippingBlock = false;

  for (const rawLine of baseYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;
    if (skippingBlock) {
      if (!trimmed || indent > 0) continue;
      skippingBlock = false;
    }
    if (indent === 0 && trimmed && !trimmed.startsWith("#")) {
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        const key = trimmed.slice(0, colon).trim();
        if (MANAGED_TOP_KEYS.has(key)) {
          skippingBlock = true;
          continue;
        }
        if (key === "live") {
          liveLine = rawLine;
          continue;
        }
      }
    }
    kept.push(rawLine);
  }

  while (kept.length > 0 && !kept[kept.length - 1]?.trim()) kept.pop();

  const out = [...kept];
  if (edits.build.trim()) out.push(`build: ${yamlScalar(edits.build.trim())}`);
  if (edits.run.trim()) out.push(`run: ${yamlScalar(edits.run.trim())}`);
  if (edits.check.trim()) out.push(`check: ${yamlScalar(edits.check.trim())}`);

  if (mode !== "goal" || edits.metric.trim()) {
    const metric = edits.metric.trim() || "time_ms";
    out.push(`score: { metric: ${yamlScalar(metric, true)}, direction: ${edits.direction} }`);
  }

  const validGoals = edits.goals.filter((g) => g.id.trim() && g.run.trim());
  if (validGoals.length > 0) {
    out.push("goals:");
    for (const g of validGoals) {
      const parts = [
        `id: ${yamlScalar(g.id.trim(), true)}`,
        `run: ${yamlScalar(g.run.trim(), true)}`,
      ];
      if (g.metric.trim()) parts.push(`metric: ${yamlScalar(g.metric.trim(), true)}`);
      if (g.op) parts.push(`op: ${JSON.stringify(g.op)}`);
      const num = g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN;
      if (Number.isFinite(num)) parts.push(`value: ${num}`);
      if (g.review) parts.push("review: true");
      out.push(`  - { ${parts.join(", ")} }`);
    }
  }

  const emitMetricList = (key: string, items: readonly MetricDraft[]) => {
    const valid = items.filter((m) => m.metric.trim());
    if (!valid.length) return;
    out.push(`${key}:`);
    for (const m of valid) {
      const parts = [`metric: ${yamlScalar(m.metric.trim(), true)}`, `direction: ${m.direction}`];
      if (m.unit.trim()) parts.push(`unit: ${yamlScalar(m.unit.trim(), true)}`);
      if (m.label.trim()) parts.push(`label: ${yamlScalar(m.label.trim(), true)}`);
      out.push(`  - { ${parts.join(", ")} }`);
    }
  };
  emitMetricList("secondary_metrics", edits.secondaryMetrics);
  emitMetricList("tertiary_metrics", edits.tertiaryMetrics);

  const validGuards = edits.guards
    .map((g) => ({ ...g, num: g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN }))
    .filter((g) => g.metric.trim() && Number.isFinite(g.num));
  if (validGuards.length > 0) {
    out.push("guards:");
    for (const g of validGuards) {
      const parts = [
        `metric: ${yamlScalar(g.metric.trim(), true)}`,
        `op: ${JSON.stringify(g.op)}`,
        `value: ${g.num}`,
      ];
      if (g.label.trim()) parts.push(`label: ${yamlScalar(g.label.trim(), true)}`);
      out.push(`  - { ${parts.join(", ")} }`);
    }
  }

  const paths = edits.editablePaths
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (paths.length > 0) {
    out.push(`editable_paths: [${paths.map((p) => yamlScalar(p, true)).join(", ")}]`);
  }

  if (liveLine) out.push(liveLine);
  return out.join("\n");
}

function BootstrapThinkingLog({
  stream,
  streaming,
}: {
  stream: ParsedBootstrapStream;
  streaming: boolean;
}) {
  const thinkRef = useRef<HTMLPreElement>(null);

  const thinkLen = stream.thinking.length;
  useEffect(() => {
    if (streaming && thinkLen > 0 && thinkRef.current) {
      thinkRef.current.scrollTop = thinkRef.current.scrollHeight;
    }
  }, [streaming, thinkLen]);

  return (
    <div className="flex flex-col gap-4">
      <section className="overflow-hidden rounded-md border bg-card">
        <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
          <span className="inline-flex items-center gap-2 text-xs font-semibold text-foreground">
            {streaming ? (
              <LoaderCircleIcon className="size-3.5 animate-spin text-brand-accent" />
            ) : (
              <SparklesIcon className="size-3.5 text-brand-accent" />
            )}
            Teacher thinking
          </span>
          <span className="font-mono text-[11px] text-quiet">
            {stream.thinking
              ? `${stream.thinking.length.toLocaleString()} chars`
              : streaming
                ? "Waiting for stream…"
                : "No reasoning tokens"}
          </span>
        </div>
        <pre
          ref={thinkRef}
          className="m-0 max-h-[280px] overflow-auto bg-background px-3.5 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-soft"
        >
          {stream.thinking ||
            (streaming
              ? "Teacher is inspecting the repository and preparing its reasoning…"
              : "No reasoning trace recorded for this bootstrap attempt.")}
        </pre>
      </section>

      {stream.output && (
        <section className="overflow-hidden rounded-md border bg-card">
          <div className="border-b bg-surface-header px-3.5 py-2 text-xs font-semibold text-foreground">
            Teacher output
          </div>
          <pre className="m-0 max-h-[220px] overflow-auto bg-background px-3.5 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
            {stream.output}
          </pre>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">
            Repository inspection &amp; tool calls ({stream.tools.length})
          </span>
        </div>
        <M.TraceList
          emptyText={streaming ? "Waiting for Teacher tool calls…" : "No tool calls recorded."}
        >
          {stream.tools.map((t) => (
            <M.TraceItem
              key={t.key}
              who={t.name}
              title={t.argsPreview || t.name}
              tone={t.status === "running" ? "working" : t.status === "ok" ? "good" : "wrong"}
              badge={t.status === "running" ? "running" : t.status === "ok" ? "ok" : "error"}
              meta={t.durationMs !== undefined ? `${t.durationMs}ms` : undefined}
              body={t.body}
            />
          ))}
        </M.TraceList>
      </section>
    </div>
  );
}

export function BootstrapView({
  run,
  providers,
  catalog,
  onRefresh,
  onOpenModelPicker,
  onCancelRun,
  busyAction,
}: {
  run: Api.RunDetail;
  providers: readonly Api.ProviderRecord[];
  catalog?: readonly Api.ProviderCatalogItem[];
  onRefresh: () => void;
  onOpenModelPicker: () => void;
  onCancelRun: () => void;
  busyAction?: string;
}) {
  const id = useId();
  const isBootstrapping = run.status === "bootstrapping";
  const bootstrap = run.bootstrap;
  const proposal = bootstrap?.proposal;
  const isGoalMode = run.mode === "goal" || Boolean(proposal?.goals?.length);

  const [entries, setEntries] = useState<Api.LiveMessage[]>([]);
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("connecting");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [edits, setEdits] = useState<ProposalEditDraft>(() => proposalToDraft(proposal, run.mode));
  const [rawYamlMode, setRawYamlMode] = useState(false);
  const [rawYaml, setRawYaml] = useState(proposal?.yaml ?? "");
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [showRevise, setShowRevise] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState<"" | "confirm" | "retry">("");
  const [err, setErr] = useState("");
  const copyTimer = useRef<number | null>(null);
  const refreshedOnReadyRef = useRef(false);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // Reset editable draft when a new proposal arrives (e.g. after retry)
  useEffect(() => {
    setEdits(proposalToDraft(proposal, run.mode));
    setRawYaml(proposal?.yaml ?? "");
    setRawYamlMode(false);
  }, [proposal, run.mode]);

  // Hydrate persisted/buffered bootstrap log + subscribe to live SSE while bootstrapping
  useEffect(() => {
    let active = true;
    refreshedOnReadyRef.current = false;
    setEntries([]);

    void Api.getBootstrapLog(run.runId)
      .then((res) => {
        if (!active) return;
        setEntries((prev) => {
          const seen = new Set(res.entries.map((e) => e.id));
          const tail = prev.filter((e) => !seen.has(e.id));
          return [...res.entries, ...tail];
        });
      })
      .catch(() => undefined);

    if (!isBootstrapping)
      return () => {
        active = false;
      };

    const unsub = Api.subscribeRunLive(
      run.runId,
      (m) => {
        if (!active) return;
        setEntries((prev) => [...prev, m]);
        const obj =
          m.data && typeof m.data === "object" ? (m.data as Record<string, unknown>) : null;
        const t = (obj && typeof obj.type === "string" ? obj.type : "") || "";
        if (
          t === "bootstrap.ready" ||
          t === "run.bootstrap_proposed" ||
          t === "bootstrap.error" ||
          t === "run.bootstrap_failed" ||
          m.subject.includes("bootstrap.ready") ||
          m.subject.includes("bootstrap.error")
        ) {
          if (!refreshedOnReadyRef.current) {
            refreshedOnReadyRef.current = true;
            onRefresh();
          }
        }
      },
      setLiveStatus,
    );

    // Fallback poll so UI never stalls if SSE drops during transition
    const poll = window.setInterval(() => {
      onRefresh();
    }, 5000);

    return () => {
      active = false;
      unsub();
      window.clearInterval(poll);
    };
  }, [run.runId, isBootstrapping, onRefresh]);

  // Live elapsed timer on Screen 2
  useEffect(() => {
    if (!isBootstrapping) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isBootstrapping]);

  const stream = useMemo(
    () => reduceBootstrapStream(entries, bootstrap?.stage),
    [entries, bootstrap?.stage],
  );

  // Resolve Teacher 1 model badge info
  const teacherModelInfo = useMemo(() => {
    const provs = providers.filter((p) => p.enabled);
    const bm = bootstrap?.model;
    if (bm?.modelId) {
      const pv =
        provs.find((p) => p.id === bm.providerId) ?? provs.find((p) => p.kind === bm.providerKind);
      return {
        modelId: bm.modelId,
        effort: bm.effort,
        provider: pv,
        providerName: bm.providerName ?? pv?.name,
      };
    }
    const spec = run.models
      ? Api.resolveTeacherModelSpecs({
          mode: run.mode,
          live: run.live,
          gitPolicy: { onChampion: "none" },
          models: run.models,
        })[0]
      : undefined;
    const pv =
      provs.find((p) => p.id === spec?.providerId) ??
      provs.find((p) => p.kind === spec?.providerKind) ??
      MP.defaultProviderFor(provs);
    const modelId = spec?.modelId || run.activeModel?.modelId || MP.defaultModelFor(pv, catalog);
    return { modelId, effort: spec?.effort, provider: pv, providerName: pv?.name };
  }, [bootstrap?.model, providers, catalog, run.models, run.mode, run.live, run.activeModel]);

  const generatedYaml = useMemo(
    () => (proposal?.yaml ? applyProposalEditsToYaml(proposal.yaml, edits, run.mode) : ""),
    [proposal?.yaml, edits, run.mode],
  );
  const activeYaml = rawYamlMode ? rawYaml : generatedYaml;

  const onCopyYaml = () => {
    void M.copyText(activeYaml).then((ok) => {
      if (!ok) return;
      setCopiedYaml(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedYaml(false), 2000);
    });
  };

  const handleConfirm = () => {
    setSubmitting("confirm");
    setErr("");
    void Api.confirmBootstrap(run.runId, { ...(activeYaml.trim() ? { yaml: activeYaml } : {}) })
      .then(
        () => {
          notifyRunsChanged();
          onRefresh();
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setSubmitting(""));
  };

  const handleRetry = () => {
    setSubmitting("retry");
    setErr("");
    const fb = feedback.trim();
    void Api.retryBootstrap(run.runId, { ...(fb ? { feedback: fb } : {}) })
      .then(
        () => {
          setShowRevise(false);
          setFeedback("");
          notifyRunsChanged();
          onRefresh();
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setSubmitting(""));
  };

  const startedAtMs = bootstrap?.startedAt ?? (Date.parse(run.createdAt) || nowMs);
  const teacherError = bootstrap?.error || stream.error;
  const usageCompact = formatUsageCompact(run.usage);

  // Screen 2: Live Teacher bootstrap ("Building setup")
  if (isBootstrapping) {
    const activeStage = stream.stage || "mirroring";
    const stageOrder = DEFAULT_STAGES.map((s) => s.id);
    const activeIdx = stageOrder.indexOf(activeStage as (typeof stageOrder)[number]);

    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[960px] flex-col gap-5 px-5 py-6">
          <section className="flex flex-col gap-4 rounded-md border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <LoaderCircleIcon className="size-4 animate-spin text-brand-accent" />
                  <h2 className="text-base font-semibold text-foreground">
                    Teacher is building your campaign setup
                  </h2>
                  <P.Badge variant="outline" className="font-mono text-xs tabular-nums">
                    {formatElapsed(startedAtMs, nowMs)}
                  </P.Badge>
                </div>
                <p className="text-xs text-quiet">
                  {isGoalMode
                    ? "Inspecting the repository in a read-only workspace to propose concrete verifiable goals, build, check, and guard settings for your confirmation."
                    : "Inspecting the repository in a read-only workspace to propose build, benchmark, check, and metric settings for your confirmation."}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {teacherModelInfo.modelId && (
                  <span className="inline-flex items-center gap-1.5 rounded-md border bg-sidebar px-2.5 py-1 font-mono text-xs text-foreground">
                    {teacherModelInfo.provider && (
                      <ProviderMark
                        entry={MP.providerMarkEntry(teacherModelInfo.provider, catalog)}
                        size={14}
                      />
                    )}
                    <span>
                      {MP.formatModelShort(teacherModelInfo.modelId, teacherModelInfo.effort)}
                    </span>
                  </span>
                )}
                <M.Act
                  type="button"
                  disabled={Boolean(busyAction || submitting)}
                  onClick={onOpenModelPicker}
                  className="h-7.5 px-2.5 text-xs"
                >
                  Switch model
                </M.Act>
                <M.Act
                  type="button"
                  look="red"
                  disabled={Boolean(busyAction || submitting)}
                  onClick={onCancelRun}
                  className="h-7.5 px-2.5 text-xs"
                >
                  Cancel
                </M.Act>
              </div>
            </div>

            {/* Stage progress pills */}
            <div className="flex flex-wrap items-center gap-2 border-t pt-3">
              {DEFAULT_STAGES.map((st, idx) => {
                const isCurrent = st.id === activeStage;
                const isDone =
                  stream.seenStages.includes(st.id) &&
                  !isCurrent &&
                  (activeIdx === -1 || idx < activeIdx);
                const tone: M.Tone = isCurrent ? "working" : isDone ? "good" : "none";
                return (
                  <span
                    key={st.id}
                    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                      isCurrent
                        ? "border-brand-accent bg-brand-accent-tint font-semibold text-foreground"
                        : isDone
                          ? "border-border bg-sidebar text-foreground"
                          : "border-border bg-background text-quiet"
                    }`}
                  >
                    <M.Dot tone={tone} className="size-1.5" />
                    {st.label}
                  </span>
                );
              })}
              <span className="ml-auto inline-flex items-center gap-1.5 font-mono text-[11px] text-quiet">
                <M.Dot
                  tone={liveStatus === "open" ? "good" : liveStatus === "error" ? "wrong" : "needs"}
                  className="size-1.5"
                />
                {liveStatus === "open"
                  ? "LIVE"
                  : liveStatus === "error"
                    ? "RECONNECTING"
                    : "CONNECTING"}
              </span>
            </div>

            {(bootstrap?.objective || bootstrap?.repoUrl) && (
              <div className="flex flex-col gap-1 rounded-md border bg-sidebar px-3 py-2.5 text-xs">
                {bootstrap.repoUrl && (
                  <div className="font-mono text-[11.5px] text-quiet">{bootstrap.repoUrl}</div>
                )}
                {bootstrap.objective && (
                  <div className="text-foreground">
                    <strong className="font-semibold">Objective:</strong> {bootstrap.objective}
                  </div>
                )}
              </div>
            )}

            {teacherError && (
              <M.Wrong said={teacherError}>
                <M.Act
                  type="button"
                  look="main"
                  icon={RefreshCwIcon}
                  disabled={submitting === "retry"}
                  onClick={handleRetry}
                  className="h-7.5 px-3 text-xs"
                >
                  {submitting === "retry" ? "Retrying…" : "Retry bootstrap"}
                </M.Act>
              </M.Wrong>
            )}
            {err && <M.Wrong said={err} />}
          </section>

          <BootstrapThinkingLog stream={stream} streaming={!teacherError} />
        </div>
      </div>
    );
  }

  // Screen 3: Confirmation screen (run.status === "awaiting_confirmation")
  const updateMetricList = (
    key: "secondaryMetrics" | "tertiaryMetrics",
    idx: number,
    patch: Partial<MetricDraft>,
  ) =>
    setEdits((prev) => ({
      ...prev,
      [key]: prev[key].map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    }));

  const removeMetricRow = (key: "secondaryMetrics" | "tertiaryMetrics", idx: number) =>
    setEdits((prev) => ({ ...prev, [key]: prev[key].filter((_, i) => i !== idx) }));

  const addMetricRow = (key: "secondaryMetrics" | "tertiaryMetrics") =>
    setEdits((prev) => ({
      ...prev,
      [key]: [
        ...prev[key],
        { key: nextBootstrapRowKey(key), metric: "", direction: "min", unit: "", label: "" },
      ],
    }));

  const updateGoalRow = (idx: number, patch: Partial<GoalDraft>) =>
    setEdits((prev) => ({
      ...prev,
      goals: prev.goals.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    }));

  const removeGoalRow = (idx: number) =>
    setEdits((prev) => ({ ...prev, goals: prev.goals.filter((_, i) => i !== idx) }));

  const addGoalRow = () =>
    setEdits((prev) => ({
      ...prev,
      goals: [
        ...prev.goals,
        {
          key: nextBootstrapRowKey("goal"),
          id: `goal-${prev.goals.length + 1}`,
          run: "",
          metric: "",
          op: "",
          value: "",
          review: false,
        },
      ],
    }));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1160px] flex-col gap-5 px-5 py-6">
        {/* Proposal summary & rationale banner */}
        <section className="flex flex-col gap-3 rounded-md border border-l-2 border-l-brand-accent bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <SparklesIcon className="size-4 text-brand-accent" />
                <h2 className="text-base font-semibold text-foreground">
                  Review Teacher&apos;s proposed setup
                </h2>
                <M.Status tone="needs">Awaiting confirmation</M.Status>
              </div>
              {proposal?.summary && (
                <p className="text-sm font-medium text-foreground">{proposal.summary}</p>
              )}
              {proposal?.rationale && (
                <p className="text-xs leading-relaxed text-soft">{proposal.rationale}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-quiet">
              {teacherModelInfo.modelId && (
                <span className="inline-flex items-center gap-1.5 rounded-md border bg-sidebar px-2 py-1 text-foreground">
                  {teacherModelInfo.provider && (
                    <ProviderMark
                      entry={MP.providerMarkEntry(teacherModelInfo.provider, catalog)}
                      size={13}
                    />
                  )}
                  <span>
                    {MP.formatModelShort(teacherModelInfo.modelId, teacherModelInfo.effort)}
                  </span>
                </span>
              )}
              {usageCompact && run.usage && (
                <span
                  className="rounded-md border bg-sidebar px-2 py-1 tabular-nums"
                  title={formatUsageTooltip(run.usage)}
                >
                  {usageCompact}
                </span>
              )}
            </div>
          </div>

          {proposal?.inspectedFiles && proposal.inspectedFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-quiet">
                <FileCode2Icon className="size-3.5" aria-hidden="true" />
                Inspected files:
              </span>
              {proposal.inspectedFiles.map((file) => (
                <P.Badge key={file} variant="outline" className="bg-sidebar font-mono text-[11px]">
                  {file}
                </P.Badge>
              ))}
            </div>
          )}
        </section>

        {err && <M.Wrong said={err} />}

        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* Left editable configuration form */}
          <div className="flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm font-semibold text-foreground">
                {isGoalMode
                  ? "Proposed goals & verifier configuration"
                  : "Proposed benchmark & verifier configuration"}
              </strong>
              <M.Act
                type="button"
                look="plain"
                onClick={() => {
                  if (!rawYamlMode) setRawYaml(generatedYaml);
                  setRawYamlMode((v) => !v);
                }}
                className="h-7 px-2 text-xs"
              >
                {rawYamlMode ? "Structured fields" : "Edit raw YAML"}
              </M.Act>
            </div>

            {rawYamlMode ? (
              <M.TextArea
                aria-label="Raw proposed campaign YAML"
                rows={16}
                value={rawYaml}
                disabled={Boolean(submitting)}
                onChange={(e) => setRawYaml(e.target.value)}
                className="max-w-none font-mono text-xs leading-relaxed"
              />
            ) : (
              <>
                {isGoalMode && (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="text-xs font-semibold text-foreground">Goals</span>
                        <span className="ml-2 text-[11px] text-quiet">
                          Verifiable target criteria checked on each attempt
                        </span>
                      </div>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(submitting)}
                        onClick={addGoalRow}
                        className="h-6 gap-1 px-2 text-xs text-brand-accent"
                      >
                        <PlusIcon className="size-3" aria-hidden="true" />
                        Add goal
                      </P.Button>
                    </div>
                    {edits.goals.length === 0 ? (
                      <p className="rounded-md border border-dashed bg-background px-3 py-2 text-xs text-quiet">
                        No goals defined — add at least one goal with an ID and run command.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {edits.goals.map((g, idx) => (
                          <div
                            key={g.key}
                            className="flex flex-col gap-2 rounded-md border bg-background p-2.5"
                          >
                            <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[140px_minmax(0,1fr)_28px]">
                              <M.TextInput
                                aria-label={`Goal id ${idx + 1}`}
                                placeholder="goal-id"
                                value={g.id}
                                disabled={Boolean(submitting)}
                                onChange={(e) => updateGoalRow(idx, { id: e.target.value })}
                                className="h-7.5 max-w-none font-mono text-xs"
                              />
                              <M.TextInput
                                aria-label={`Goal run command ${idx + 1}`}
                                placeholder="npm test"
                                value={g.run}
                                disabled={Boolean(submitting)}
                                onChange={(e) => updateGoalRow(idx, { run: e.target.value })}
                                className="h-7.5 max-w-none font-mono text-xs"
                              />
                              <button
                                type="button"
                                disabled={Boolean(submitting)}
                                onClick={() => removeGoalRow(idx)}
                                aria-label={`Remove goal ${idx + 1}`}
                                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong"
                              >
                                <XIcon className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                            <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_96px_100px_auto]">
                              <M.TextInput
                                aria-label={`Goal metric ${idx + 1}`}
                                placeholder="metric (optional)"
                                value={g.metric}
                                disabled={Boolean(submitting)}
                                onChange={(e) => updateGoalRow(idx, { metric: e.target.value })}
                                className="h-7.5 max-w-none font-mono text-xs"
                              />
                              <M.Select
                                aria-label={`Goal op ${idx + 1}`}
                                value={g.op}
                                disabled={Boolean(submitting)}
                                onChange={(e) =>
                                  updateGoalRow(idx, { op: e.target.value as "" | Api.GuardOp })
                                }
                                className="max-w-none [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-xs"
                              >
                                <P.NativeSelectOption value="">exit 0</P.NativeSelectOption>
                                {GUARD_OPS.map((op) => (
                                  <P.NativeSelectOption key={op} value={op}>
                                    {op}
                                  </P.NativeSelectOption>
                                ))}
                              </M.Select>
                              <M.TextInput
                                aria-label={`Goal value ${idx + 1}`}
                                inputMode="decimal"
                                placeholder="target"
                                value={g.value}
                                disabled={Boolean(submitting)}
                                onChange={(e) => updateGoalRow(idx, { value: e.target.value })}
                                className="h-7.5 max-w-none font-mono text-xs"
                              />
                              <label className="inline-flex cursor-pointer items-center gap-1.5 px-1 text-xs text-soft">
                                <input
                                  type="checkbox"
                                  checked={g.review}
                                  disabled={Boolean(submitting)}
                                  onChange={(e) => updateGoalRow(idx, { review: e.target.checked })}
                                  className="size-3.5 accent-brand-accent"
                                />
                                <span>Review</span>
                              </label>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={`${id}-b-build`}
                    className="text-xs font-semibold text-foreground"
                  >
                    Build command (optional)
                  </label>
                  <M.TextInput
                    id={`${id}-b-build`}
                    value={edits.build}
                    disabled={Boolean(submitting)}
                    placeholder="npm run build"
                    onChange={(e) => setEdits((p) => ({ ...p, build: e.target.value }))}
                    className="max-w-none font-mono text-xs"
                  />
                </div>

                {(!isGoalMode || edits.run.trim().length > 0) && (
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={`${id}-b-run`}
                      className="text-xs font-semibold text-foreground"
                    >
                      Measure / run command
                    </label>
                    <M.TextInput
                      id={`${id}-b-run`}
                      value={edits.run}
                      disabled={Boolean(submitting)}
                      placeholder="node bench.mjs"
                      onChange={(e) => setEdits((p) => ({ ...p, run: e.target.value }))}
                      className="max-w-none font-mono text-xs"
                    />
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={`${id}-b-check`}
                    className="text-xs font-semibold text-foreground"
                  >
                    Check / verifier script
                  </label>
                  <M.TextInput
                    id={`${id}-b-check`}
                    value={edits.check}
                    disabled={Boolean(submitting)}
                    placeholder="npm test"
                    onChange={(e) => setEdits((p) => ({ ...p, check: e.target.value }))}
                    className="max-w-none font-mono text-xs"
                  />
                </div>

                {(!isGoalMode || edits.metric.trim().length > 0) && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-b-metric`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Primary metric
                      </label>
                      <M.TextInput
                        id={`${id}-b-metric`}
                        value={edits.metric}
                        disabled={Boolean(submitting)}
                        onChange={(e) => setEdits((p) => ({ ...p, metric: e.target.value }))}
                        className="max-w-none font-mono text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-b-dir`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Direction
                      </label>
                      <M.Select
                        id={`${id}-b-dir`}
                        value={edits.direction}
                        disabled={Boolean(submitting)}
                        onChange={(e) =>
                          setEdits((p) => ({
                            ...p,
                            direction: e.target.value as Api.MetricDirection,
                          }))
                        }
                        className="max-w-none"
                      >
                        <P.NativeSelectOption value="min">
                          Minimize (lower is better)
                        </P.NativeSelectOption>
                        <P.NativeSelectOption value="max">
                          Maximize (higher is better)
                        </P.NativeSelectOption>
                      </M.Select>
                    </div>
                  </div>
                )}

                {(
                  [
                    ["secondaryMetrics", "Secondary metrics", "Add secondary"],
                    ["tertiaryMetrics", "Tertiary metrics", "Add tertiary"],
                  ] as const
                ).map(([listKey, title, addLabel]) => (
                  <div key={listKey} className="flex flex-col gap-2 border-t pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">{title}</span>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(submitting)}
                        onClick={() => addMetricRow(listKey)}
                        className="h-6 gap-1 px-2 text-xs text-brand-accent"
                      >
                        <PlusIcon className="size-3" aria-hidden="true" />
                        {addLabel}
                      </P.Button>
                    </div>
                    {edits[listKey].map((item, idx) => (
                      <div
                        key={item.key}
                        className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_110px_80px_minmax(0,1fr)_28px]"
                      >
                        <M.TextInput
                          aria-label={`${title} key ${idx + 1}`}
                          placeholder="metric_key"
                          value={item.metric}
                          disabled={Boolean(submitting)}
                          onChange={(e) =>
                            updateMetricList(listKey, idx, { metric: e.target.value })
                          }
                          className="h-7.5 max-w-none font-mono text-xs"
                        />
                        <M.Select
                          aria-label={`${title} direction ${idx + 1}`}
                          value={item.direction}
                          disabled={Boolean(submitting)}
                          onChange={(e) =>
                            updateMetricList(listKey, idx, {
                              direction: e.target.value as Api.MetricDirection,
                            })
                          }
                          className="max-w-none [&_select]:h-7.5 [&_select]:text-xs"
                        >
                          <P.NativeSelectOption value="min">Minimize</P.NativeSelectOption>
                          <P.NativeSelectOption value="max">Maximize</P.NativeSelectOption>
                        </M.Select>
                        <M.TextInput
                          aria-label={`${title} unit ${idx + 1}`}
                          placeholder="unit"
                          value={item.unit}
                          disabled={Boolean(submitting)}
                          onChange={(e) => updateMetricList(listKey, idx, { unit: e.target.value })}
                          className="h-7.5 max-w-none font-mono text-xs"
                        />
                        <M.TextInput
                          aria-label={`${title} label ${idx + 1}`}
                          placeholder="Label"
                          value={item.label}
                          disabled={Boolean(submitting)}
                          onChange={(e) =>
                            updateMetricList(listKey, idx, { label: e.target.value })
                          }
                          className="h-7.5 max-w-none text-xs"
                        />
                        <button
                          type="button"
                          disabled={Boolean(submitting)}
                          onClick={() => removeMetricRow(listKey, idx)}
                          aria-label={`Remove ${title} ${idx + 1}`}
                          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong"
                        >
                          <XIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                ))}

                <div className="flex flex-col gap-2 border-t pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">Guard metrics</span>
                    <P.Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={Boolean(submitting)}
                      onClick={() =>
                        setEdits((p) => ({
                          ...p,
                          guards: [
                            ...p.guards,
                            {
                              key: nextBootstrapRowKey("grd"),
                              metric: "",
                              op: "<=",
                              value: "",
                              label: "",
                            },
                          ],
                        }))
                      }
                      className="h-6 gap-1 px-2 text-xs text-brand-accent"
                    >
                      <PlusIcon className="size-3" aria-hidden="true" />
                      Add guard
                    </P.Button>
                  </div>
                  {edits.guards.map((g, idx) => (
                    <div
                      key={g.key}
                      className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_72px_96px_minmax(0,1fr)_28px]"
                    >
                      <M.TextInput
                        aria-label={`Guard metric ${idx + 1}`}
                        placeholder="metric"
                        value={g.metric}
                        disabled={Boolean(submitting)}
                        onChange={(e) =>
                          setEdits((p) => ({
                            ...p,
                            guards: p.guards.map((item, i) =>
                              i === idx ? { ...item, metric: e.target.value } : item,
                            ),
                          }))
                        }
                        className="h-7.5 max-w-none font-mono text-xs"
                      />
                      <M.Select
                        aria-label={`Guard op ${idx + 1}`}
                        value={g.op}
                        disabled={Boolean(submitting)}
                        onChange={(e) =>
                          setEdits((p) => ({
                            ...p,
                            guards: p.guards.map((item, i) =>
                              i === idx ? { ...item, op: e.target.value as Api.GuardOp } : item,
                            ),
                          }))
                        }
                        className="max-w-none [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-xs"
                      >
                        {GUARD_OPS.map((op) => (
                          <P.NativeSelectOption key={op} value={op}>
                            {op}
                          </P.NativeSelectOption>
                        ))}
                      </M.Select>
                      <M.TextInput
                        aria-label={`Guard value ${idx + 1}`}
                        inputMode="decimal"
                        placeholder="0"
                        value={g.value}
                        disabled={Boolean(submitting)}
                        onChange={(e) =>
                          setEdits((p) => ({
                            ...p,
                            guards: p.guards.map((item, i) =>
                              i === idx ? { ...item, value: e.target.value } : item,
                            ),
                          }))
                        }
                        className="h-7.5 max-w-none font-mono text-xs"
                      />
                      <M.TextInput
                        aria-label={`Guard label ${idx + 1}`}
                        placeholder="Label"
                        value={g.label}
                        disabled={Boolean(submitting)}
                        onChange={(e) =>
                          setEdits((p) => ({
                            ...p,
                            guards: p.guards.map((item, i) =>
                              i === idx ? { ...item, label: e.target.value } : item,
                            ),
                          }))
                        }
                        className="h-7.5 max-w-none text-xs"
                      />
                      <button
                        type="button"
                        disabled={Boolean(submitting)}
                        onClick={() =>
                          setEdits((p) => ({
                            ...p,
                            guards: p.guards.filter((_, i) => i !== idx),
                          }))
                        }
                        aria-label={`Remove guard ${idx + 1}`}
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong"
                      >
                        <XIcon className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>

                <div className="flex flex-col gap-1.5 border-t pt-3">
                  <label
                    htmlFor={`${id}-b-paths`}
                    className="text-xs font-semibold text-foreground"
                  >
                    Editable paths (comma-separated)
                  </label>
                  <M.TextInput
                    id={`${id}-b-paths`}
                    value={edits.editablePaths}
                    disabled={Boolean(submitting)}
                    placeholder="src/**, include/**"
                    onChange={(e) => setEdits((p) => ({ ...p, editablePaths: e.target.value }))}
                    className="max-w-none font-mono text-xs"
                  />
                </div>
              </>
            )}

            <M.Fold title="Teacher thinking log">
              <BootstrapThinkingLog stream={stream} streaming={false} />
            </M.Fold>
          </div>

          {/* Right sticky live thermite.yaml preview & confirmation actions */}
          <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-4">
            <div className="overflow-hidden rounded-md border bg-card">
              <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2.5">
                <strong className="font-mono text-xs font-semibold text-foreground">
                  thermite.yaml
                </strong>
                <P.Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={onCopyYaml}
                  className="h-6 gap-1.5 px-2 text-xs"
                >
                  {copiedYaml ? (
                    <>
                      <CheckIcon className="size-3 text-good" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <CopyIcon className="size-3" aria-hidden="true" />
                      Copy
                    </>
                  )}
                </P.Button>
              </div>
              <pre className="m-0 max-h-[360px] overflow-auto bg-sidebar/40 px-3.5 py-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {activeYaml}
              </pre>
            </div>

            <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
              <M.Act
                type="button"
                look="main"
                icon={PlayIcon}
                disabled={Boolean(submitting || busyAction) || !activeYaml.trim()}
                onClick={handleConfirm}
                className="w-full justify-center"
              >
                {submitting === "confirm" ? "Starting run…" : "Approve & Start Run"}
              </M.Act>

              {!showRevise ? (
                <div className="flex flex-wrap gap-2">
                  <M.Act
                    type="button"
                    icon={RefreshCwIcon}
                    disabled={Boolean(submitting || busyAction)}
                    onClick={() => setShowRevise(true)}
                    className="flex-1 justify-center"
                  >
                    Ask Teacher to revise
                  </M.Act>
                  <M.Act
                    type="button"
                    look="red"
                    disabled={Boolean(submitting || busyAction)}
                    onClick={onCancelRun}
                  >
                    Cancel
                  </M.Act>
                </div>
              ) : (
                <div className="flex flex-col gap-2 border-t pt-3">
                  <label
                    htmlFor={`${id}-feedback`}
                    className="text-xs font-semibold text-foreground"
                  >
                    Revision instructions for Teacher
                  </label>
                  <M.TextArea
                    id={`${id}-feedback`}
                    rows={3}
                    placeholder={
                      isGoalMode
                        ? "Tell Teacher what to change (e.g. add an integration test goal, require throughput >= 150 tok/s)…"
                        : "Tell Teacher what to change (e.g. use cargo bench --release instead, add memory guard <= 2048 MB)…"
                    }
                    value={feedback}
                    disabled={Boolean(submitting)}
                    onChange={(e) => setFeedback(e.target.value)}
                    className="max-w-none text-xs"
                  />
                  <div className="flex flex-wrap gap-2">
                    <M.Act
                      type="button"
                      look="main"
                      icon={RefreshCwIcon}
                      disabled={Boolean(submitting) || !feedback.trim()}
                      onClick={handleRetry}
                      className="flex-1 justify-center"
                    >
                      {submitting === "retry" ? "Sending…" : "Send revision"}
                    </M.Act>
                    <M.Act
                      type="button"
                      disabled={Boolean(submitting)}
                      onClick={() => {
                        setShowRevise(false);
                        setFeedback("");
                      }}
                    >
                      Back
                    </M.Act>
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
