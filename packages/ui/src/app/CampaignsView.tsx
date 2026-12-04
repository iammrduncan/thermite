import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  buildStructuredYaml,
  EMPTY_KNOWLEDGE,
  GIT_SYNC_OPTIONS,
  type GoalDirection,
  GUARD_OPS,
  type GuardDraft,
  hasAnyModelConfig,
  INITIAL_DRAFT,
  isDefaultModel,
  type KnowledgeDraft,
  type MetricDraft,
  MODE_OPTIONS,
  nextRowKey,
  parseYamlToStructured,
  STANDARD_DEVICE_POOLS,
  type StructuredDraft,
  willDraftBootstrap,
} from "./campaign-draft.ts";
import * as MP from "./ModelPicker.tsx";
import {
  clampResourceAllocation,
  defaultMultiMachineAllocation,
  ResourceAllocationPicker,
} from "./ResourceAllocationPicker.tsx";
import { RunList, useAsync } from "./ui.tsx";

function buildDevicePoolOptions(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
) {
  const online = machines.filter((m) => m.status === "online");
  const kinds = new Map<string, string>(STANDARD_DEVICE_POOLS.map((p) => [p.id, p.label]));
  const addDeviceKind = (d: Api.DeviceInfo) => {
    const k = d.kind === "mps" || d.kind === "mlx" ? "metal" : d.kind;
    if (!kinds.has(k)) kinds.set(k, k);
  };
  for (const m of machines) for (const d of m.devices) addDeviceKind(d);
  for (const d of fallbackDevices ?? []) addDeviceKind(d);

  return [...kinds.entries()].map(([id, baseLabel]) => {
    const matches = online.flatMap((m) =>
      m.devices.filter((d) => Api.deviceMatchesPool(d, id)).map((d) => `${m.name} > ${d.name}`),
    );
    const label =
      matches.length > 0
        ? `${id} — ${matches.slice(0, 2).join(", ")}${matches.length > 2 ? ` +${matches.length - 2}` : ""}`
        : `${id} — ${baseLabel}`;
    return { value: id, label };
  });
}

function MetricSpecListEditor({
  title,
  hint,
  items,
  onChange,
  disabled,
  addLabel,
}: {
  title: string;
  hint: string;
  items: readonly MetricDraft[];
  onChange: (next: MetricDraft[]) => void;
  disabled?: boolean;
  addLabel: string;
}) {
  const update = (idx: number, patch: Partial<MetricDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () =>
    onChange([
      ...items,
      { key: nextRowKey("metric"), metric: "", direction: "min", unit: "", label: "" },
    ]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">{title}</span>
          <span className="ml-2 text-[11px] text-quiet">{hint}</span>
        </div>
        <P.Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={add}
          className="h-6 gap-1 px-2 text-xs text-brand-accent"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          {addLabel}
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col gap-2">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_110px_80px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`${title} metric key ${idx + 1}`}
                placeholder="metric_key"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-7.5 max-w-none font-mono text-xs"
              />
              <M.Select
                aria-label={`${title} direction ${idx + 1}`}
                value={item.direction}
                disabled={disabled}
                onChange={(e) => update(idx, { direction: e.target.value as GoalDirection })}
                className="max-w-none [&_select]:h-7.5 [&_select]:text-xs"
              >
                <P.NativeSelectOption value="min">Minimize</P.NativeSelectOption>
                <P.NativeSelectOption value="max">Maximize</P.NativeSelectOption>
              </M.Select>
              <M.TextInput
                aria-label={`${title} unit ${idx + 1}`}
                placeholder="unit"
                value={item.unit}
                disabled={disabled}
                onChange={(e) => update(idx, { unit: e.target.value })}
                className="h-7.5 max-w-none font-mono text-xs"
              />
              <M.TextInput
                aria-label={`${title} label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-7.5 max-w-none text-xs"
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove ${title} row ${idx + 1}`}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function GuardMetricListEditor({
  items,
  onChange,
  disabled,
}: {
  items: readonly GuardDraft[];
  onChange: (next: GuardDraft[]) => void;
  disabled?: boolean;
}) {
  const update = (idx: number, patch: Partial<GuardDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () =>
    onChange([...items, { key: nextRowKey("guard"), metric: "", op: "<=", value: "", label: "" }]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-foreground">Guard metrics</span>
          <span className="ml-2 text-[11px] text-quiet">
            Hard constraints that reject any attempt violating them
          </span>
        </div>
        <P.Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={disabled}
          onClick={add}
          className="h-6 gap-1 px-2 text-xs text-brand-accent"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          Add guard
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-col gap-2">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="grid grid-cols-1 items-center gap-2 rounded-md border bg-background p-2 sm:grid-cols-[minmax(0,1.2fr)_72px_96px_minmax(0,1fr)_28px]"
            >
              <M.TextInput
                aria-label={`Guard metric key ${idx + 1}`}
                placeholder="max_ram_mb"
                value={item.metric}
                disabled={disabled}
                onChange={(e) => update(idx, { metric: e.target.value })}
                className="h-7.5 max-w-none font-mono text-xs"
              />
              <M.Select
                aria-label={`Guard operator ${idx + 1}`}
                value={item.op}
                disabled={disabled}
                onChange={(e) => update(idx, { op: e.target.value as Api.GuardOp })}
                className="max-w-none [&_select]:h-7.5 [&_select]:font-mono [&_select]:text-xs"
              >
                {GUARD_OPS.map((op) => (
                  <P.NativeSelectOption key={op} value={op}>
                    {op}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <M.TextInput
                aria-label={`Guard threshold value ${idx + 1}`}
                inputMode="decimal"
                placeholder="e.g. 4096"
                value={item.value}
                disabled={disabled}
                onChange={(e) => update(idx, { value: e.target.value })}
                className="h-7.5 max-w-none font-mono text-xs"
              />
              <M.TextInput
                aria-label={`Guard label ${idx + 1}`}
                placeholder="Label (optional)"
                value={item.label}
                disabled={disabled}
                onChange={(e) => update(idx, { label: e.target.value })}
                className="h-7.5 max-w-none text-xs"
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove guard ${idx + 1}`}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function CampaignsView({
  client,
  onNavigate,
}: {
  client: ThermiteClient;
  onNavigate: (hash: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<StructuredDraft>(INITIAL_DRAFT);
  const [rawYamlMode, setRawYamlMode] = useState(false);
  const [rawYaml, setRawYaml] = useState("");
  const [dryRun, setDryRun] = useState<Api.DryRunOut | null>(null);
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState<"sample" | "dry" | "create" | null>(null);
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [allocation, setAllocation] = useState<Api.ResourceAllocation>({});
  const [modelConfig, setModelConfig] = useState<Api.RunModelConfig>({});
  const [knowledge, setKnowledge] = useState<KnowledgeDraft>(EMPTY_KNOWLEDGE);
  const [kbQuery, setKbQuery] = useState("");
  const [kbHits, setKbHits] = useState<readonly Api.KbHit[]>([]);
  const [kbSearching, setKbSearching] = useState(false);
  const [kbSearchDone, setKbSearchDone] = useState(false);
  const allocTouched = useRef(false);
  const modelTouched = useRef(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const runs = useAsync(async () => (await client.call("runs.list", {})).runs);
  const compute = useAsync(async () => {
    const [m, localHost, p, c, kbCols] = await Promise.all([
      client.call("machines.list", {}).catch(() => ({ machines: [] })),
      Api.getLocalHost().catch(() => null),
      Api.listProviders().catch(() => ({ providers: [] as Api.ProviderRecord[] })),
      Api.getProviderCatalog().catch(() => ({ providers: [] as Api.ProviderCatalogItem[] })),
      client
        .call("kb.collections_list", {})
        .catch(() => ({ collections: [] as Api.KbCollection[] })),
    ]);
    return {
      machines: m.machines,
      localHost,
      providers: p.providers,
      catalog: c.providers,
      collections: kbCols.collections,
    };
  });

  useEffect(() => {
    if (!compute.data || runs.loading) return;
    const { machines, localHost, providers: ps, catalog: cat } = compute.data;
    const [fallback, currentRuns] = [localHost?.host?.devices, runs.data ?? []];
    setAllocation((prev) =>
      allocTouched.current
        ? clampResourceAllocation(prev, machines, fallback, currentRuns, draft.device)
        : defaultMultiMachineAllocation(machines, draft.device, currentRuns),
    );
    if (!modelTouched.current) setModelConfig(MP.defaultRunModelConfig(ps, cat));
  }, [compute.data, runs.data, runs.loading, draft.device]);

  const onAllocationChange = (next: Api.ResourceAllocation) => {
    allocTouched.current = true;
    setAllocation(next);
    setDryRun(null);
  };
  const onModelChange = (next: Api.RunModelConfig) => {
    modelTouched.current = true;
    setModelConfig(next);
    setDryRun(null);
  };

  const patchDraft = (patch: Partial<StructuredDraft>) => {
    setDraft((p) => ({ ...p, ...patch }));
    if (patch.device !== undefined) {
      setDryRun(null);
    }
  };

  const [providers, catalog, kbCollections] = [
    compute.data?.providers ?? [],
    compute.data?.catalog,
    compute.data?.collections ?? [],
  ];

  const generatedYaml = useMemo(
    () => buildStructuredYaml(draft, allocation, modelConfig, providers, catalog, knowledge),
    [draft, allocation, modelConfig, providers, catalog, knowledge],
  );
  const activeYaml = rawYamlMode ? rawYaml : generatedYaml;

  const deviceOptions = useMemo(
    () =>
      buildDevicePoolOptions(compute.data?.machines ?? [], compute.data?.localHost?.host?.devices),
    [compute.data],
  );

  const machineNameById = useMemo(
    () => new Map((compute.data?.machines ?? []).map((m) => [m.machineId, m.name])),
    [compute.data],
  );

  const poolValidation = useMemo(
    () =>
      Api.validateComputePoolMatch({
        mode: draft.mode,
        device: draft.device,
        resources: allocation,
        machines: (compute.data?.machines ?? []).map((m) => ({
          machineId: m.machineId,
          name: m.name,
          status: m.status,
          wallPassed: m.wallPassed,
          devices: m.devices,
        })),
        runs: (runs.data ?? []).map((r) => ({
          runId: r.runId,
          status: r.status,
          resources: r.resources,
        })),
        requireAttachedMachine: draft.mode !== "research",
      }),
    [draft.mode, draft.device, allocation, compute.data?.machines, runs.data],
  );

  const poolValidationError =
    draft.mode !== "research" && !poolValidation.ok && !compute.loading
      ? (poolValidation.errors[0] ?? `Selected compute does not satisfy "${draft.device}" pool.`)
      : null;

  const isTeacherBootstrap = !rawYamlMode && willDraftBootstrap(draft);

  const toggleRawMode = () => {
    if (!rawYamlMode) {
      setRawYaml(generatedYaml);
      setRawYamlMode(true);
    } else {
      setDraft((prev) => parseYamlToStructured(rawYaml, prev));
      setRawYamlMode(false);
    }
  };

  const act = (mode: "sample" | "dry" | "create", fn: () => Promise<void>) => {
    setBusy(mode);
    setFormErr("");
    void fn()
      .catch((e) => setFormErr(Api.errMsg(e)))
      .finally(() => setBusy(null));
  };

  const onSample = () =>
    act("sample", async () => {
      const s = await Api.getMatmulSample();
      const parsed = parseYamlToStructured(
        s.yaml,
        { ...INITIAL_DRAFT, name: s.name, live: draft.live },
        { preserveLive: true },
      );
      parsed.name = parsed.name || s.name;
      setDraft(parsed);
      setRawYaml(
        buildStructuredYaml(parsed, allocation, modelConfig, providers, catalog, knowledge),
      );
      setDryRun(null);
    });

  const onDry = () =>
    act("dry", async () => {
      const attachedIds = Api.getMachineAllocations(allocation).map((m) => m.machineId);
      setDryRun(
        await client.call("campaigns.dry_run", {
          yaml: activeYaml,
          ...(attachedIds.length > 0 ? { machineIds: attachedIds } : {}),
        }),
      );
    });

  const onCopyYaml = () => {
    void M.copyText(activeYaml).then((ok) => {
      if (!ok) return;
      setCopiedYaml(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedYaml(false), 2000);
    });
  };

  const toggleReadableCollection = (collectionId: string) => {
    setKnowledge((prev) => {
      const exists = prev.readableCollectionIds.includes(collectionId);
      return {
        ...prev,
        readableCollectionIds: exists
          ? prev.readableCollectionIds.filter((c) => c !== collectionId)
          : [...prev.readableCollectionIds, collectionId],
      };
    });
  };

  const toggleBriefingItem = (itemIdNum: number) => {
    setKnowledge((prev) => {
      const exists = prev.briefingItemIds.includes(itemIdNum);
      return {
        ...prev,
        briefingItemIds: exists
          ? prev.briefingItemIds.filter((i) => i !== itemIdNum)
          : [...prev.briefingItemIds, itemIdNum],
      };
    });
  };

  const runKbSearch = () => {
    setKbSearching(true);
    void client
      .call("kb.search", {
        query: kbQuery.trim(),
        ...(knowledge.readableCollectionIds.length > 0
          ? { collectionIds: knowledge.readableCollectionIds }
          : {}),
        limit: 20,
      })
      .then(
        (res) => {
          setKbHits(res.hits);
          setKbSearchDone(true);
        },
        () => {
          setKbHits([]);
          setKbSearchDone(true);
        },
      )
      .finally(() => setKbSearching(false));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (draft.mode !== "research" && !poolValidation.ok) {
      setFormErr(poolValidation.errors[0] ?? "Attach matching compute before launching.");
      return;
    }
    act("create", async () => {
      const name = draft.name.trim();
      const repo = draft.repoUrl.trim();
      const readableIds = knowledge.readableCollectionIds;
      const cmp = await client.call("campaigns.create", {
        name,
        yaml: activeYaml,
        ...(repo ? { repoUrl: repo } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
      });
      const resources =
        draft.mode === "research"
          ? {}
          : Api.getMachineAllocations(allocation).length > 0
            ? allocation
            : defaultMultiMachineAllocation(
                compute.data?.machines ?? [],
                draft.device,
                runs.data ?? [],
              );
      const hasModels = hasAnyModelConfig(modelConfig);
      if (modelConfig.default?.providerId && modelConfig.default?.modelId) {
        MP.recordRecentModel(modelConfig.default.providerId, modelConfig.default.modelId);
      }
      const briefText = knowledge.briefingText.trim();
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        live: draft.live,
        ...(Object.keys(resources).length > 0 ? { resources } : {}),
        ...(hasModels && (!rawYamlMode || modelTouched.current) ? { models: modelConfig } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
        ...(knowledge.briefingItemIds.length > 0
          ? { briefingItemIds: knowledge.briefingItemIds }
          : {}),
        ...(briefText ? { briefingText: briefText } : {}),
      });
      window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
      onNavigate(`#/runs/${encodeURIComponent(run.runId)}`);
    });
  };

  const computeReady = draft.mode === "research" || (!compute.loading && poolValidation.ok);
  const canCreate =
    busy === null && Boolean(draft.name.trim() && activeYaml.trim()) && computeReady;
  const dryErrors = dryRun?.errors ?? [];
  const dryStatus: { tone: M.StatusTone; label: string } =
    busy === "dry"
      ? { tone: "working", label: "Checking..." }
      : !dryRun
        ? { tone: "none", label: "Not run" }
        : !dryRun.valid || dryErrors.length > 0
          ? { tone: "wrong", label: "Invalid" }
          : dryRun.modelCheck && !dryRun.modelCheck.ok
            ? { tone: "wrong", label: "Model error" }
            : dryRun.warnings.length === 0
              ? { tone: "good", label: "Verified" }
              : {
                  tone: "needs",
                  label: `${dryRun.warnings.length} warning${dryRun.warnings.length === 1 ? "" : "s"}`,
                };

  const gitSyncSection = (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-semibold text-foreground">
        Git auto-sync on promoted champion (
        <span className="font-mono font-normal text-quiet">git.onChampion</span>)
      </span>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {GIT_SYNC_OPTIONS.map((opt) => {
          const selected = draft.gitMode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={selected}
              onClick={() => patchDraft({ gitMode: opt.id })}
              className={
                selected
                  ? "flex flex-col gap-0.5 rounded-md border border-brand-accent bg-sidebar px-3 py-2 text-left outline-none ring-1 ring-brand-accent/25 focus-visible:ring-2 focus-visible:ring-ring"
                  : "flex flex-col gap-0.5 rounded-md border border-border bg-background px-3 py-2 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
              }
            >
              <span
                className={
                  selected
                    ? "text-[13px] font-semibold text-brand-accent"
                    : "text-[13px] font-semibold text-foreground"
                }
              >
                {opt.label}
              </span>
              <span className="text-[11.5px] text-quiet">{opt.sub}</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  const buildRunCheckMetricsFields = (
    <>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-build`} className="text-xs font-semibold text-foreground">
          Build command (optional)
        </label>
        <M.TextInput
          id={`${id}-build`}
          placeholder="npm run build"
          value={draft.build}
          onChange={(e) => patchDraft({ build: e.target.value })}
          className="max-w-none font-mono text-xs"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-run`} className="text-xs font-semibold text-foreground">
          Measure / run command
        </label>
        <M.TextInput
          id={`${id}-run`}
          placeholder="node bench.mjs --size {size} --out {out}/res.json"
          value={draft.run}
          onChange={(e) => patchDraft({ run: e.target.value })}
          className="max-w-none font-mono text-xs"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-check`} className="text-xs font-semibold text-foreground">
          Check / verifier script
        </label>
        <M.TextInput
          id={`${id}-check`}
          placeholder="node check.mjs {out}/res.json"
          value={draft.check}
          onChange={(e) => patchDraft({ check: e.target.value })}
          className="max-w-none font-mono text-xs"
        />
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-metric`} className="text-xs font-semibold text-foreground">
            Primary metric key
          </label>
          <M.TextInput
            id={`${id}-metric`}
            placeholder="time_ms or tok_s"
            value={draft.metric}
            onChange={(e) => patchDraft({ metric: e.target.value })}
            className="max-w-none font-mono text-xs"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-dir`} className="text-xs font-semibold text-foreground">
            Goal direction
          </label>
          <M.Select
            id={`${id}-dir`}
            value={draft.direction}
            onChange={(e) => patchDraft({ direction: e.target.value as GoalDirection })}
            className="max-w-none"
          >
            <P.NativeSelectOption value="min">Minimize (lower is better)</P.NativeSelectOption>
            <P.NativeSelectOption value="max">Maximize (higher is better)</P.NativeSelectOption>
          </M.Select>
        </div>
      </div>
    </>
  );

  const kbSelectedCount =
    knowledge.readableCollectionIds.length +
    knowledge.briefingItemIds.length +
    (knowledge.briefingText.trim() ? 1 : 0);

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="New campaign"
        meta="Configure objective, models, compute share, and knowledge"
        actions={
          <>
            <M.Act disabled={busy !== null} onClick={onSample}>
              {busy === "sample" ? "Loading sample..." : "Load matmul-cpu sample"}
            </M.Act>
            <M.Act look="plain" onClick={toggleRawMode}>
              {rawYamlMode ? "Structured form" : "Edit raw YAML"}
            </M.Act>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1160px] flex-col gap-7 px-5 py-6">
          <form
            onSubmit={onSubmit}
            className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]"
          >
            {/* Left main form card */}
            <div className="flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-foreground">Campaign mode</span>
                <M.Segmented
                  label="Campaign mode"
                  options={MODE_OPTIONS}
                  chosen={draft.mode}
                  onChoose={(mode) => {
                    patchDraft({ mode });
                    setDryRun(null);
                  }}
                />
              </div>

              {!rawYamlMode ? (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-name`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Campaign name
                      </label>
                      <M.TextInput
                        id={`${id}-name`}
                        required
                        placeholder="matmul-cpu"
                        value={draft.name}
                        onChange={(e) => patchDraft({ name: e.target.value })}
                        className="max-w-none"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-device`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Target device pool
                      </label>
                      <M.Select
                        id={`${id}-device`}
                        value={draft.device}
                        onChange={(e) => patchDraft({ device: e.target.value })}
                        className="max-w-none"
                      >
                        {deviceOptions.map((o) => (
                          <P.NativeSelectOption key={o.value} value={o.value}>
                            {o.label}
                          </P.NativeSelectOption>
                        ))}
                      </M.Select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor={`${id}-repo`} className="text-xs font-semibold text-foreground">
                      Repository URL (optional)
                    </label>
                    <M.TextInput
                      id={`${id}-repo`}
                      placeholder="https://github.com/org/repo"
                      value={draft.repoUrl}
                      onChange={(e) => patchDraft({ repoUrl: e.target.value })}
                      className="max-w-none font-mono text-xs"
                    />
                    <p className="text-xs text-quiet">
                      Leave empty to run against the bundled{" "}
                      <span className="font-mono">matmul-cpu</span> repository. Control snapshots
                      judge scripts outside worker workspaces.
                    </p>
                  </div>

                  {draft.mode === "hill_climb" || draft.mode === "goal" ? (
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-objective`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Objective
                      </label>
                      <M.TextArea
                        id={`${id}-objective`}
                        rows={4}
                        placeholder={
                          draft.mode === "goal"
                            ? "Describe the target outcomes and acceptance criteria in plain English (e.g. add FP16 support so the full test suite passes and inference reaches >= 120 tok/s). If Measure / run and Goal threshold are left blank, Teacher will inspect the repository and propose verifiable goals for your approval."
                            : "Describe what to optimize in plain English (e.g. reduce p99 latency of the inference kernel while keeping accuracy within 0.1%). If Measure / run is left blank, Teacher will inspect the repository and propose the build, benchmark, and check commands for your approval."
                        }
                        value={draft.objective}
                        onChange={(e) => patchDraft({ objective: e.target.value })}
                        className="max-w-none"
                      />
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-topic`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Research topic
                        </label>
                        <M.TextArea
                          id={`${id}-topic`}
                          rows={3}
                          placeholder="Investigate cache-oblivious matrix tiling strategies for modern CPUs"
                          value={draft.topic}
                          onChange={(e) => patchDraft({ topic: e.target.value })}
                          className="max-w-none"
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
                          placeholder="Which micro-kernel shapes minimize L1/L2 cache misses?"
                          value={draft.questions}
                          onChange={(e) => patchDraft({ questions: e.target.value })}
                          className="max-w-none"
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
                          placeholder="https://example.org/paper"
                          value={draft.seeds}
                          onChange={(e) => patchDraft({ seeds: e.target.value })}
                          className="max-w-none font-mono text-xs"
                        />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-raw-name`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Campaign name
                      </label>
                      <M.TextInput
                        id={`${id}-raw-name`}
                        required
                        placeholder="matmul-cpu"
                        value={draft.name}
                        onChange={(e) => patchDraft({ name: e.target.value })}
                        className="max-w-none"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-raw-repo`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Repository URL (optional)
                      </label>
                      <M.TextInput
                        id={`${id}-raw-repo`}
                        placeholder="https://github.com/org/repo"
                        value={draft.repoUrl}
                        onChange={(e) => patchDraft({ repoUrl: e.target.value })}
                        className="max-w-none font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={`${id}-raw-yaml`}
                      className="text-xs font-semibold text-foreground"
                    >
                      Raw campaign YAML
                    </label>
                    <M.TextArea
                      id={`${id}-raw-yaml`}
                      required
                      rows={14}
                      value={rawYaml}
                      onChange={(e) => setRawYaml(e.target.value)}
                      placeholder="name: matmul-cpu"
                      className="max-w-none font-mono text-xs leading-relaxed"
                    />
                  </div>
                </>
              )}

              <MP.ModelPicker
                providers={providers}
                catalog={catalog}
                value={modelConfig}
                onChange={onModelChange}
                disabled={busy !== null}
                statusLabel={
                  providers.some((p) => p.enabled)
                    ? isDefaultModel(modelConfig, providers, catalog)
                      ? "Workspace default"
                      : "Custom override"
                    : undefined
                }
              />

              {draft.mode === "research" ? (
                <div className="rounded-lg border border-border bg-sidebar px-4 py-3 text-xs text-soft">
                  Research campaigns execute directly on Control and do not require an attached
                  compute machine.
                </div>
              ) : (
                <ResourceAllocationPicker
                  multiMachine
                  targetDevice={draft.device}
                  machines={compute.data?.machines ?? []}
                  fallbackDevices={compute.data?.localHost?.host?.devices}
                  runs={runs.data ?? []}
                  value={allocation}
                  onChange={onAllocationChange}
                  disabled={busy !== null}
                  validationError={poolValidationError}
                />
              )}

              <M.Fold
                title={
                  kbSelectedCount > 0
                    ? `Knowledge & briefing (${kbSelectedCount})`
                    : "Knowledge & briefing"
                }
              >
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Readable collections
                    </span>
                    <p className="text-xs text-quiet">
                      Every campaign gets its own Knowledge Base collection automatically. Select
                      additional collections agents can search during this run.
                    </p>
                    {kbCollections.length === 0 ? (
                      <p className="text-xs text-quiet">
                        No existing collections yet — a campaign collection will be created on
                        launch.
                      </p>
                    ) : (
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {kbCollections.map((col) => {
                          const checked = knowledge.readableCollectionIds.includes(
                            col.collectionId,
                          );
                          const cbId = `${id}-kb-col-${col.collectionId}`;
                          return (
                            <div
                              key={col.collectionId}
                              className="flex items-center gap-2 rounded-md border bg-background px-2.5 py-2 text-xs hover:bg-muted/50"
                            >
                              <P.Checkbox
                                id={cbId}
                                checked={checked}
                                disabled={busy !== null}
                                onCheckedChange={() => toggleReadableCollection(col.collectionId)}
                              />
                              <label
                                htmlFor={cbId}
                                className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 select-none"
                              >
                                <span className="truncate font-medium text-foreground">
                                  {col.name}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] text-quiet tabular-nums">
                                  {col.itemCount ?? 0} {col.itemCount === 1 ? "item" : "items"}
                                </span>
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-2 border-t pt-3">
                    <span className="text-xs font-semibold text-foreground">
                      Pin briefing items (optional)
                    </span>
                    <div className="flex items-center gap-2">
                      <M.TextInput
                        aria-label="Search Knowledge Base items for briefing"
                        placeholder="Search prior findings, decisions, or docs..."
                        value={kbQuery}
                        disabled={busy !== null}
                        onChange={(e) => setKbQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            runKbSearch();
                          }
                        }}
                        className="h-8 max-w-none flex-1 text-xs"
                      />
                      <M.Act
                        type="button"
                        icon={SearchIcon}
                        disabled={busy !== null || kbSearching}
                        onClick={runKbSearch}
                        className="h-8 px-2.5 text-xs"
                      >
                        {kbSearching ? "Searching..." : "Search KB"}
                      </M.Act>
                    </div>
                    {kbSearchDone && kbHits.length === 0 && (
                      <p className="text-xs text-quiet">No matching KB items found.</p>
                    )}
                    {kbHits.length > 0 && (
                      <div className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border bg-background p-1.5">
                        {kbHits.map((hit) => {
                          const numId = Number.parseInt(hit.itemId, 10);
                          if (!Number.isInteger(numId) || numId <= 0) return null;
                          const checked = knowledge.briefingItemIds.includes(numId);
                          const cbId = `${id}-kb-hit-${hit.itemId}`;
                          return (
                            <div
                              key={hit.itemId}
                              className="flex items-start gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-muted/50"
                            >
                              <P.Checkbox
                                id={cbId}
                                checked={checked}
                                disabled={busy !== null}
                                onCheckedChange={() => toggleBriefingItem(numId)}
                                className="mt-0.5"
                              />
                              <label
                                htmlFor={cbId}
                                className="min-w-0 flex-1 cursor-pointer select-none"
                              >
                                <span className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-foreground">
                                    {hit.title}
                                  </span>
                                  <P.Badge variant="outline" className="font-mono text-[10px]">
                                    {hit.kind}
                                  </P.Badge>
                                </span>
                                {hit.snippet && (
                                  <span className="block truncate text-[11px] text-quiet">
                                    {hit.snippet}
                                  </span>
                                )}
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5 border-t pt-3">
                    <label
                      htmlFor={`${id}-briefing-note`}
                      className="text-xs font-semibold text-foreground"
                    >
                      Briefing note (optional)
                    </label>
                    <M.TextArea
                      id={`${id}-briefing-note`}
                      rows={3}
                      placeholder="Add background context, domain constraints, or known dead ends to include in the initial agent briefing..."
                      value={knowledge.briefingText}
                      disabled={busy !== null}
                      onChange={(e) =>
                        setKnowledge((prev) => ({ ...prev, briefingText: e.target.value }))
                      }
                      className="max-w-none text-xs"
                    />
                  </div>
                </div>
              </M.Fold>

              <div className="flex items-center justify-between gap-4 border-t pt-4">
                <div className="min-w-0">
                  <label
                    htmlFor={`${id}-live`}
                    className="block cursor-pointer text-[13px] font-semibold text-foreground"
                  >
                    Live public stream (
                    <span className="font-mono font-normal text-quiet">live</span>)
                  </label>
                  <p className="text-xs text-quiet">
                    Broadcast sanitized events on{" "}
                    <span className="font-mono">t.live.&lt;runId&gt;.&gt;</span>
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <P.Switch
                    id={`${id}-live`}
                    checked={draft.live}
                    onCheckedChange={(checked) => patchDraft({ live: checked })}
                  />
                  <span className="w-6 font-mono text-xs text-soft">
                    {draft.live ? "On" : "Off"}
                  </span>
                </div>
              </div>

              {!rawYamlMode && (draft.mode === "hill_climb" || draft.mode === "goal") && (
                <M.Fold title="Advanced (build, metrics & guards)">
                  <div className="flex flex-col gap-4">
                    {buildRunCheckMetricsFields}
                    {draft.mode === "goal" && (
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-goal-target`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Goal threshold (optional)
                        </label>
                        <M.TextInput
                          id={`${id}-goal-target`}
                          inputMode="decimal"
                          placeholder={draft.direction === "min" ? "e.g. 12.5" : "e.g. 1500"}
                          value={draft.goalTarget}
                          onChange={(e) => patchDraft({ goalTarget: e.target.value })}
                          className="max-w-[240px] font-mono text-xs"
                        />
                      </div>
                    )}
                    <P.Separator />
                    <MetricSpecListEditor
                      title="Secondary metrics"
                      hint="Tracked alongside primary metric"
                      items={draft.secondaryMetrics}
                      onChange={(secondaryMetrics) => patchDraft({ secondaryMetrics })}
                      disabled={busy !== null}
                      addLabel="Add secondary"
                    />
                    <MetricSpecListEditor
                      title="Tertiary metrics"
                      hint="Additional diagnostic metrics"
                      items={draft.tertiaryMetrics}
                      onChange={(tertiaryMetrics) => patchDraft({ tertiaryMetrics })}
                      disabled={busy !== null}
                      addLabel="Add tertiary"
                    />
                    <GuardMetricListEditor
                      items={draft.guards}
                      onChange={(guards) => patchDraft({ guards })}
                      disabled={busy !== null}
                    />
                    <P.Separator />
                    {gitSyncSection}
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-editable`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Editable paths (optional)
                        </label>
                        <M.TextInput
                          id={`${id}-editable`}
                          placeholder="Auto (blank) or e.g. src/**, zig/**"
                          value={draft.editablePaths}
                          onChange={(e) => patchDraft({ editablePaths: e.target.value })}
                          className="max-w-none font-mono text-xs"
                        />
                        <p className="text-[11.5px] text-quiet">
                          Leave blank so Teacher bootstrap proposes editable paths automatically (or
                          allows <span className="font-mono">**</span> if non-bootstrap). Enter
                          comma-separated globs to restrict edits.
                        </p>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-branch`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Git branch
                        </label>
                        <M.TextInput
                          id={`${id}-branch`}
                          placeholder="thermite/champion"
                          value={draft.gitBranch}
                          onChange={(e) => patchDraft({ gitBranch: e.target.value })}
                          className="max-w-none font-mono text-xs"
                        />
                      </div>
                    </div>
                    <p className="text-xs text-quiet">
                      Safety circuit breakers active: 3 infra crashes or 5 identical build errors
                      auto-pause; host-proportional limits apply (75% runner RAM, 5x baseline time)
                      with zero default spend or turn caps.
                    </p>
                  </div>
                </M.Fold>
              )}

              {!rawYamlMode && draft.mode === "research" && (
                <M.Fold title="Advanced defaults">
                  <div className="flex flex-col gap-4">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-editable`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Editable paths (optional)
                        </label>
                        <M.TextInput
                          id={`${id}-editable`}
                          placeholder="Leave blank (**) or e.g. src/**, zig/**"
                          value={draft.editablePaths}
                          onChange={(e) => patchDraft({ editablePaths: e.target.value })}
                          className="max-w-none font-mono text-xs"
                        />
                        <p className="text-[11.5px] text-quiet">
                          Leave blank to allow <span className="font-mono">**</span>, or enter
                          comma-separated globs to restrict edits.
                        </p>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-branch`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Git branch
                        </label>
                        <M.TextInput
                          id={`${id}-branch`}
                          placeholder="thermite/champion"
                          value={draft.gitBranch}
                          onChange={(e) => patchDraft({ gitBranch: e.target.value })}
                          className="max-w-none font-mono text-xs"
                        />
                      </div>
                    </div>
                    <p className="text-xs text-quiet">
                      Safety circuit breakers active: 3 infra crashes or 5 identical build errors
                      auto-pause; host-proportional limits apply (75% runner RAM, 5x baseline time)
                      with zero default spend or turn caps.
                    </p>
                  </div>
                </M.Fold>
              )}
            </div>

            {/* Right sticky preview & preflight aside */}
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
                <pre className="m-0 max-h-[340px] overflow-auto bg-sidebar/40 px-3.5 py-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {activeYaml}
                </pre>
              </div>

              <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-sm font-semibold text-foreground">
                    Preflight Dry Run
                  </strong>
                  <M.Status tone={dryStatus.tone}>{dryStatus.label}</M.Status>
                </div>
                <p className="text-xs text-quiet">
                  Validates manifest YAML, matched online machines, and compute headroom before
                  starting agents.
                </p>

                {dryRun && (
                  <ul className="flex flex-col gap-2 border-t pt-3 text-xs">
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={dryRun.valid && dryErrors.length === 0 ? "good" : "wrong"}
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-foreground">
                        {dryRun.valid && dryErrors.length === 0
                          ? "Manifest valid"
                          : "Manifest invalid"}{" "}
                        <span className="font-mono text-quiet">({dryRun.mode})</span>
                      </span>
                    </li>
                    {dryRun.planSummary && (
                      <li className="flex items-start gap-2">
                        <M.Dot tone="working" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-soft">{dryRun.planSummary}</span>
                      </li>
                    )}
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={dryRun.matchedMachines.length > 0 ? "good" : "needs"}
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-soft">
                        {dryRun.matchedMachines.length > 0 ? (
                          <>
                            Matched{" "}
                            <span className="font-mono text-foreground">
                              {dryRun.matchedMachines
                                .map((mid) => machineNameById.get(mid) ?? mid)
                                .join(", ")}
                            </span>
                          </>
                        ) : (
                          "No online machines match target device"
                        )}
                      </span>
                    </li>
                    {dryRun.modelCheck && (
                      <li className="flex items-start gap-2">
                        <M.Dot
                          tone={dryRun.modelCheck.ok ? "good" : "wrong"}
                          className="mt-1 size-1.5 shrink-0"
                        />
                        <span
                          className={
                            dryRun.modelCheck.ok ? "min-w-0 text-soft" : "min-w-0 text-wrong"
                          }
                        >
                          {dryRun.modelCheck.summary}
                        </span>
                      </li>
                    )}
                    {dryErrors.map((err) => (
                      <li key={err} className="flex items-start gap-2">
                        <M.Dot tone="wrong" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-wrong">{err}</span>
                      </li>
                    ))}
                    {dryRun.warnings.map((w) => (
                      <li key={w} className="flex items-start gap-2">
                        <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-needs">{w}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {poolValidationError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-wrong-edge bg-wrong-tint px-3 py-2 text-xs text-wrong"
                  >
                    <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1">{poolValidationError}</span>
                  </div>
                )}

                {formErr && <M.Wrong said={formErr} />}

                <div className="flex flex-wrap gap-2 pt-1">
                  <M.Act
                    type="button"
                    disabled={busy !== null || !activeYaml.trim()}
                    onClick={onDry}
                    className="flex-1"
                  >
                    {busy === "dry" ? "Checking..." : "Dry-run check"}
                  </M.Act>
                  <M.Act
                    look="main"
                    type="submit"
                    icon={isTeacherBootstrap ? SparklesIcon : PlayIcon}
                    disabled={!canCreate}
                    className="flex-1"
                  >
                    {busy === "create"
                      ? isTeacherBootstrap
                        ? "Starting Teacher..."
                        : "Launching..."
                      : isTeacherBootstrap
                        ? "Build setup with Teacher"
                        : "Launch campaign"}
                  </M.Act>
                </div>
              </div>
            </aside>
          </form>

          <M.Section title="Recent runs" count={runs.data?.length ?? 0}>
            {runs.loading && <M.Loading what="Loading runs" />}
            {runs.error && <M.Failure said={runs.error} again={() => void runs.reload()} />}
            {!runs.loading && !runs.error && (
              <RunList
                runs={runs.data ?? []}
                emptyText="No runs yet. Load the matmul-cpu sample above to launch your first run."
              />
            )}
          </M.Section>
        </div>
      </div>
    </M.Workbench>
  );
}
