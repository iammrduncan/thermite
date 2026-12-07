import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { CampaignManifestPatch } from "@thermite/core/api";
import {
  applyCampaignManifestPatch,
  buildUnifiedDiff,
  type CampaignDiffClassification,
  type CampaignManifest,
  classifyCampaignDiff,
  parseCampaignYaml,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
} from "@thermite/core/campaign";
import type { ThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  GitForkIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  CommandsAndScoreFields,
  EditablePathsField,
  GitSyncFields,
  GoalListEditor,
  type GoalRowDraft,
  GuardMetricListEditor,
  MetricSpecListEditor,
  ReadableCollectionsPicker,
  RuntimeFields,
} from "./CampaignFields.tsx";
import {
  createRuntimeDraft,
  filterCampaignReadableCollections,
  type GitSyncMode,
  type GuardDraft,
  goalRowDraftToSpec,
  isAllEditablePaths,
  type MetricDraft,
  mergeRuntimeSlotIntoDraft,
  nextRowKey,
  parseEditablePathsInput,
  type RuntimeDraft,
  runtimeDraftToInput,
  runtimeDraftToSlotSpec,
  runtimeSpecToDraft,
  STANDARD_DEVICE_POOLS,
} from "./campaign-draft.ts";
import * as MP from "./ModelPicker.tsx";
import { PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { ResourceAllocationPicker } from "./ResourceAllocationPicker.tsx";
import {
  buildCloneCampaignPayload,
  buildPathChipSuggestions,
  type ConfigFocusSection,
  canGrantEditJudge,
  canGrantEditRun,
  type DetectedConfigError,
  type PendingCampaignRevisionInfo,
  saveCloneCampaignDraft,
} from "./run-config-errors.ts";
import { formatRunMode } from "./ui.tsx";

type EditTab = "structured" | "yaml" | "history";
type ReadOnlyTab = "overview" | "yaml" | "history";

const APPLY_OPTS: readonly { value: Api.ModelApplyMode; label: string }[] = [
  { value: "next_attempt", label: "Next attempt (default)" },
  { value: "apply_now", label: "Cancel turn & apply now" },
];

function safeParseRawObject(yaml: string): Record<string, unknown> | undefined {
  try {
    const raw = parseSimpleYaml(yaml);
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function manifestToMetricDrafts(
  items: readonly Api.MetricSpec[] | undefined,
  prefix: string,
): MetricDraft[] {
  return (items ?? []).map((m) => ({
    key: nextRowKey(prefix),
    metric: m.metric,
    direction: m.direction ?? "min",
    unit: m.unit ?? "",
    label: m.label ?? "",
  }));
}

function manifestToGuardDrafts(items: readonly Api.GuardMetric[] | undefined): GuardDraft[] {
  return (items ?? []).map((g) => ({
    key: nextRowKey("grd"),
    metric: g.metric,
    op: g.op,
    value: String(g.value),
    label: g.label ?? "",
  }));
}

function manifestToGoalDrafts(items: readonly Api.BootstrapGoalSpec[] | undefined): GoalRowDraft[] {
  return (items ?? []).map((g) => ({
    key: nextRowKey("goal"),
    id: g.id,
    run: g.run,
    metric: g.metric ?? "",
    op: g.op ?? "",
    value: g.value !== undefined ? String(g.value) : "",
    review: Boolean(g.review),
    ...(g.kind ? { kind: g.kind } : {}),
    ...(g.hidden ? { hidden: true } : {}),
    ...(g.watchPaths?.length ? { watchPaths: g.watchPaths.join(", ") } : {}),
    ...(g.rubric ? { rubric: g.rubric } : {}),
  }));
}

function parseOptionalPosNum(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseOptionalNonNegNum(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseOptionalPosInt(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number.parseInt(t, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function tierTone(tier: string): M.Tone {
  if (tier === "judge") return "needs";
  if (tier === "immutable") return "wrong";
  if (tier === "scope" || tier === "runtime") return "working";
  return "none";
}

function tierLabel(tier: string): string {
  switch (tier) {
    case "runtime":
      return "Tier 1 · Runtime";
    case "scope":
      return "Tier 2 · Scope";
    case "judge":
      return "Tier 3 · Judge";
    case "immutable":
      return "Tier 4 · Immutable";
    case "bootstrap":
      return "Bootstrap";
    case "initial":
      return "Initial";
    default:
      return tier;
  }
}

interface RevisionSnapshot {
  yaml: string;
  prevYaml?: string;
}

function buildRevisionSnapshots(
  events: readonly Api.EventListItem[],
  currentRev: number,
  currentYaml: string,
): Map<number, RevisionSnapshot> {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const byRev = new Map<number, string>();
  let lastYaml = "";
  let nextInferredRev = 1;

  for (const ev of sorted) {
    if (ev.type === "run.created") {
      const y = typeof ev.payload.campaignYaml === "string" ? ev.payload.campaignYaml : "";
      if (y) {
        byRev.set(0, y);
        lastYaml = y;
      }
    } else if (ev.type === "run.bootstrap_confirmed") {
      const y = typeof ev.payload.yaml === "string" ? ev.payload.yaml : "";
      if (y) {
        byRev.set(0, y);
        lastYaml = y;
      }
    } else if (ev.type === "run.campaign_updated") {
      const y = typeof ev.payload.yaml === "string" ? ev.payload.yaml : "";
      const rev =
        typeof ev.payload.revision === "number" && Number.isInteger(ev.payload.revision)
          ? ev.payload.revision
          : nextInferredRev;
      nextInferredRev = Math.max(nextInferredRev, rev + 1);
      if (y) {
        byRev.set(rev, y);
        lastYaml = y;
      }
    }
  }

  if (currentYaml && !byRev.has(currentRev)) {
    byRev.set(currentRev, currentYaml);
  }
  if (!lastYaml && currentYaml && currentRev === 0) {
    byRev.set(0, currentYaml);
  }

  const orderedRevs = [...byRev.keys()].sort((a, b) => a - b);
  const out = new Map<number, RevisionSnapshot>();
  let prev: string | undefined;
  for (const rev of orderedRevs) {
    const yaml = byRev.get(rev) ?? "";
    out.set(rev, { yaml, ...(prev !== undefined ? { prevYaml: prev } : {}) });
    prev = yaml;
  }
  return out;
}

export function RunConfigSheet({
  open,
  onOpenChange,
  runId,
  run,
  client,
  grant,
  events,
  providers,
  catalog,
  configError,
  pendingConfigRev,
  initialFocusSection,
  onSaved,
  onNavigate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runId: string;
  run: Api.RunDetail;
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  events: readonly Api.EventListItem[];
  providers: readonly Api.ProviderRecord[];
  catalog?: readonly Api.ProviderCatalogItem[];
  configError?: DetectedConfigError | null;
  pendingConfigRev?: PendingCampaignRevisionInfo | null;
  initialFocusSection?: ConfigFocusSection | null;
  onSaved: (result: Api.UpdateRunCampaignResult, applyMode: Api.ModelApplyMode) => void;
  onNavigate?: (hash: string) => void;
}) {
  const id = useId();
  const artifactSlots = usePluginSlots("runtime.artifacts");
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [campaign, setCampaign] = useState<Api.RunCampaignInfo | null>(null);
  const [machines, setMachines] = useState<readonly Api.MachineSummary[]>([]);
  const [runsList, setRunsList] = useState<readonly Api.RunSummary[]>([]);
  const [kbCollections, setKbCollections] = useState<readonly Api.KbCollection[]>([]);

  const [editTab, setEditTab] = useState<EditTab>("structured");
  const [readOnlyTab, setReadOnlyTab] = useState<ReadOnlyTab>("overview");
  const [workingYaml, setWorkingYaml] = useState("");
  const [workingManifest, setWorkingManifest] = useState<CampaignManifest | null>(null);
  const [editablePathsText, setEditablePathsText] = useState("");
  const [secDrafts, setSecDrafts] = useState<MetricDraft[]>([]);
  const [terDrafts, setTerDrafts] = useState<MetricDraft[]>([]);
  const [guardDrafts, setGuardDrafts] = useState<GuardDraft[]>([]);
  const [goalDrafts, setGoalDrafts] = useState<GoalRowDraft[]>([]);
  const [runtimeDraft, setRuntimeDraft] = useState<RuntimeDraft>(() =>
    createRuntimeDraft({ bootstrap: false }),
  );
  const [questionsText, setQuestionsText] = useState("");
  const [seedsText, setSeedsText] = useState("");
  const [minEffectText, setMinEffectText] = useState("");
  const [eqBandText, setEqBandText] = useState("");
  const [maxBlocksVal, setMaxBlocksVal] = useState<"4" | "6" | "8">("4");
  const [briefingText, setBriefingText] = useState("");
  const [limitsText, setLimitsText] = useState({
    timeoutMs: "",
    memoryMb: "",
    maxTurns: "",
    maxAttempts: "",
    maxDurationMs: "",
    maxSpendUsd: "",
  });

  const [applyMode, setApplyMode] = useState<Api.ModelApplyMode>("next_attempt");
  const [reason, setReason] = useState("");
  const [showInlineDiff, setShowInlineDiff] = useState(false);
  const [reviewStep, setReviewStep] = useState(false);
  const [dryRunPreview, setDryRunPreview] = useState<Api.UpdateRunCampaignResult | null>(null);
  const [calibrateAA, setCalibrateAA] = useState(false);
  const [confirmJudgeBreak, setConfirmJudgeBreak] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [conflictErr, setConflictErr] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [expandedRev, setExpandedRev] = useState<number | null>(null);

  const pathsInputRef = useRef<HTMLInputElement>(null);
  const commandsSectionRef = useRef<HTMLElement>(null);
  const runtimeSectionRef = useRef<HTMLDivElement>(null);
  const limitsSectionRef = useRef<HTMLDivElement>(null);

  const hydrateFromManifest = useCallback((yaml: string, m: CampaignManifest) => {
    setWorkingYaml(yaml);
    setWorkingManifest(m);
    setEditablePathsText(isAllEditablePaths(m.editable_paths) ? "" : m.editable_paths.join(", "));
    setSecDrafts(manifestToMetricDrafts(m.secondaryMetrics, "sec"));
    setTerDrafts(manifestToMetricDrafts(m.tertiaryMetrics, "ter"));
    setGuardDrafts(manifestToGuardDrafts(m.guards));
    setGoalDrafts(manifestToGoalDrafts(m.goals));
    const rtDraft = runtimeSpecToDraft(m.runtime ?? null, { defaultBootstrap: false });
    rtDraft.bootstrap = false;
    setRuntimeDraft(rtDraft);
    setQuestionsText((m.questions ?? []).join("\n"));
    setSeedsText((m.seeds ?? []).join("\n"));
    setMinEffectText(m.score.minEffect !== undefined ? String(m.score.minEffect) : "");
    setEqBandText(m.score.equivalenceBand !== undefined ? String(m.score.equivalenceBand) : "");
    setMaxBlocksVal(m.score.maxBlocks === 6 ? "6" : m.score.maxBlocks === 8 ? "8" : "4");
    setBriefingText(m.knowledge?.briefing?.map((b) => b.content).join("\n\n") ?? "");
    setLimitsText({
      timeoutMs: m.limits?.timeoutMs !== undefined ? String(m.limits.timeoutMs) : "",
      memoryMb: m.limits?.memoryMb !== undefined ? String(m.limits.memoryMb) : "",
      maxTurns: m.limits?.maxTurns !== undefined ? String(m.limits.maxTurns) : "",
      maxAttempts: m.limits?.maxAttempts !== undefined ? String(m.limits.maxAttempts) : "",
      maxDurationMs: m.limits?.maxDurationMs !== undefined ? String(m.limits.maxDurationMs) : "",
      maxSpendUsd: m.limits?.maxSpendUsd !== undefined ? String(m.limits.maxSpendUsd) : "",
    });
  }, []);

  const loadCampaign = useCallback(async () => {
    setLoading(true);
    setLoadErr("");
    setConflictErr("");
    setSaveErr("");
    try {
      const [campRes, machRes, runsRes, kbRes] = await Promise.all([
        client.call("runs.get_campaign", { runId, includeHistory: true }),
        client.call("machines.list", {}).catch(() => ({ machines: [] as Api.MachineSummary[] })),
        client.call("runs.list", {}).catch(() => ({ runs: [] as Api.RunSummary[] })),
        client
          .call("kb.collections_list", {})
          .catch(() => ({ collections: [] as Api.KbCollection[] })),
      ]);
      setCampaign(campRes);
      setMachines(machRes.machines);
      setRunsList(runsRes.runs);
      setKbCollections(kbRes.collections);

      const parsed = parseCampaignYaml(campRes.yaml);
      if (parsed.manifest) {
        hydrateFromManifest(campRes.yaml, parsed.manifest);
      } else {
        setWorkingYaml(campRes.yaml);
        setWorkingManifest(null);
      }
      setReviewStep(false);
      setDryRunPreview(null);
      setConfirmJudgeBreak(false);
      setCalibrateAA(false);
      setReason("");
      setShowInlineDiff(false);
    } catch (e) {
      setLoadErr(Api.errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [client, hydrateFromManifest, runId]);

  useEffect(() => {
    if (!open) return;
    void loadCampaign();
    if (initialFocusSection === "yaml") {
      setEditTab("yaml");
      setReadOnlyTab("yaml");
    } else if (initialFocusSection === "history") {
      setEditTab("history");
      setReadOnlyTab("history");
    } else {
      setEditTab("structured");
      setReadOnlyTab("overview");
    }
  }, [open, loadCampaign, initialFocusSection]);

  // Focus target section once loaded
  useEffect(() => {
    if (!open || loading || !campaign) return;
    const focus = initialFocusSection ?? configError?.focusSection;
    if (focus === "paths") {
      window.requestAnimationFrame(() => pathsInputRef.current?.focus());
    } else if (focus === "commands") {
      window.requestAnimationFrame(() =>
        commandsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    } else if (focus === "runtime") {
      window.requestAnimationFrame(() =>
        (runtimeSectionRef.current ?? commandsSectionRef.current)?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        }),
      );
    } else if (focus === "limits") {
      window.requestAnimationFrame(() =>
        limitsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    }
  }, [open, loading, campaign, initialFocusSection, configError?.focusSection]);

  const baseParsed = useMemo(
    () => (campaign ? parseCampaignYaml(campaign.yaml) : null),
    [campaign],
  );
  const baseManifest = baseParsed?.manifest ?? null;
  const baseRaw = useMemo(
    () => (campaign ? safeParseRawObject(campaign.yaml) : undefined),
    [campaign],
  );

  const liveParsed = useMemo(
    () => (workingYaml ? parseCampaignYaml(workingYaml) : null),
    [workingYaml],
  );
  const liveRaw = useMemo(
    () => (workingYaml ? safeParseRawObject(workingYaml) : undefined),
    [workingYaml],
  );
  const yamlSyntaxError =
    workingYaml.trim().length > 0 && liveParsed && !liveParsed.manifest
      ? liveParsed.errors[0] || "Invalid campaign YAML."
      : "";

  const isTerminal =
    (campaign?.status ?? run.status) === "completed" ||
    (campaign?.status ?? run.status) === "closed";
  const grantAllowsEdit = grant ? canGrantEditRun(grant, runId, run.campaignId) : true;
  const grantAllowsJudge = grant ? canGrantEditJudge(grant, runId, run.campaignId) : true;
  const isReadOnly =
    isTerminal || (campaign ? !campaign.mutability.canEdit : false) || !grantAllowsEdit;
  const canEditJudge =
    !isReadOnly && (campaign ? campaign.mutability.canEditJudge : true) && grantAllowsJudge;
  const canClone = grantAllowsEdit;

  const diffInfo = useMemo<CampaignDiffClassification | null>(() => {
    if (!baseManifest || !liveParsed?.manifest || !campaign) return null;
    return classifyCampaignDiff(baseManifest, liveParsed.manifest, {
      attemptsCount: run.attemptsCount,
      hasCurrentEpochAttempts: campaign.mutability.hasCurrentEpochAttempts,
      hasChampion: Boolean(run.championAttemptId),
      ...(baseRaw ? { prevRaw: baseRaw } : {}),
      ...(liveRaw ? { nextRaw: liveRaw } : {}),
    });
  }, [
    baseManifest,
    liveParsed?.manifest,
    campaign,
    run.attemptsCount,
    run.championAttemptId,
    baseRaw,
    liveRaw,
  ]);

  const unifiedDiff = useMemo(() => {
    if (!campaign || workingYaml === campaign.yaml) return "";
    return buildUnifiedDiff(campaign.yaml, workingYaml, "thermite.yaml");
  }, [campaign, workingYaml]);

  const isDirty = Boolean(
    !isReadOnly &&
      campaign &&
      (diffInfo ? diffInfo.changed : workingYaml.trim() !== campaign.yaml.trim()),
  );
  const hasTier4Errors = Boolean(diffInfo && diffInfo.immutableFields.length > 0);
  const isTier3 = diffInfo?.tier === "judge";
  const needsJudgeConfirm = Boolean(
    isTier3 &&
      (diffInfo?.requiresJudgeConfirmation || campaign?.mutability.requiresJudgeConfirmation),
  );
  const hasRecoveryContext = Boolean(configError && run.status === "paused");

  const currentEditablePaths = useMemo(
    () => parseEditablePathsInput(editablePathsText),
    [editablePathsText],
  );
  const dynamicPathChips = useMemo(() => {
    if (!configError?.disallowedPaths.length) return [];
    return buildPathChipSuggestions(configError.disallowedPaths, currentEditablePaths);
  }, [configError?.disallowedPaths, currentEditablePaths]);

  const applyStructuredPatch = useCallback(
    (patch: CampaignManifestPatch, topLevelKeys: readonly string[]) => {
      const current = liveParsed?.manifest ?? workingManifest;
      if (!current) return;
      try {
        const nextManifest = applyCampaignManifestPatch(current, patch);
        const nextYaml = patchCampaignYamlTopLevel(workingYaml, topLevelKeys, nextManifest);
        setWorkingManifest(nextManifest);
        setWorkingYaml(nextYaml);
        setSaveErr("");
      } catch (e) {
        setSaveErr(Api.errMsg(e));
      }
    },
    [liveParsed?.manifest, workingManifest, workingYaml],
  );

  const handleEditablePathsChange = useCallback(
    (nextText: string) => {
      setEditablePathsText(nextText);
      const list = parseEditablePathsInput(nextText);
      applyStructuredPatch({ editable_paths: isAllEditablePaths(list) ? null : list }, [
        "editable_paths",
      ]);
    },
    [applyStructuredPatch],
  );

  const handleMetricsChange = useCallback(
    (key: "secondaryMetrics" | "tertiaryMetrics", next: MetricDraft[]) => {
      if (key === "secondaryMetrics") setSecDrafts(next);
      else setTerDrafts(next);
      const valid = next
        .filter((m) => m.metric.trim())
        .map((m) => ({
          metric: m.metric.trim(),
          direction: m.direction,
          ...(m.unit.trim() ? { unit: m.unit.trim() } : {}),
          ...(m.label.trim() ? { label: m.label.trim() } : {}),
        }));
      applyStructuredPatch({ [key]: valid.length ? valid : null }, [key]);
    },
    [applyStructuredPatch],
  );

  const handleGuardsChange = useCallback(
    (next: GuardDraft[]) => {
      setGuardDrafts(next);
      const valid = next
        .map((g) => ({ ...g, num: g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN }))
        .filter((g) => g.metric.trim() && Number.isFinite(g.num))
        .map((g) => ({
          metric: g.metric.trim(),
          op: g.op,
          value: g.num,
          ...(g.label.trim() ? { label: g.label.trim() } : {}),
        }));
      applyStructuredPatch({ guards: valid.length ? valid : null }, ["guards"]);
    },
    [applyStructuredPatch],
  );

  const handleGoalsChange = useCallback(
    (next: GoalRowDraft[]) => {
      setGoalDrafts(next);
      const valid = next
        .map(goalRowDraftToSpec)
        .filter((g): g is Api.BootstrapGoalSpec => g !== null);
      applyStructuredPatch({ goals: valid.length ? valid : null }, ["goals"]);
    },
    [applyStructuredPatch],
  );

  const handleLimitChange = useCallback(
    (field: keyof typeof limitsText, raw: string, parser: (s: string) => number | null) => {
      setLimitsText((prev) => ({ ...prev, [field]: raw }));
      applyStructuredPatch({ limits: { [field]: parser(raw) } }, ["limits"]);
    },
    [applyStructuredPatch],
  );

  const handleRuntimeChange = useCallback(
    (next: RuntimeDraft) => {
      const normalized = { ...next, bootstrap: false };
      setRuntimeDraft(normalized);
      const rtInput = runtimeDraftToInput(normalized, { allowBootstrap: false });
      applyStructuredPatch({ runtime: rtInput }, ["runtime"]);
    },
    [applyStructuredPatch],
  );

  const handleRevertImmutable = useCallback(() => {
    if (!baseManifest || !diffInfo?.immutableFields.length) return;
    const reverted = patchCampaignYamlTopLevel(workingYaml, diffInfo.immutableFields, baseManifest);
    const reparsed = parseCampaignYaml(reverted);
    if (reparsed.manifest) {
      hydrateFromManifest(reverted, reparsed.manifest);
    } else {
      setWorkingYaml(reverted);
    }
    setSaveErr("");
  }, [baseManifest, diffInfo?.immutableFields, hydrateFromManifest, workingYaml]);

  const handleCloneAsNew = useCallback(
    (yamlOverride?: string) => {
      const yamlToClone = yamlOverride ?? (workingYaml || campaign?.yaml || "");
      if (!yamlToClone) return;
      saveCloneCampaignDraft(
        buildCloneCampaignPayload(yamlToClone, {
          sourceName: campaign?.campaignName ?? run.campaignName,
          repoUrl: campaign?.repoUrl,
          sourceRunId: runId,
        }),
      );
      onOpenChange(false);
      if (onNavigate) onNavigate("#/campaigns/new");
      else window.location.hash = "#/campaigns/new";
    },
    [
      campaign?.campaignName,
      campaign?.repoUrl,
      campaign?.yaml,
      onNavigate,
      onOpenChange,
      run.campaignName,
      runId,
      workingYaml,
    ],
  );

  const copyYaml = useCallback((key: string, text: string) => {
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 2000);
    });
  }, []);

  const handleSwitchEditTab = (next: string) => {
    const target = next as EditTab;
    if (editTab === "yaml" && target === "structured") {
      if (yamlSyntaxError || !liveParsed?.manifest) {
        setSaveErr(
          yamlSyntaxError || "Fix YAML syntax errors before switching to Structured mode.",
        );
        return;
      }
      hydrateFromManifest(workingYaml, liveParsed.manifest);
    }
    setEditTab(target);
    setReviewStep(false);
  };

  const handleSheetOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isDirty && !saving) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(nextOpen);
  };

  const enterReviewStep = async () => {
    if (!campaign) return;
    setSaving(true);
    setSaveErr("");
    setConflictErr("");
    try {
      const preview = await client.call("runs.update_campaign", {
        runId,
        yaml: workingYaml,
        expectedRevision: campaign.revision,
        applyMode,
        dryRun: true,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setDryRunPreview(preview);
      setConfirmJudgeBreak(false);
      setReviewStep(true);
    } catch (e) {
      if (isThermiteError(e) && e.code === "CONFLICT") {
        setConflictErr(e.message);
      } else {
        setSaveErr(Api.errMsg(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const commitSave = async (opts?: { resume?: boolean; resolveBlockingNeeds?: boolean }) => {
    if (!campaign) return;
    setSaving(true);
    setSaveErr("");
    setConflictErr("");
    try {
      const res = await client.call("runs.update_campaign", {
        runId,
        yaml: workingYaml,
        expectedRevision: campaign.revision,
        applyMode,
        ...(needsJudgeConfirm ? { confirmComparabilityBreak: true } : {}),
        ...(isTier3 && calibrateAA ? { calibrateAA: true } : {}),
        ...(opts?.resume ? { resume: true } : {}),
        ...(opts?.resolveBlockingNeeds ? { resolveBlockingNeeds: true } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      onSaved(res, applyMode);
      onOpenChange(false);
    } catch (e) {
      if (isThermiteError(e) && e.code === "CONFLICT") {
        setConflictErr(e.message);
      } else {
        setSaveErr(Api.errMsg(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const revisionSnapshots = useMemo(
    () => buildRevisionSnapshots(events, campaign?.revision ?? 0, campaign?.yaml ?? ""),
    [events, campaign?.revision, campaign?.yaml],
  );
  const revisionsNewestFirst = useMemo(
    () => [...(campaign?.revisions ?? [])].sort((a, b) => b.revision - a.revision),
    [campaign?.revisions],
  );

  const deviceOptions = useMemo(() => {
    const map = new Map<string, string>(STANDARD_DEVICE_POOLS.map((p) => [p.id, p.label]));
    for (const m of machines) {
      for (const d of m.devices) {
        const k = d.kind === "mps" || d.kind === "mlx" ? "metal" : d.kind;
        if (!map.has(k)) map.set(k, k);
      }
    }
    if (workingManifest?.device && !map.has(workingManifest.device)) {
      map.set(workingManifest.device, workingManifest.device);
    }
    return [...map.entries()].map(([value, label]) => ({ value, label: `${value} — ${label}` }));
  }, [machines, workingManifest?.device]);

  const activeManifest = liveParsed?.manifest ?? workingManifest ?? baseManifest;
  const activeMode = activeManifest?.mode ?? campaign?.mode ?? run.mode;
  const modeReqs =
    campaign?.modeRequirements ??
    run.modeRequirements ??
    Api.resolveModeRuntimeRequirements(activeMode);
  const matchedArtifacts = useMemo(() => {
    if (!activeManifest || modeReqs.devicePolicy === "none") return [];
    const online = machines.filter((m) => m.status === "online");
    const matched = online.filter((m) => Api.machineMatchesDevicePool(m, activeManifest.device));
    return (matched.length > 0 ? matched : online).flatMap((m) => m.artifacts ?? []);
  }, [activeManifest, machines, modeReqs.devicePolicy]);
  const activeEpoch = campaign?.judgeEpoch ?? run.judgeEpoch ?? 1;
  const activeRev = campaign?.revision ?? run.campaignRevision ?? 0;
  const hasAnyLimits = Boolean(
    limitsText.timeoutMs ||
      limitsText.memoryMb ||
      limitsText.maxTurns ||
      limitsText.maxAttempts ||
      limitsText.maxDurationMs ||
      limitsText.maxSpendUsd,
  );
  const casesCount = activeManifest?.cases ? Object.keys(activeManifest.cases).length : 0;
  const campaignReadableKbCollections = useMemo(
    () => filterCampaignReadableCollections(kbCollections),
    [kbCollections],
  );
  const privateKbCollectionIds = useMemo(
    () => new Set(kbCollections.filter((c) => c.kind === "private").map((c) => c.collectionId)),
    [kbCollections],
  );

  const renderHistoryList = (allowLoad: boolean) => {
    if (!revisionsNewestFirst.length) {
      return (
        <M.Nothing>
          No revisions recorded yet — this run is using its initial campaign snapshot (rev{" "}
          {activeRev}
          ).
        </M.Nothing>
      );
    }
    return (
      <M.HairlineList>
        {revisionsNewestFirst.map((rev) => {
          const isExpanded = expandedRev === rev.revision;
          const snap = revisionSnapshots.get(rev.revision);
          const revDiff =
            snap && snap.prevYaml !== undefined
              ? buildUnifiedDiff(snap.prevYaml, snap.yaml, "thermite.yaml")
              : "";
          return (
            <div key={`${rev.revision}-${rev.yamlSha256}`} className="flex flex-col">
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => setExpandedRev(isExpanded ? null : rev.revision)}
                className="flex w-full cursor-pointer items-start gap-2 px-2.5 py-2.5 text-left text-xs transition-colors hover:bg-muted/50"
              >
                {isExpanded ? (
                  <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-quiet" />
                ) : (
                  <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-quiet" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="font-mono text-foreground tabular-nums">
                      rev {rev.revision}
                    </strong>
                    <span className="font-mono text-[11px] text-quiet tabular-nums">
                      Epoch {rev.judgeEpoch}
                    </span>
                    <M.Status tone={tierTone(rev.tier)}>{tierLabel(rev.tier)}</M.Status>
                    <span className="ml-auto font-mono text-[11px] text-quiet">
                      {Api.formatRelativeAge(rev.at)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-soft">
                    <span>{rev.actor.principalId}</span>
                    {rev.changedFields.length > 0 && (
                      <>
                        <span>·</span>
                        <span className="truncate">{rev.changedFields.join(", ")}</span>
                      </>
                    )}
                  </div>
                  {rev.reason && <p className="mt-1 text-xs text-soft">{rev.reason}</p>}
                </div>
              </button>
              {isExpanded && (
                <div className="flex flex-col gap-2 border-t bg-sidebar/40 px-3 py-2.5">
                  {revDiff ? (
                    <M.DiffView
                      title={`rev ${rev.revision} · thermite.yaml`}
                      diff={revDiff}
                      maxHeight="max-h-[260px]"
                    />
                  ) : snap?.yaml ? (
                    <pre className="m-0 max-h-[220px] overflow-auto rounded-md border bg-background p-2.5 font-mono text-[11px] text-foreground">
                      {snap.yaml}
                    </pre>
                  ) : (
                    <p className="text-xs text-quiet">
                      YAML snapshot diff is not cached in the recent event window (sha256:{" "}
                      <span className="font-mono">{rev.yamlSha256.slice(0, 12)}</span>).
                    </p>
                  )}
                  {allowLoad && snap?.yaml && rev.revision !== activeRev && (
                    <div className="flex justify-end">
                      <M.Act
                        type="button"
                        icon={RotateCcwIcon}
                        onClick={() => {
                          const parsed = parseCampaignYaml(snap.yaml);
                          if (parsed.manifest) {
                            hydrateFromManifest(snap.yaml, parsed.manifest);
                          } else {
                            setWorkingYaml(snap.yaml);
                          }
                          setEditTab("structured");
                          setReviewStep(false);
                        }}
                        className="h-7 px-2.5 text-xs"
                      >
                        Load into editor
                      </M.Act>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </M.HairlineList>
    );
  };

  return (
    <>
      <P.Sheet open={open} onOpenChange={handleSheetOpenChange}>
        <P.SheetContent
          side="right"
          showCloseButton={false}
          data-testid="run-config-sheet"
          className="flex h-dvh flex-col gap-0 border-l border-border bg-background p-0 data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[700px] data-[side=right]:sm:max-w-[740px]"
        >
          {/* Sticky Header */}
          <div className="flex flex-none items-start justify-between gap-3 border-b bg-background px-4 py-3 sm:px-5">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <P.SheetTitle className="text-[15px] font-semibold tracking-tight text-foreground">
                  {reviewStep ? "Review & confirm" : "Config"}
                </P.SheetTitle>
                <span className="font-mono text-xs text-quiet tabular-nums">
                  rev {activeRev} · Epoch {activeEpoch}
                </span>
                <M.Status tone={Api.runTone(campaign?.status ?? run.status)}>
                  {campaign?.status ?? run.status}
                </M.Status>
                {pendingConfigRev && (
                  <P.Badge
                    variant="outline"
                    data-testid="config-sheet-queued-label"
                    title={`Config revision ${pendingConfigRev.revision} is queued and will apply after the current attempt finishes on rev ${pendingConfigRev.activeRevision}`}
                    className="border-working-edge bg-working-tint font-mono text-[10.5px] text-working tabular-nums"
                  >
                    Queued rev {pendingConfigRev.revision}
                  </P.Badge>
                )}
                {isReadOnly && (
                  <P.Badge variant="outline" className="font-mono text-[10.5px]">
                    Read-only
                  </P.Badge>
                )}
              </div>
              <P.SheetDescription className="mt-0.5 truncate text-xs text-quiet">
                {campaign?.campaignName ?? run.campaignName ?? runId} · {formatRunMode(activeMode)}
              </P.SheetDescription>
            </div>
            <button
              type="button"
              onClick={() => handleSheetOpenChange(false)}
              aria-label="Close config drawer"
              className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-sm text-quiet outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon className="size-4" aria-hidden="true" />
            </button>
          </div>

          {/* Pinned Recovery Error Context */}
          {configError && !reviewStep && (
            <M.Callout
              tone="wrong"
              className="flex-none rounded-none border-x-0 border-t-0 px-4 py-2.5 sm:px-5"
            >
              <span className="text-xs text-wrong">
                <strong className="font-semibold">Paused ({configError.code}):</strong>{" "}
                {configError.summary}
              </span>
            </M.Callout>
          )}

          {/* Stale Revision 409 Banner */}
          {conflictErr && (
            <div className="flex-none border-b px-4 py-2.5 sm:px-5">
              <M.Wrong said={conflictErr}>
                <M.Act
                  type="button"
                  look="main"
                  icon={RefreshCwIcon}
                  data-testid="config-reload-latest-btn"
                  onClick={() => void loadCampaign()}
                  className="h-7 px-2.5 text-xs"
                >
                  Reload latest
                </M.Act>
              </M.Wrong>
            </div>
          )}

          {/* Subbar Tabs */}
          {!loading && !loadErr && campaign && !reviewStep && (
            <div className="flex flex-none items-center justify-between gap-2 border-b bg-background px-4 sm:px-5 [&_[role=tab]]:h-auto [&_[role=tab]]:min-h-[38px] [&_[role=tab]]:text-xs [&_[role=tablist]]:border-b-0">
              {isReadOnly ? (
                <M.Tabs
                  bare
                  label="Read-only config views"
                  tabs={[
                    { id: "overview", label: "Overview" },
                    { id: "yaml", label: "YAML" },
                    {
                      id: "history",
                      label: "History",
                      ...(revisionsNewestFirst.length > 0
                        ? { count: revisionsNewestFirst.length }
                        : {}),
                    },
                  ]}
                  chosen={readOnlyTab}
                  onChoose={(t) => setReadOnlyTab(t as ReadOnlyTab)}
                />
              ) : (
                <M.Tabs
                  bare
                  label="Config editor views"
                  tabs={[
                    { id: "structured", label: "Structured" },
                    { id: "yaml", label: "Raw YAML" },
                    {
                      id: "history",
                      label: "History",
                      ...(revisionsNewestFirst.length > 0
                        ? { count: revisionsNewestFirst.length }
                        : {}),
                    },
                  ]}
                  chosen={editTab}
                  onChoose={handleSwitchEditTab}
                />
              )}
              {campaign.source === "campaign_template" && (
                <span className="hidden font-mono text-[11px] text-quiet sm:inline">
                  template fallback
                </span>
              )}
            </div>
          )}

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
            {loading && <M.Loading what="Loading run configuration" />}
            {loadErr && <M.Failure said={loadErr} again={() => void loadCampaign()} />}

            {!loading && !loadErr && campaign && isReadOnly && (
              <div className="flex flex-col gap-4">
                {campaign.mutability.blockedReason && (
                  <M.Callout tone="neutral" className="px-3.5 py-2.5">
                    <span className="text-xs">{campaign.mutability.blockedReason}</span>
                  </M.Callout>
                )}

                {readOnlyTab === "overview" && (
                  <div className="flex flex-col gap-5">
                    <section className="rounded-md border bg-card p-4">
                      <h3 className="mb-3 text-xs font-semibold text-foreground">
                        Effective manifest
                      </h3>
                      <M.Facts
                        facts={[
                          {
                            label: "Run ID",
                            value: <M.CopyId id={campaign.runId} label="run ID" />,
                          },
                          {
                            label: "Campaign ID",
                            value: <M.CopyId id={campaign.campaignId} label="campaign ID" />,
                          },
                          { label: "Mode", value: formatRunMode(campaign.mode) },
                          { label: "Revision", value: <M.Mono>rev {campaign.revision}</M.Mono> },
                          {
                            label: "Judge epoch",
                            value: <M.Mono>Epoch {campaign.judgeEpoch}</M.Mono>,
                          },
                          {
                            label: "Repo",
                            value: campaign.repoUrl ? (
                              <M.Mono>{campaign.repoUrl}</M.Mono>
                            ) : (
                              "Bundled sample"
                            ),
                          },
                          ...(activeManifest
                            ? [
                                {
                                  label: "Device pool",
                                  value: <M.Mono>{activeManifest.device}</M.Mono>,
                                },
                                ...(activeManifest.runtime?.image ||
                                activeManifest.runtime?.dockerfile ||
                                activeManifest.runtime?.dockerfileInline ||
                                campaign.runtimeImageDigest
                                  ? [
                                      {
                                        label: "Runtime",
                                        value: (
                                          <M.Mono>
                                            {activeManifest.runtime?.image ??
                                              activeManifest.runtime?.dockerfile ??
                                              (activeManifest.runtime?.dockerfileInline
                                                ? "inline Dockerfile"
                                                : "default")}
                                            {campaign.runtimeImageDigest
                                              ? ` (${campaign.runtimeImageDigest.slice(0, 16)}…)`
                                              : ""}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                                {
                                  label: "Editable paths",
                                  value: (
                                    <M.Mono>
                                      {isAllEditablePaths(activeManifest.editable_paths)
                                        ? "** (all files)"
                                        : activeManifest.editable_paths.join(", ")}
                                    </M.Mono>
                                  ),
                                },
                                ...(activeManifest.build
                                  ? [
                                      {
                                        label: "Build",
                                        value: <M.Mono>{activeManifest.build}</M.Mono>,
                                      },
                                    ]
                                  : []),
                                ...(activeManifest.run
                                  ? [{ label: "Run", value: <M.Mono>{activeManifest.run}</M.Mono> }]
                                  : []),
                                ...(activeManifest.check
                                  ? [
                                      {
                                        label: "Check",
                                        value: <M.Mono>{activeManifest.check}</M.Mono>,
                                      },
                                    ]
                                  : []),
                                {
                                  label: "Git sync",
                                  value: (
                                    <M.Mono>
                                      {activeManifest.git.onChampion}
                                      {activeManifest.git.branch
                                        ? ` · ${activeManifest.git.branch}`
                                        : ""}
                                    </M.Mono>
                                  ),
                                },
                                ...(activeManifest.teacherIntervalMs !== undefined
                                  ? [
                                      {
                                        label: "Teacher cadence",
                                        value: (
                                          <M.Mono>
                                            {MP.formatTeacherInterval(
                                              activeManifest.teacherIntervalMs,
                                            )}
                                          </M.Mono>
                                        ),
                                      },
                                    ]
                                  : []),
                              ]
                            : []),
                        ]}
                      />
                    </section>

                    {campaign.epochBaseline && (
                      <section className="rounded-md border bg-card p-4">
                        <h3 className="mb-3 text-xs font-semibold text-foreground">
                          Epoch {campaign.epochBaseline.judgeEpoch} baseline
                        </h3>
                        <M.Facts
                          facts={[
                            {
                              label: "Status",
                              value: (
                                <M.Status
                                  tone={
                                    campaign.epochBaseline.status === "measured"
                                      ? "good"
                                      : campaign.epochBaseline.status === "failed"
                                        ? "wrong"
                                        : "working"
                                  }
                                >
                                  {campaign.epochBaseline.status}
                                </M.Status>
                              ),
                            },
                            {
                              label: "Base commit",
                              value: (
                                <M.CopyId
                                  id={campaign.epochBaseline.baseCommitRef}
                                  label="baseline commit"
                                />
                              ),
                            },
                            ...(campaign.epochBaseline.primary !== undefined
                              ? [
                                  {
                                    label: "Baseline primary",
                                    value: <M.Mono>{campaign.epochBaseline.primary}</M.Mono>,
                                  },
                                ]
                              : []),
                            ...(campaign.epochBaseline.noiseFloor !== undefined
                              ? [
                                  {
                                    label: "A/A noise floor",
                                    value: (
                                      <M.Mono>
                                        {(campaign.epochBaseline.noiseFloor * 100).toFixed(2)}%
                                      </M.Mono>
                                    ),
                                  },
                                ]
                              : []),
                            ...(campaign.epochBaseline.detail
                              ? [{ label: "Detail", value: campaign.epochBaseline.detail }]
                              : []),
                          ]}
                        />
                      </section>
                    )}
                  </div>
                )}

                {readOnlyTab === "yaml" && (
                  <div className="overflow-hidden rounded-md border bg-card">
                    <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        thermite.yaml
                      </span>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => copyYaml("ro-yaml", campaign.yaml)}
                        className="h-6 gap-1.5 px-2 text-xs"
                      >
                        {copiedKey === "ro-yaml" ? (
                          <>
                            <CheckIcon className="size-3 text-good" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3" aria-hidden="true" />
                            Copy YAML
                          </>
                        )}
                      </P.Button>
                    </div>
                    <pre className="m-0 overflow-x-auto bg-sidebar/40 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {campaign.yaml}
                    </pre>
                  </div>
                )}

                {readOnlyTab === "history" && renderHistoryList(false)}
              </div>
            )}

            {/* Writable Mode: Tier 3 Review & Confirm Step */}
            {!loading && !loadErr && campaign && !isReadOnly && reviewStep && (
              <div className="flex flex-col gap-4" data-testid="config-review-step">
                <div className="flex items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    icon={ArrowLeftIcon}
                    disabled={saving}
                    onClick={() => setReviewStep(false)}
                    className="h-7 px-2.5 text-xs"
                  >
                    Back to editing
                  </M.Act>
                  <M.Status tone="working">
                    Epoch {activeEpoch} → Epoch {activeEpoch + 1}
                  </M.Status>
                </div>

                <M.Callout
                  tone="info"
                  eyebrow={`Judge contract change · Epoch ${activeEpoch} → ${activeEpoch + 1}`}
                  title={`Starts Judge Epoch ${activeEpoch + 1} and re-baselines the current champion`}
                >
                  Editing evaluation contract fields breaks numerical comparability with Epoch{" "}
                  {activeEpoch}. Control will re-materialize a read-only judge snapshot outside
                  worker worktrees, carry forward the current champion commit for re-baselining
                  before any worker turns run, and keep all Epoch {activeEpoch} attempts immutably
                  preserved.
                </M.Callout>

                {(dryRunPreview?.diff ?? diffInfo?.diff ?? []).length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">Changed fields</span>
                    <M.HairlineList>
                      {(dryRunPreview?.diff ?? diffInfo?.diff ?? []).map((item) => (
                        <div
                          key={item.field}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-mono font-semibold text-foreground">
                              {item.field}
                            </span>
                            <span className="ml-2 text-soft">{item.reason}</span>
                          </div>
                          <M.Status tone={tierTone(item.tier)}>{tierLabel(item.tier)}</M.Status>
                        </div>
                      ))}
                    </M.HairlineList>
                  </div>
                )}

                {(dryRunPreview?.warnings ?? []).length > 0 && (
                  <M.Callout tone="needs" eyebrow="Warnings" className="px-3 py-2.5">
                    <div className="flex flex-col gap-1 text-xs text-needs">
                      {(dryRunPreview?.warnings ?? []).map((w) => (
                        <div key={w}>{w}</div>
                      ))}
                    </div>
                  </M.Callout>
                )}

                {(dryRunPreview?.artifactSyncPreview?.length ?? 0) > 0 && (
                  <div className="flex flex-col gap-1.5" data-testid="config-artifact-sync-preview">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        Per-machine artifact resync plan (before Epoch {activeEpoch + 1} baseline)
                      </span>
                      <span className="font-mono text-[11px] text-quiet">prepare_artifacts</span>
                    </div>
                    <M.HairlineList>
                      {(dryRunPreview?.artifactSyncPreview ?? []).map((entry) => {
                        const hasMissing = entry.missingArtifacts.length > 0;
                        const willDownload = entry.downloadCount > 0;
                        const dlBytes = entry.downloadBytes ?? 0;
                        const tone: M.Tone = hasMissing
                          ? "wrong"
                          : willDownload
                            ? "working"
                            : "good";
                        const storageBadge =
                          entry.storageTarget === "runner_host"
                            ? "runner host"
                            : entry.storageTarget === "container_volume"
                              ? "container volume"
                              : undefined;
                        return (
                          <div
                            key={entry.machineId}
                            className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-semibold text-foreground">
                                  {entry.machineName || entry.machineId}
                                </span>
                                {storageBadge && (
                                  <span className="rounded-sm border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[10px] text-quiet">
                                    {storageBadge}
                                  </span>
                                )}
                              </div>
                              {hasMissing && (
                                <div className="mt-0.5 text-[11px] text-wrong">
                                  Missing: {entry.missingArtifacts.join(", ")}
                                </div>
                              )}
                            </div>
                            <M.Status tone={tone}>
                              {hasMissing
                                ? `${entry.missingArtifacts.length} missing`
                                : willDownload
                                  ? dlBytes > 0
                                    ? `will download ${Api.formatBytes(dlBytes)} (${entry.downloadCount})`
                                    : `will stage ${entry.downloadCount} ${entry.downloadCount === 1 ? "artifact" : "artifacts"}`
                                  : `cached (${entry.cachedCount} instant)`}
                            </M.Status>
                          </div>
                        );
                      })}
                    </M.HairlineList>
                  </div>
                )}

                <M.DiffView
                  title="thermite.yaml"
                  diff={dryRunPreview?.unifiedDiff || unifiedDiff}
                  maxHeight="max-h-[280px]"
                />

                {activeMode === "hill_climb" && (
                  <div className="flex items-start gap-2 rounded-md border bg-sidebar px-3 py-2.5 text-xs">
                    <P.Checkbox
                      id={`${id}-calibrate-aa`}
                      checked={calibrateAA}
                      disabled={saving}
                      onCheckedChange={(v) => setCalibrateAA(v === true)}
                      className="mt-0.5"
                    />
                    <label htmlFor={`${id}-calibrate-aa`} className="cursor-pointer select-none">
                      <span className="font-semibold text-foreground">
                        Run 3-block A/A calibration
                      </span>
                      <span className="block text-quiet">
                        Measures baseline noise floor and false-positive rate (default runs 1 paired
                        verification block).
                      </span>
                    </label>
                  </div>
                )}

                {run.status === "running" && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">Apply timing</span>
                    <M.Segmented
                      small
                      label="Apply timing"
                      options={APPLY_OPTS}
                      chosen={applyMode}
                      onChoose={setApplyMode}
                    />
                  </div>
                )}

                <div className="flex items-start gap-2 rounded-md border border-needs-edge bg-background px-3 py-2.5 text-xs">
                  <P.Checkbox
                    id={`${id}-confirm-judge`}
                    data-testid="config-confirm-checkbox"
                    checked={confirmJudgeBreak}
                    disabled={saving}
                    onCheckedChange={(v) => setConfirmJudgeBreak(v === true)}
                    className="mt-0.5"
                  />
                  <label
                    htmlFor={`${id}-confirm-judge`}
                    className="cursor-pointer font-medium text-foreground select-none"
                  >
                    I understand this starts Judge Epoch {activeEpoch + 1} and re-baselines the
                    current champion.
                  </label>
                </div>

                {saveErr && <M.Wrong said={saveErr} />}
              </div>
            )}

            {/* Writable Mode: Main Tabs */}
            {!loading && !loadErr && campaign && !isReadOnly && !reviewStep && (
              <div className="flex flex-col gap-5">
                {saveErr && <M.Wrong said={saveErr} />}

                {editTab === "structured" && activeManifest && (
                  <>
                    {/* 1. Scope & Paths (Tier 2 — expanded) */}
                    <section className="flex flex-col gap-3.5 rounded-md border bg-card p-4">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          1. Scope &amp; Paths
                        </h3>
                        <span className="font-mono text-[11px] text-quiet">
                          Tier 2 · preserves Epoch {activeEpoch}
                        </span>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-name`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Campaign display name
                        </label>
                        <M.TextInput
                          id={`${id}-name`}
                          value={activeManifest.name}
                          disabled={saving}
                          onChange={(e) => applyStructuredPatch({ name: e.target.value }, ["name"])}
                          className="max-w-none text-base sm:text-xs"
                        />
                      </div>

                      <EditablePathsField
                        id={`${id}-paths`}
                        inputRef={pathsInputRef}
                        value={editablePathsText}
                        disabled={saving}
                        onChange={handleEditablePathsChange}
                        suggestedChips={dynamicPathChips}
                        hint="Comma-separated globs workers may edit. Leave blank (or **) to allow edits anywhere in the repository."
                      />

                      {(activeMode === "hill_climb" || activeMode === "goal") && (
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor={`${id}-objective`}
                            className="text-xs font-semibold text-foreground"
                          >
                            Objective
                          </label>
                          <M.TextArea
                            id={`${id}-objective`}
                            rows={3}
                            value={activeManifest.objective ?? ""}
                            disabled={saving}
                            onChange={(e) =>
                              applyStructuredPatch(
                                { objective: e.target.value.trim() ? e.target.value : null },
                                ["objective"],
                              )
                            }
                            className="max-w-none text-base sm:text-xs"
                          />
                        </div>
                      )}

                      {activeMode === "hill_climb" && (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-mineff`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Min effect hurdle (score.minEffect)
                            </label>
                            <M.TextInput
                              id={`${id}-mineff`}
                              inputMode="decimal"
                              placeholder="0.01"
                              value={minEffectText}
                              disabled={saving}
                              onChange={(e) => {
                                setMinEffectText(e.target.value);
                                const v = parseOptionalNonNegNum(e.target.value);
                                if (v !== null) {
                                  applyStructuredPatch({ score: { minEffect: v } }, ["score"]);
                                }
                              }}
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-eqband`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Equivalence band (optional)
                            </label>
                            <M.TextInput
                              id={`${id}-eqband`}
                              inputMode="decimal"
                              placeholder="None"
                              value={eqBandText}
                              disabled={saving}
                              onChange={(e) => {
                                setEqBandText(e.target.value);
                                applyStructuredPatch(
                                  {
                                    score: {
                                      equivalenceBand: parseOptionalNonNegNum(e.target.value),
                                    },
                                  },
                                  ["score"],
                                );
                              }}
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-maxblocks`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Max AB/BA blocks
                            </label>
                            <M.Select
                              id={`${id}-maxblocks`}
                              data-testid="run-config-max-blocks"
                              value={maxBlocksVal}
                              disabled={saving}
                              onChange={(e) => {
                                const raw = e.target.value;
                                if (raw !== "4" && raw !== "6" && raw !== "8") return;
                                setMaxBlocksVal(raw);
                                applyStructuredPatch(
                                  {
                                    score: {
                                      maxBlocks: raw === "4" ? null : (Number(raw) as 6 | 8),
                                    },
                                  },
                                  ["score"],
                                );
                              }}
                              className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
                            >
                              <P.NativeSelectOption value="4">4 (default)</P.NativeSelectOption>
                              <P.NativeSelectOption value="6">6 (2 looks)</P.NativeSelectOption>
                              <P.NativeSelectOption value="8">8 (3 looks)</P.NativeSelectOption>
                            </M.Select>
                          </div>
                        </div>
                      )}

                      <M.Fold
                        title={
                          activeMode === "hill_climb"
                            ? "Observational metrics & knowledge scope"
                            : "Knowledge scope"
                        }
                      >
                        <div className="flex flex-col gap-4">
                          {activeMode === "hill_climb" && (
                            <>
                              <MetricSpecListEditor
                                title="Secondary metrics"
                                hint="Tiebreakers tracked alongside primary metric"
                                items={secDrafts}
                                disabled={saving}
                                addLabel="Add secondary"
                                onChange={(next) => handleMetricsChange("secondaryMetrics", next)}
                              />
                              <MetricSpecListEditor
                                title="Informational metrics"
                                hint="Additional diagnostic metrics"
                                items={terDrafts}
                                disabled={saving}
                                addLabel="Add informational"
                                onChange={(next) => handleMetricsChange("tertiaryMetrics", next)}
                              />
                              <P.Separator />
                            </>
                          )}
                          {campaignReadableKbCollections.length > 0 && (
                            <div className="flex flex-col gap-2">
                              <span className="text-xs font-semibold text-foreground">
                                Readable KB collections
                              </span>
                              <ReadableCollectionsPicker
                                idPrefix={`${id}-cfg`}
                                collections={campaignReadableKbCollections}
                                selectedIds={(
                                  activeManifest.knowledge?.readableCollections ?? []
                                ).filter((cid) => !privateKbCollectionIds.has(cid))}
                                disabled={saving}
                                showItemCount={false}
                                onToggle={(collectionId) => {
                                  const cur = (
                                    activeManifest.knowledge?.readableCollections ?? []
                                  ).filter((cid) => !privateKbCollectionIds.has(cid));
                                  const selected = cur.includes(collectionId);
                                  const next = selected
                                    ? cur.filter((c) => c !== collectionId)
                                    : [...cur, collectionId];
                                  applyStructuredPatch(
                                    {
                                      knowledge: {
                                        readableCollections: next.length ? next : null,
                                      },
                                    },
                                    ["knowledge"],
                                  );
                                }}
                              />
                            </div>
                          )}
                          <div className="flex items-center gap-2 text-xs text-soft">
                            <P.Checkbox
                              id={`${id}-kb-own`}
                              checked={Boolean(activeManifest.knowledge?.ownRunOnly)}
                              disabled={saving}
                              onCheckedChange={(v) =>
                                applyStructuredPatch({ knowledge: { ownRunOnly: v === true } }, [
                                  "knowledge",
                                ])
                              }
                            />
                            <label htmlFor={`${id}-kb-own`} className="cursor-pointer select-none">
                              Restrict KB search to this run only (ownRunOnly)
                            </label>
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-kb-brief`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Briefing note (optional)
                            </label>
                            <M.TextArea
                              id={`${id}-kb-brief`}
                              rows={2}
                              value={briefingText}
                              disabled={saving}
                              onChange={(e) => {
                                setBriefingText(e.target.value);
                                applyStructuredPatch(
                                  {
                                    knowledge: {
                                      briefingText: e.target.value.trim() ? e.target.value : null,
                                    },
                                  },
                                  ["knowledge"],
                                );
                              }}
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>
                        </div>
                      </M.Fold>
                    </section>

                    {/* 2. Commands, Score & Goals (Tier 3) */}
                    <section
                      ref={commandsSectionRef}
                      className="flex flex-col gap-3.5 rounded-md border bg-card p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          2. Commands, Score &amp; Goals
                        </h3>
                        <span
                          className={`font-mono text-[11px] ${
                            diffInfo?.judgeFields.length ? "font-semibold text-needs" : "text-quiet"
                          }`}
                        >
                          {(run.attemptsCount ?? 0) > 0
                            ? `Changes start Epoch ${activeEpoch + 1}`
                            : "Tier 3 · Judge contract"}
                        </span>
                      </div>

                      {!canEditJudge && (
                        <M.Callout tone="neutral" className="px-3 py-2">
                          <span className="text-xs">
                            Judge contract fields require{" "}
                            <span className="font-mono text-foreground">runs:edit_judge</span>{" "}
                            capability and are read-only for your current grant.
                          </span>
                        </M.Callout>
                      )}

                      {modeReqs.wallPolicy === "none" ? (
                        <div className="flex flex-col gap-3">
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-topic`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Research topic
                            </label>
                            <M.TextArea
                              id={`${id}-topic`}
                              rows={2}
                              value={activeManifest.topic ?? ""}
                              disabled={saving || !canEditJudge}
                              onChange={(e) =>
                                applyStructuredPatch(
                                  { topic: e.target.value.trim() ? e.target.value : null },
                                  ["topic"],
                                )
                              }
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-questions`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Questions (one per line)
                            </label>
                            <M.TextArea
                              id={`${id}-questions`}
                              rows={3}
                              value={questionsText}
                              disabled={saving || !canEditJudge}
                              onChange={(e) => {
                                setQuestionsText(e.target.value);
                                const qs = e.target.value
                                  .split(/\r?\n/)
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                applyStructuredPatch({ questions: qs.length ? qs : null }, [
                                  "questions",
                                ]);
                              }}
                              className="max-w-none text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-seeds`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Seed URLs (one per line)
                            </label>
                            <M.TextArea
                              id={`${id}-seeds`}
                              rows={3}
                              value={seedsText}
                              disabled={saving || !canEditJudge}
                              onChange={(e) => {
                                setSeedsText(e.target.value);
                                const ss = e.target.value
                                  .split(/\r?\n/)
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                applyStructuredPatch({ seeds: ss.length ? ss : null }, ["seeds"]);
                              }}
                              className="max-w-none font-mono text-base sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-rounds`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Max research rounds (optional)
                            </label>
                            <M.TextInput
                              id={`${id}-rounds`}
                              inputMode="numeric"
                              placeholder="No cap (unlimited)"
                              value={
                                activeManifest.maxRounds !== undefined
                                  ? String(activeManifest.maxRounds)
                                  : ""
                              }
                              disabled={saving}
                              onChange={(e) =>
                                applyStructuredPatch(
                                  { maxRounds: parseOptionalPosInt(e.target.value) },
                                  ["maxRounds"],
                                )
                              }
                              className="max-w-[220px] font-mono text-base sm:text-xs"
                            />
                          </div>
                        </div>
                      ) : (
                        <>
                          <CommandsAndScoreFields
                            idPrefix={`${id}-cmd`}
                            mode={activeMode}
                            build={activeManifest.build ?? ""}
                            run={activeManifest.run ?? ""}
                            check={activeManifest.check ?? ""}
                            metric={activeManifest.score.metric}
                            direction={activeManifest.score.direction}
                            showRun={activeMode === "hill_climb"}
                            showMetric={activeMode === "hill_climb"}
                            disabled={saving || !canEditJudge}
                            onChange={(patch) => {
                              const keys: string[] = [];
                              const out: Record<string, unknown> = {};
                              if (patch.build !== undefined) {
                                out.build = patch.build.trim() ? patch.build : null;
                                keys.push("build");
                              }
                              if (patch.run !== undefined) {
                                out.run = patch.run.trim() ? patch.run : null;
                                keys.push("run");
                              }
                              if (patch.check !== undefined) {
                                out.check = patch.check.trim() ? patch.check : null;
                                keys.push("check");
                              }
                              if (patch.metric !== undefined || patch.direction !== undefined) {
                                out.score = {
                                  ...(patch.metric?.trim() ? { metric: patch.metric.trim() } : {}),
                                  ...(patch.direction !== undefined
                                    ? { direction: patch.direction }
                                    : {}),
                                };
                                keys.push("score");
                              }
                              applyStructuredPatch(out as CampaignManifestPatch, keys);
                            }}
                          />

                          {activeMode === "goal" && (
                            <GoalListEditor
                              idPrefix={`${id}-g`}
                              items={goalDrafts}
                              disabled={saving || !canEditJudge}
                              onChange={handleGoalsChange}
                            />
                          )}

                          <GuardMetricListEditor
                            items={guardDrafts}
                            disabled={saving || !canEditJudge}
                            onChange={handleGuardsChange}
                          />

                          <div className="flex flex-col gap-1.5">
                            <label
                              htmlFor={`${id}-device`}
                              className="text-xs font-semibold text-foreground"
                            >
                              Target device pool
                            </label>
                            <M.Select
                              id={`${id}-device`}
                              value={activeManifest.device}
                              disabled={saving || !canEditJudge}
                              onChange={(e) =>
                                applyStructuredPatch({ device: e.target.value }, ["device"])
                              }
                              className="max-w-none [&_select]:text-base sm:[&_select]:text-xs"
                            >
                              {deviceOptions.map((o) => (
                                <P.NativeSelectOption key={o.value} value={o.value}>
                                  {o.label}
                                </P.NativeSelectOption>
                              ))}
                            </M.Select>
                          </div>

                          {modeReqs.supportsRuntimeConfig && (
                            <div
                              ref={runtimeSectionRef}
                              data-testid="config-runtime-section"
                              className="flex flex-col gap-3 border-t pt-3.5"
                            >
                              <RuntimeFields
                                idPrefix={`${id}-cfg-rt`}
                                value={runtimeDraft}
                                onChange={handleRuntimeChange}
                                disabled={saving || !canEditJudge}
                                allowBootstrapToggle={false}
                                availableArtifacts={matchedArtifacts}
                                testIdPrefix="cfg-rt"
                              />
                              {artifactSlots.length > 0 && (
                                <div
                                  className="flex flex-col gap-3"
                                  data-testid="config-runtime-artifacts-slot"
                                >
                                  {artifactSlots.map((slot) => (
                                    <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
                                      {slot.render({
                                        client,
                                        pluginId: slot.id,
                                        surface: "config",
                                        mode: activeMode,
                                        device: activeManifest.device,
                                        machines,
                                        runtime: runtimeDraftToSlotSpec(runtimeDraft),
                                        onRuntimeChange: (next) =>
                                          handleRuntimeChange(
                                            mergeRuntimeSlotIntoDraft(runtimeDraft, next),
                                          ),
                                        disabled: saving || !canEditJudge,
                                        canEditJudge,
                                        navigate: onNavigate,
                                      })}
                                    </PluginErrorBoundary>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {activeMode === "hill_climb" && casesCount > 0 && (
                            <M.Callout
                              tone="neutral"
                              className="px-3 py-2"
                              action={
                                <M.Act
                                  type="button"
                                  look="text"
                                  onClick={() => setEditTab("yaml")}
                                  className="h-auto text-xs"
                                >
                                  Edit cases in Raw YAML
                                </M.Act>
                              }
                            >
                              <span className="text-xs">
                                Preserving{" "}
                                <strong className="font-mono text-foreground">{casesCount}</strong>{" "}
                                evaluation {casesCount === 1 ? "case" : "cases"} (including hidden
                                cases).
                              </span>
                            </M.Callout>
                          )}
                        </>
                      )}
                    </section>

                    {/* 3. Limits, Budgets & Sync */}
                    <div ref={limitsSectionRef}>
                      <details
                        open={hasAnyLimits || initialFocusSection === "limits"}
                        className="group rounded-md border bg-card"
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-semibold text-foreground select-none hover:bg-muted/40">
                          <span>3. Limits, Budgets &amp; Git Sync</span>
                          <ChevronDownIcon
                            className="size-3.5 text-quiet transition-transform group-open:rotate-180"
                            aria-hidden="true"
                          />
                        </summary>
                        <div className="flex flex-col gap-4 border-t p-4">
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-to`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Per-job timeout (ms)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-to`}
                                inputMode="numeric"
                                placeholder="Host default"
                                value={limitsText.timeoutMs}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "timeoutMs",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-mem`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Memory limit (MB)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-mem`}
                                inputMode="numeric"
                                placeholder="Host default"
                                value={limitsText.memoryMb}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange("memoryMb", e.target.value, parseOptionalPosNum)
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-turns`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max turns
                              </label>
                              <M.TextInput
                                id={`${id}-lim-turns`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxTurns}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange("maxTurns", e.target.value, parseOptionalPosInt)
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-att`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max attempts
                              </label>
                              <M.TextInput
                                id={`${id}-lim-att`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxAttempts}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxAttempts",
                                    e.target.value,
                                    parseOptionalPosInt,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-dur`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max duration (ms)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-dur`}
                                inputMode="numeric"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxDurationMs}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxDurationMs",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-lim-usd`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Max spend (USD)
                              </label>
                              <M.TextInput
                                id={`${id}-lim-usd`}
                                inputMode="decimal"
                                placeholder="No cap (unlimited)"
                                value={limitsText.maxSpendUsd}
                                disabled={saving}
                                onChange={(e) =>
                                  handleLimitChange(
                                    "maxSpendUsd",
                                    e.target.value,
                                    parseOptionalPosNum,
                                  )
                                }
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                          </div>

                          <P.Separator />

                          <GitSyncFields
                            idPrefix={`${id}-git`}
                            mode={activeManifest.git.onChampion as GitSyncMode}
                            branch={activeManifest.git.branch ?? ""}
                            base={activeManifest.git.base ?? ""}
                            showBase
                            disabled={saving}
                            onModeChange={(onChampion) =>
                              applyStructuredPatch({ git: { onChampion } }, ["git"])
                            }
                            onBranchChange={(branch) =>
                              applyStructuredPatch(
                                { git: { branch: branch.trim() ? branch : null } },
                                ["git"],
                              )
                            }
                            onBaseChange={(base) =>
                              applyStructuredPatch({ git: { base: base.trim() ? base : null } }, [
                                "git",
                              ])
                            }
                          />

                          <div className="flex items-center justify-between gap-3 border-t pt-3">
                            <label
                              htmlFor={`${id}-live`}
                              className="cursor-pointer text-xs font-semibold text-foreground"
                            >
                              Live public stream (
                              <span className="font-mono font-normal">live</span>)
                            </label>
                            <P.Switch
                              id={`${id}-live`}
                              checked={activeManifest.live}
                              disabled={saving}
                              onCheckedChange={(live) => applyStructuredPatch({ live }, ["live"])}
                            />
                          </div>
                        </div>
                      </details>
                    </div>

                    {/* 4. Models & Compute */}
                    <M.Fold title="4. Models & Compute">
                      <div className="flex flex-col gap-4">
                        <MP.ModelPicker
                          compact
                          providers={providers.filter((p) => p.enabled)}
                          catalog={catalog}
                          value={
                            activeManifest.models ??
                            (activeManifest.model ? { default: activeManifest.model } : {})
                          }
                          teacherIntervalMs={activeManifest.teacherIntervalMs}
                          onTeacherIntervalMsChange={(nextMs) =>
                            applyStructuredPatch(
                              {
                                teacherIntervalMs:
                                  nextMs === Api.DEFAULT_TEACHER_INTERVAL_MS ? null : nextMs,
                              },
                              ["teacherIntervalMs"],
                            )
                          }
                          disabled={saving}
                          onChange={(nextModels) =>
                            applyStructuredPatch(
                              {
                                models: Object.keys(nextModels).length > 0 ? nextModels : null,
                              },
                              ["models", "model"],
                            )
                          }
                        />
                        <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/40 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <label
                              htmlFor={`${id}-cfg-teacher-interval`}
                              className="block text-xs font-semibold text-foreground"
                            >
                              Periodic Teacher cadence{" "}
                              <span className="font-mono text-[11px] font-normal text-quiet">
                                (teacherIntervalMs)
                              </span>
                            </label>
                            <p className="text-[11px] text-quiet">
                              Tier 1 runtime setting — updates cadence without resetting Epoch{" "}
                              {activeEpoch}.
                            </p>
                          </div>
                          <MP.TeacherCadenceSelect
                            id={`${id}-cfg-teacher-interval`}
                            testId="config-teacher-interval"
                            value={activeManifest.teacherIntervalMs}
                            disabled={saving}
                            onChange={(nextMs) =>
                              applyStructuredPatch(
                                {
                                  teacherIntervalMs:
                                    nextMs === Api.DEFAULT_TEACHER_INTERVAL_MS ? null : nextMs,
                                },
                                ["teacherIntervalMs"],
                              )
                            }
                            className="w-full shrink-0 sm:w-[200px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                          />
                        </div>
                        {modeReqs.devicePolicy !== "none" && (
                          <ResourceAllocationPicker
                            multiMachine
                            compact
                            autoAttachDefault={false}
                            targetDevice={activeManifest.device}
                            machines={machines}
                            runs={runsList}
                            value={activeManifest.resources ?? {}}
                            disabled={saving}
                            onChange={(nextRes) =>
                              applyStructuredPatch(
                                {
                                  resources: Object.keys(nextRes).length > 0 ? nextRes : null,
                                },
                                ["resources"],
                              )
                            }
                          />
                        )}
                      </div>
                    </M.Fold>

                    {/* 5. Immutable Identity */}
                    <section className="flex flex-col gap-3 rounded-md border bg-sidebar/50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          5. Immutable Identity
                        </h3>
                        <M.Act
                          type="button"
                          icon={GitForkIcon}
                          data-testid="config-clone-btn"
                          onClick={() => handleCloneAsNew()}
                          className="h-7 px-2.5 text-xs"
                        >
                          Clone as new run
                        </M.Act>
                      </div>
                      <M.Facts
                        facts={[
                          { label: "Mode", value: formatRunMode(campaign.mode) },
                          {
                            label: "Repo",
                            value: campaign.repoUrl ? (
                              <M.Mono>{campaign.repoUrl}</M.Mono>
                            ) : (
                              "Bundled sample"
                            ),
                          },
                          {
                            label: "Campaign ID",
                            value: <M.CopyId id={campaign.campaignId} label="campaign ID" />,
                          },
                          {
                            label: "Run ID",
                            value: <M.CopyId id={campaign.runId} label="run ID" />,
                          },
                        ]}
                      />
                    </section>
                  </>
                )}

                {editTab === "yaml" && (
                  <div className="flex flex-col gap-3">
                    {yamlSyntaxError && <M.Wrong said={yamlSyntaxError} />}
                    {hasTier4Errors && diffInfo && (
                      <M.Wrong
                        said={`Immutable identity field(s) cannot be edited in place: ${diffInfo.immutableFields.join(", ")}.`}
                      >
                        <M.Act
                          type="button"
                          data-testid="config-revert-immutable-btn"
                          onClick={handleRevertImmutable}
                          className="h-7 px-2.5 text-xs"
                        >
                          Revert immutable fields
                        </M.Act>
                        <M.Act
                          type="button"
                          look="main"
                          icon={GitForkIcon}
                          onClick={() => handleCloneAsNew(workingYaml)}
                          className="h-7 px-2.5 text-xs"
                        >
                          Clone as new run with this YAML
                        </M.Act>
                      </M.Wrong>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`${id}-raw-yaml`}
                        className="font-mono text-xs font-semibold text-foreground"
                      >
                        thermite.yaml
                      </label>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => copyYaml("raw-yaml", workingYaml)}
                        className="h-6 gap-1.5 px-2 text-xs"
                      >
                        {copiedKey === "raw-yaml" ? (
                          <>
                            <CheckIcon className="size-3 text-good" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3" aria-hidden="true" />
                            Copy YAML
                          </>
                        )}
                      </P.Button>
                    </div>
                    <M.TextArea
                      id={`${id}-raw-yaml`}
                      data-testid="config-raw-yaml-textarea"
                      rows={20}
                      value={workingYaml}
                      disabled={saving}
                      onChange={(e) => {
                        setWorkingYaml(e.target.value);
                        setSaveErr("");
                      }}
                      className="max-w-none font-mono text-base leading-relaxed sm:text-xs"
                    />
                  </div>
                )}

                {editTab === "history" && renderHistoryList(true)}

                {showInlineDiff && unifiedDiff && editTab !== "history" && (
                  <M.DiffView
                    title="Pending diff · thermite.yaml"
                    diff={unifiedDiff}
                    maxHeight="max-h-[240px]"
                  />
                )}
              </div>
            )}
          </div>

          {/* Sticky Footer */}
          {!loading && !loadErr && campaign && (
            <div className="flex flex-none flex-col gap-2.5 border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
              {isReadOnly ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    icon={copiedKey === "foot-yaml" ? CheckIcon : CopyIcon}
                    onClick={() => copyYaml("foot-yaml", campaign.yaml)}
                    className="h-8 px-3 text-xs"
                  >
                    {copiedKey === "foot-yaml" ? "Copied YAML" : "Copy YAML"}
                  </M.Act>
                  <div className="flex items-center gap-2">
                    {canClone && (
                      <M.Act
                        type="button"
                        look="main"
                        icon={GitForkIcon}
                        data-testid="config-clone-btn"
                        onClick={() => handleCloneAsNew(campaign.yaml)}
                        className="h-8 px-3 text-xs"
                      >
                        Clone as new run
                      </M.Act>
                    )}
                    <M.Act
                      type="button"
                      onClick={() => onOpenChange(false)}
                      className="h-8 px-3 text-xs"
                    >
                      Close
                    </M.Act>
                  </div>
                </div>
              ) : reviewStep ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <M.Act
                    type="button"
                    disabled={saving}
                    onClick={() => setReviewStep(false)}
                    className="h-8 px-3 text-xs"
                  >
                    Back
                  </M.Act>
                  <M.Act
                    type="button"
                    look="main"
                    data-testid="config-apply-rebaseline-btn"
                    disabled={
                      saving || !confirmJudgeBreak || hasTier4Errors || Boolean(yamlSyntaxError)
                    }
                    onClick={() =>
                      void commitSave(
                        hasRecoveryContext
                          ? { resume: true, resolveBlockingNeeds: true }
                          : undefined,
                      )
                    }
                    className="h-8 px-3.5 text-xs"
                  >
                    {saving ? "Applying..." : "Apply & re-baseline"}
                  </M.Act>
                </div>
              ) : (
                <>
                  {isDirty && diffInfo && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1.5 text-soft">
                        <M.Status tone={tierTone(diffInfo.tier)}>
                          {tierLabel(diffInfo.tier)}
                        </M.Status>
                        <span>
                          {diffInfo.changedFields.length}{" "}
                          {diffInfo.changedFields.length === 1 ? "field" : "fields"} changed
                        </span>
                      </span>
                      <div className="flex items-center gap-2">
                        {unifiedDiff && (
                          <button
                            type="button"
                            onClick={() => setShowInlineDiff((v) => !v)}
                            className="cursor-pointer font-medium text-brand-accent hover:underline"
                          >
                            {showInlineDiff ? "Hide diff" : "Review diff"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {isDirty && run.status === "running" && !needsJudgeConfirm && (
                    <M.Segmented
                      small
                      label="Apply timing"
                      options={APPLY_OPTS}
                      chosen={applyMode}
                      onChoose={setApplyMode}
                    />
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <M.TextInput
                      aria-label="Optional edit reason"
                      placeholder="Optional note for audit & revision history..."
                      value={reason}
                      disabled={saving}
                      onChange={(e) => setReason(e.target.value)}
                      className="h-8 min-w-[160px] flex-1 text-base sm:text-xs"
                    />

                    {needsJudgeConfirm ? (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-review-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          !canEditJudge
                        }
                        onClick={() => void enterReviewStep()}
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Checking..." : "Review & confirm"}
                      </M.Act>
                    ) : hasRecoveryContext ? (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-save-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          (isTier3 && !canEditJudge)
                        }
                        onClick={() =>
                          void commitSave({ resume: true, resolveBlockingNeeds: true })
                        }
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Saving..." : "Save & resume"}
                      </M.Act>
                    ) : (
                      <M.Act
                        type="button"
                        look="main"
                        data-testid="config-save-btn"
                        disabled={
                          saving ||
                          !isDirty ||
                          hasTier4Errors ||
                          Boolean(yamlSyntaxError) ||
                          (isTier3 && !canEditJudge)
                        }
                        onClick={() => void commitSave()}
                        className="h-8 px-3.5 text-xs"
                      >
                        {saving ? "Saving..." : "Save changes"}
                      </M.Act>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </P.SheetContent>
      </P.Sheet>

      <M.Confirm
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard unsaved configuration changes?"
        text="Your configuration edits have not been saved to this run yet. Discard them and close the drawer?"
        keep="Keep editing"
        lose="Discard changes"
        onLose={() => {
          setConfirmDiscard(false);
          onOpenChange(false);
        }}
      />
    </>
  );
}
