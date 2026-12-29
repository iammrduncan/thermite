import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { ProviderMark } from "@iammrduncan/magnesium/providers";
import type { ThermiteClient } from "@thermite/core/client";
import {
  CheckIcon,
  CompassIcon,
  CopyIcon,
  FileCode2Icon,
  LoaderCircleIcon,
  PencilIcon,
  PlayIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  applyProposalEditsToYaml,
  buildConfirmBootstrapPayload,
  campaignYamlToFallbackProposal,
  mergeBootstrapLogEntries,
  type ProposalEditDraft,
  proposalToDraft,
} from "./bootstrap-helpers.ts";
import {
  CommandsAndScoreFields,
  EditablePathsField,
  GoalListEditor,
  GuardMetricListEditor,
  MetricSpecListEditor,
  RuntimeFields,
} from "./CampaignFields.tsx";
import {
  explainYamlBootstrap,
  isAllEditablePaths,
  mergeRuntimeSlotIntoDraft,
  parseEditablePathsFromYaml,
  parseEditablePathsInput,
  runtimeDraftToSlotSpec,
} from "./campaign-draft.ts";
import * as MP from "./ModelPicker.tsx";
import { PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { saveCloneCampaignDraft } from "./run-config-errors.ts";
import { ElapsedTime, formatUsageCompact, formatUsageTooltip, notifyRunsChanged } from "./ui.tsx";

const DEFAULT_STAGES = [
  { id: "mirroring", label: "Mirroring repo" },
  { id: "inspecting", label: "Inspecting codebase" },
  { id: "proposing", label: "Proposing config" },
  { id: "validating", label: "Validating YAML" },
] as const;

export interface ToolCallRow {
  key: string;
  name: string;
  argsPreview: string;
  status: "running" | "ok" | "error";
  durationMs?: number;
  body?: string;
}

export interface ParsedBootstrapStream {
  thinking: string;
  output: string;
  stage: string;
  stageMessage: string;
  seenStages: readonly string[];
  tools: readonly ToolCallRow[];
  error: string;
  ready: boolean;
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

export function reduceBootstrapStream(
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
      const argsVal = obj?.args ?? obj?.input ?? obj?.arguments ?? obj?.inputPreview;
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
      const ok = obj?.isError !== true && obj?.ok !== false && !obj?.error;
      const durationMs =
        typeof obj?.durationMs === "number" && Number.isFinite(obj.durationMs)
          ? Math.round(obj.durationMs)
          : undefined;
      const outVal = obj?.error ?? obj?.output ?? obj?.result ?? obj?.outputPreview;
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
        "Campaign setup failed.";
    }
  }

  return { thinking, output, stage, stageMessage, seenStages, tools, error, ready };
}

function BootstrapThinkingLog({
  stream,
  streaming,
  actorLabel = "Teacher",
}: {
  stream: ParsedBootstrapStream;
  streaming: boolean;
  actorLabel?: string;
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
      {(streaming || stream.thinking) && (
        <section className="overflow-hidden rounded-md border bg-card">
          <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-foreground">
              {streaming ? (
                <LoaderCircleIcon className="size-3.5 animate-spin text-brand-accent" />
              ) : (
                <FileCode2Icon className="size-3.5 text-brand-accent" />
              )}
              {actorLabel} thinking
            </span>
            <span className="font-mono text-[11px] text-quiet">
              {stream.thinking
                ? `${stream.thinking.length.toLocaleString()} chars`
                : "Waiting for stream…"}
            </span>
          </div>
          <pre
            ref={thinkRef}
            className="m-0 max-h-[280px] overflow-auto bg-background px-3.5 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-soft"
          >
            {stream.thinking ||
              `${actorLabel} is inspecting the repository and preparing its reasoning…`}
          </pre>
        </section>
      )}

      {stream.output && (
        <section className="overflow-hidden rounded-md border bg-card">
          <div className="border-b bg-surface-header px-3.5 py-2 text-xs font-semibold text-foreground">
            {actorLabel} output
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
          emptyText={
            streaming
              ? `Waiting for ${actorLabel.toLowerCase()} tool calls…`
              : "No tool calls recorded."
          }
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
  client,
  machines,
  providers,
  catalog,
  onRefresh,
  onOpenModelPicker,
  onCancelRun,
  onNavigate,
  busyAction,
}: {
  run: Api.RunDetail;
  client?: ThermiteClient;
  machines?: readonly Api.MachineSummary[];
  providers: readonly Api.ProviderRecord[];
  catalog?: readonly Api.ProviderCatalogItem[];
  onRefresh: () => void;
  onOpenModelPicker: () => void;
  onCancelRun: () => void;
  onNavigate?: (hash: string) => void;
  busyAction?: string;
}) {
  const id = useId();
  const effectiveClient = useMemo(() => client ?? Api.createAppClient(), [client]);
  const artifactSlots = usePluginSlots("runtime.artifacts");
  const guidedSlots = usePluginSlots("campaign.guided");
  const guidedAvailable = guidedSlots.length > 0;
  const guidedName = guidedSlots[0]?.label?.trim() || "Assistant";
  const isBootstrapping = run.status === "bootstrapping";
  const bootstrap = run.bootstrap;
  const proposal = bootstrap?.proposal;
  const bootstrapFailed = !isBootstrapping && bootstrap?.status === "failed" && !proposal;
  const [fallbackCampaignYaml, setFallbackCampaignYaml] = useState("");
  const fallbackProposal = useMemo(
    () => (proposal ? undefined : campaignYamlToFallbackProposal(fallbackCampaignYaml, run.mode)),
    [proposal, fallbackCampaignYaml, run.mode],
  );
  const effectiveProposal = proposal ?? fallbackProposal;
  const isGoalMode = run.mode === "goal" || Boolean(effectiveProposal?.goals?.length);
  const modeReqs = run.modeRequirements ?? Api.resolveModeRuntimeRequirements(run.mode);

  const [entries, setEntries] = useState<Api.LiveMessage[]>([]);
  const [liveStatus, setLiveStatus] = useState<Api.LiveStatus>("connecting");
  const [fallbackStartMs] = useState(() => Date.now());
  const [edits, setEdits] = useState<ProposalEditDraft>(() =>
    proposalToDraft(effectiveProposal, run.mode),
  );
  const [rawYamlMode, setRawYamlMode] = useState(false);
  const [rawYaml, setRawYaml] = useState(effectiveProposal?.yaml ?? "");
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [showRevise, setShowRevise] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState<"" | "confirm" | "retry">("");
  const [err, setErr] = useState("");
  const copyTimer = useRef<number | null>(null);
  const refreshedOnReadyRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // When setup failed without a proposal (including transient error while bootstrapping), load the run's starting YAML.
  const hasBootstrapError = Boolean(bootstrap?.error);
  useEffect(() => {
    if (proposal?.yaml || (isBootstrapping && !hasBootstrapError)) {
      setFallbackCampaignYaml("");
      return;
    }
    let active = true;
    void effectiveClient
      .call("runs.get_campaign", { runId: run.runId, includeHistory: false })
      .then((res) => {
        if (active && typeof res.yaml === "string") setFallbackCampaignYaml(res.yaml);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [effectiveClient, run.runId, isBootstrapping, hasBootstrapError, proposal?.yaml]);

  // Reset editable draft when a new proposal or fallback starting YAML arrives
  useEffect(() => {
    setEdits(proposalToDraft(effectiveProposal, run.mode));
    setRawYaml(effectiveProposal?.yaml ?? "");
    setRawYamlMode(false);
  }, [effectiveProposal, run.mode]);

  // Hydrate persisted/buffered bootstrap log + subscribe to live SSE while bootstrapping
  useEffect(() => {
    let active = true;
    let openedOnce = false;
    refreshedOnReadyRef.current = false;
    setEntries([]);

    const hydrateFromServer = () => {
      void Api.getBootstrapLog(run.runId)
        .then((res) => {
          if (!active) return;
          setEntries((prev) => mergeBootstrapLogEntries(prev, res.entries, "server"));
        })
        .catch(() => undefined);
    };

    hydrateFromServer();

    if (!isBootstrapping)
      return () => {
        active = false;
      };

    const unsub = Api.subscribeRunLive(
      run.runId,
      (m) => {
        if (!active) return;
        setEntries((prev) => mergeBootstrapLogEntries(prev, [m], "live"));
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
            onRefreshRef.current();
          }
        }
      },
      (status) => {
        if (!active) return;
        setLiveStatus(status);
        if (status === "open") {
          if (openedOnce) hydrateFromServer();
          openedOnce = true;
        }
      },
    );

    // Fallback poll so UI never stalls if SSE drops during transition (paused while tab hidden)
    let pollInFlight = false;
    const poll = window.setInterval(() => {
      if (document.hidden || pollInFlight) return;
      pollInFlight = true;
      void Promise.resolve(onRefreshRef.current()).finally(() => {
        pollInFlight = false;
      });
    }, 5000);

    return () => {
      active = false;
      unsub();
      window.clearInterval(poll);
    };
  }, [run.runId, isBootstrapping]);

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
          mode: run.mode === "goal" || run.mode === "research" ? run.mode : "hill_climb",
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
    () =>
      effectiveProposal?.yaml
        ? applyProposalEditsToYaml(effectiveProposal.yaml, edits, run.mode)
        : "",
    [effectiveProposal?.yaml, edits, run.mode],
  );
  const activeYaml = rawYamlMode ? rawYaml : generatedYaml;
  const activeSetupInfo = useMemo(() => explainYamlBootstrap(activeYaml), [activeYaml]);
  const canConfirmYaml = Boolean(activeYaml.trim()) && !activeSetupInfo.setupIncomplete;
  const teacherError = bootstrap?.error || stream.error;

  const handleOpenInGuidedStudio = () => {
    const seedYaml = activeYaml.trim() || effectiveProposal?.yaml?.trim() || "";
    const excerpt = stream.output.trim();
    const promptParts =
      bootstrapFailed || teacherError
        ? [
            `Campaign setup for "${run.campaignName}" (${run.runId}) failed before launch. I loaded the starting YAML (with runtime.bootstrap removed) into this draft.`,
            ...(teacherError ? [`Failure: ${teacherError}`] : []),
            ...(excerpt
              ? [`Setup output:\n${excerpt.length > 420 ? `${excerpt.slice(0, 417)}...` : excerpt}`]
              : []),
            `Please help me fix the issue and finish concrete ${isGoalMode ? "goals[]" : "build/run/check commands"} and runtime configuration directly in thermite.yaml without runtime.bootstrap: true.`,
          ]
        : [];
    if (seedYaml) {
      saveCloneCampaignDraft({
        yaml: seedYaml,
        name: run.campaignName,
        ...(bootstrap?.repoUrl ? { repoUrl: bootstrap.repoUrl } : {}),
        sourceRunId: run.runId,
        preferredStep: guidedAvailable ? "guided" : "manual",
        ...(promptParts.length > 0 ? { initialPrompt: promptParts.join("\n\n") } : {}),
      });
    }
    const target = guidedAvailable ? "#/campaigns/new?path=guided" : "#/campaigns/new?path=manual";
    if (onNavigate) onNavigate(target);
    else if (typeof window !== "undefined") window.location.hash = target;
  };
  const activeEditablePaths = useMemo(() => {
    const raw = rawYamlMode
      ? parseEditablePathsFromYaml(rawYaml)
      : parseEditablePathsInput(edits.editablePaths);
    return [...new Set(raw)];
  }, [rawYamlMode, rawYaml, edits.editablePaths]);
  const editableAllFiles = isAllEditablePaths(activeEditablePaths);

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
    void Api.confirmBootstrap(
      run.runId,
      buildConfirmBootstrapPayload({
        activeYaml,
        rawYamlMode,
        edits,
        mode: run.mode,
      }),
    )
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

  const startedAtMs = bootstrap?.startedAt ?? (Date.parse(run.createdAt) || fallbackStartMs);
  const usageCompact = formatUsageCompact(run.usage);
  const failedGuidedPrimary = bootstrapFailed && guidedAvailable;
  const confirmBtn = (primary: boolean) => (
    <M.Act
      type="button"
      look={primary ? "main" : undefined}
      icon={PlayIcon}
      data-testid="btn-confirm-bootstrap"
      disabled={Boolean(submitting || busyAction) || !canConfirmYaml}
      onClick={handleConfirm}
      className={primary ? "w-full justify-center" : "flex-1 justify-center"}
    >
      {submitting === "confirm" ? "Starting run…" : "Confirm & start run"}
    </M.Act>
  );
  const guidedBtn = (primary: boolean) => (
    <M.Act
      type="button"
      look={primary ? "main" : undefined}
      icon={CompassIcon}
      data-testid="btn-bootstrap-fix-with-guided"
      disabled={Boolean(submitting || busyAction)}
      onClick={handleOpenInGuidedStudio}
      className={primary ? "w-full justify-center" : "flex-1 justify-center"}
    >
      {primary ? `Fix setup with ${guidedName}` : `Edit with ${guidedName}`}
    </M.Act>
  );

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
                    {guidedAvailable
                      ? "Building your campaign setup"
                      : "Teacher is building your campaign setup"}
                  </h2>
                  <P.Badge variant="outline" className="font-mono text-xs tabular-nums">
                    <ElapsedTime startedAtMs={startedAtMs} active={isBootstrapping} />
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
                {!guidedAvailable && (
                  <M.Act
                    type="button"
                    disabled={Boolean(busyAction || submitting)}
                    onClick={onOpenModelPicker}
                    className="h-8 px-2.5 text-xs"
                  >
                    Switch model
                  </M.Act>
                )}
                <M.Act
                  type="button"
                  look="red"
                  disabled={Boolean(busyAction || submitting)}
                  onClick={onCancelRun}
                  className="h-8 px-2.5 text-xs"
                >
                  Cancel
                </M.Act>
              </div>
            </div>

            {/* Connected Magnesium Instrument Track */}
            <div className="border-t pt-3.5">
              <M.StepFlow
                label="Bootstrap stages"
                data-testid="bootstrap-step-flow"
                trailing={
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-quiet">
                    <M.Dot
                      tone={
                        liveStatus === "open" ? "good" : liveStatus === "error" ? "wrong" : "needs"
                      }
                      className="size-1.5"
                    />
                    {liveStatus === "open"
                      ? "LIVE"
                      : liveStatus === "error"
                        ? "RECONNECTING"
                        : "CONNECTING"}
                  </span>
                }
                steps={DEFAULT_STAGES.map((st, idx): M.StepFlowItem => {
                  const isCurrent = st.id === activeStage;
                  const isDone =
                    stream.seenStages.includes(st.id) &&
                    !isCurrent &&
                    (activeIdx === -1 || idx < activeIdx);
                  const status: M.StepFlowStatus = isCurrent
                    ? teacherError
                      ? "failed"
                      : "active"
                    : isDone
                      ? "done"
                      : "pending";
                  return {
                    id: st.id,
                    label: st.label,
                    status,
                    detail:
                      status === "active"
                        ? stream.stageMessage || "Running"
                        : status === "done"
                          ? "Complete"
                          : status === "failed"
                            ? "Failed"
                            : "Queued",
                    meta:
                      status === "active" ? (
                        <ElapsedTime startedAtMs={startedAtMs} active={isBootstrapping} />
                      ) : status === "failed" ? (
                        "ERR"
                      ) : status === "done" ? (
                        "OK"
                      ) : (
                        "—"
                      ),
                    testId: `bootstrap-stage-${st.id}`,
                  };
                })}
              />
            </div>

            {(bootstrap?.objective || bootstrap?.repoUrl) && (
              <M.Callout
                tone="neutral"
                eyebrow={bootstrap.repoUrl || "Bootstrap objective"}
                className="px-3 py-2.5"
              >
                {bootstrap.objective && (
                  <span className="text-xs text-foreground">
                    <strong className="font-semibold">Objective:</strong> {bootstrap.objective}
                  </span>
                )}
              </M.Callout>
            )}

            {teacherError && (
              <M.Wrong said={teacherError}>
                <M.Act
                  type="button"
                  look="main"
                  icon={guidedAvailable ? CompassIcon : RefreshCwIcon}
                  data-testid={guidedAvailable ? "btn-bootstrap-live-fix-with-guided" : undefined}
                  disabled={
                    guidedAvailable ? Boolean(busyAction || submitting) : submitting === "retry"
                  }
                  onClick={guidedAvailable ? handleOpenInGuidedStudio : handleRetry}
                  className="h-8 px-3 text-xs"
                >
                  {guidedAvailable
                    ? `Fix setup with ${guidedName}`
                    : submitting === "retry"
                      ? "Retrying…"
                      : "Retry bootstrap"}
                </M.Act>
              </M.Wrong>
            )}
            {err && <M.Wrong said={err} />}
          </section>

          <BootstrapThinkingLog
            stream={stream}
            streaming={!teacherError}
            actorLabel={guidedAvailable ? "Setup" : "Teacher"}
          />
        </div>
      </div>
    );
  }

  // Screen 3: Confirmation screen (run.status === "awaiting_confirmation")
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1160px] flex-col gap-5 px-5 py-6">
        {/* Proposal summary & rationale banner */}
        <section className="flex flex-col gap-3 rounded-md border bg-card p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {bootstrapFailed
                  ? guidedAvailable
                    ? "Campaign setup did not complete"
                    : "Teacher bootstrap did not produce a setup"
                  : guidedAvailable
                    ? "Review proposed setup"
                    : "Review Teacher's proposed setup"}
              </h2>
              <M.Status tone={bootstrapFailed ? "wrong" : "needs"}>
                {bootstrapFailed ? "Failed" : "Awaiting confirmation"}
              </M.Status>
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
              {bootstrapFailed && (
                <M.Act
                  type="button"
                  look={guidedAvailable ? "main" : undefined}
                  icon={guidedAvailable ? CompassIcon : undefined}
                  data-testid={guidedAvailable ? "btn-bootstrap-header-fix-with-guided" : undefined}
                  disabled={Boolean(busyAction || submitting)}
                  onClick={guidedAvailable ? handleOpenInGuidedStudio : onOpenModelPicker}
                  className="h-7 px-2.5 font-sans text-xs"
                >
                  {guidedAvailable ? `Fix setup with ${guidedName}` : "Switch model"}
                </M.Act>
              )}
            </div>
          </div>

          {bootstrapFailed && (
            <M.Wrong
              said={
                teacherError ||
                (guidedAvailable
                  ? `Campaign setup did not complete. Push back to ${guidedName} to fix the setup, or edit the starting YAML directly below.`
                  : "Teacher finished without calling propose_campaign_config. Review Teacher's output below, revise with guidance, or edit the starting YAML directly.")
              }
            />
          )}

          {(proposal?.summary || proposal?.rationale) && (
            <M.Callout
              tone="info"
              eyebrow={guidedAvailable ? "Proposed setup" : "Teacher proposal"}
              title={proposal.summary || undefined}
            >
              {proposal.rationale}
            </M.Callout>
          )}

          <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-quiet">
              <PencilIcon className="size-3.5" aria-hidden="true" />
              {editableAllFiles
                ? "Editable paths (all):"
                : `Editable paths (${activeEditablePaths.length}):`}
            </span>
            {editableAllFiles ? (
              <code className="max-w-full break-all rounded-sm border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[11px] text-soft">
                ** (all repo files)
              </code>
            ) : (
              activeEditablePaths.map((p) => (
                <code
                  key={p}
                  className="max-w-full break-all rounded-sm border border-brand-accent/40 bg-sidebar px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {p}
                </code>
              ))
            )}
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

        {bootstrapFailed && (
          <section
            className="rounded-md border bg-card px-5 py-2"
            data-testid="bootstrap-failed-output"
          >
            <M.Fold
              title={
                guidedAvailable
                  ? "Setup output & inspection log"
                  : "Teacher output & inspection log"
              }
              defaultOpen
            >
              <div className="pb-3">
                <BootstrapThinkingLog
                  stream={stream}
                  streaming={false}
                  actorLabel={guidedAvailable ? "Setup" : "Teacher"}
                />
              </div>
            </M.Fold>
          </section>
        )}

        {err && <M.Wrong said={err} />}

        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
          {/* Left editable configuration form */}
          <div className="@container flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm font-semibold text-foreground">
                {bootstrapFailed
                  ? "Starting configuration (edit to launch directly)"
                  : modeReqs.supportsRuntimeConfig
                    ? isGoalMode
                      ? "Proposed runtime, goals & verifier configuration"
                      : "Proposed runtime, benchmark & verifier configuration"
                    : isGoalMode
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
                {modeReqs.supportsRuntimeConfig && (
                  <div className="flex flex-col gap-3 border-b pb-4">
                    <RuntimeFields
                      idPrefix={`${id}-boot-rt`}
                      value={edits.runtime}
                      onChange={(runtime) => setEdits((p) => ({ ...p, runtime }))}
                      disabled={Boolean(submitting)}
                      allowBootstrapToggle={false}
                      chosenByBootstrapMode={bootstrapFailed ? undefined : edits.chosenRuntimeMode}
                      showJudgeSnapshotNotice={!bootstrapFailed}
                      testIdPrefix="boot-rt"
                    />
                    {artifactSlots.length > 0 && (
                      <div
                        className="flex flex-col gap-3"
                        data-testid="bootstrap-runtime-artifacts-slot"
                      >
                        {artifactSlots.map((slot) => (
                          <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
                            {slot.render({
                              client: effectiveClient,
                              pluginId: slot.id,
                              surface: "bootstrap",
                              mode: run.mode,
                              device: proposal?.device,
                              machines: machines ?? [],
                              runtime: runtimeDraftToSlotSpec(edits.runtime),
                              onRuntimeChange: (next) =>
                                setEdits((p) => ({
                                  ...p,
                                  runtime: mergeRuntimeSlotIntoDraft(p.runtime, next),
                                })),
                              disabled: Boolean(submitting),
                              navigate: onNavigate,
                            })}
                          </PluginErrorBoundary>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {isGoalMode && (
                  <GoalListEditor
                    idPrefix={id}
                    items={edits.goals}
                    disabled={Boolean(submitting)}
                    emptyText={
                      guidedAvailable
                        ? `No goals defined yet — add explicit verifiable goals below, or click Fix setup with ${guidedName}.`
                        : "No goals defined — add explicit verifiable goals below, or ask Teacher to revise."
                    }
                    onChange={(goals) => setEdits((p) => ({ ...p, goals }))}
                  />
                )}

                <CommandsAndScoreFields
                  idPrefix={`${id}-b`}
                  mode={run.mode}
                  build={edits.build}
                  run={edits.run}
                  check={edits.check}
                  metric={edits.metric}
                  direction={edits.direction}
                  showRun={!isGoalMode || edits.run.trim().length > 0}
                  showMetric={!isGoalMode || edits.metric.trim().length > 0}
                  disabled={Boolean(submitting)}
                  onChange={(patch) => setEdits((p) => ({ ...p, ...patch }))}
                />

                <div className="border-t pt-3">
                  <MetricSpecListEditor
                    title="Secondary metrics"
                    items={edits.secondaryMetrics}
                    disabled={Boolean(submitting)}
                    addLabel="Add secondary"
                    onChange={(secondaryMetrics) => setEdits((p) => ({ ...p, secondaryMetrics }))}
                  />
                </div>
                <div className="border-t pt-3">
                  <MetricSpecListEditor
                    title="Tertiary metrics"
                    items={edits.tertiaryMetrics}
                    disabled={Boolean(submitting)}
                    addLabel="Add tertiary"
                    onChange={(tertiaryMetrics) => setEdits((p) => ({ ...p, tertiaryMetrics }))}
                  />
                </div>
                <div className="border-t pt-3">
                  <GuardMetricListEditor
                    items={edits.guards}
                    disabled={Boolean(submitting)}
                    onChange={(guards) => setEdits((p) => ({ ...p, guards }))}
                  />
                </div>
                <div className="border-t pt-3">
                  <EditablePathsField
                    id={`${id}-b-paths`}
                    value={edits.editablePaths}
                    disabled={Boolean(submitting)}
                    onChange={(editablePaths) => setEdits((p) => ({ ...p, editablePaths }))}
                    hint="Workers may only modify files matching these patterns; edits outside this list are rejected. Leave blank (or **) to allow edits anywhere in the repository."
                  />
                </div>
              </>
            )}

            {!bootstrapFailed && (
              <M.Fold title={guidedAvailable ? "Setup inspection log" : "Teacher thinking log"}>
                <BootstrapThinkingLog
                  stream={stream}
                  streaming={false}
                  actorLabel={guidedAvailable ? "Setup" : "Teacher"}
                />
              </M.Fold>
            )}
          </div>

          {/* Right sticky live thermite.yaml preview & confirmation actions */}
          <aside className="flex min-w-0 flex-col gap-4 xl:sticky xl:top-4">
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
              {failedGuidedPrimary ? guidedBtn(true) : confirmBtn(true)}
              {!canConfirmYaml && activeSetupInfo.setupBlockers[0] && (
                <p className="text-[11px] leading-relaxed text-quiet">
                  {activeSetupInfo.setupBlockers[0]} to confirm directly
                  {failedGuidedPrimary && (
                    <>
                      , or click{" "}
                      <strong className="font-semibold text-foreground">
                        Fix setup with {guidedName}
                      </strong>
                    </>
                  )}
                  .
                </p>
              )}

              {!showRevise ? (
                <div className="flex flex-wrap gap-2">
                  {failedGuidedPrimary ? (
                    confirmBtn(false)
                  ) : guidedAvailable ? (
                    guidedBtn(false)
                  ) : (
                    <M.Act
                      type="button"
                      icon={RefreshCwIcon}
                      data-testid="btn-bootstrap-revise"
                      disabled={Boolean(submitting || busyAction)}
                      onClick={() => setShowRevise(true)}
                      className="flex-1 justify-center"
                    >
                      Ask Teacher to revise
                    </M.Act>
                  )}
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
