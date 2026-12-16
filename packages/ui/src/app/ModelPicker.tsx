import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ModelCombobox,
  type ModelComboboxProps,
  type ModelOption,
  ProviderMark,
} from "@iammrduncan/magnesium/providers";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  buildRunModelConfigPatch,
  countRoleOverrides,
  defaultModelFor,
  defaultProviderFor,
  defaultRunModelConfig,
  EFFORT_OPTIONS,
  formatEffort,
  formatModelShort,
  hasModelSpecOverride,
  providerMarkEntry,
  ROLE_EFFORT_OPTIONS,
  type RoleEffortValue,
  updateRoleSpecEffort,
  updateRoleSpecModel,
} from "./model-helpers.ts";

export {
  buildRunModelConfigPatch,
  countRoleOverrides,
  defaultModelFor,
  defaultProviderFor,
  defaultRunModelConfig,
  EFFORT_OPTIONS,
  formatEffort,
  formatModelShort,
  hasModelSpecOverride,
  providerMarkEntry,
  ROLE_EFFORT_OPTIONS,
  type RoleEffortValue,
  updateRoleSpecEffort,
  updateRoleSpecModel,
};

type Pv = Api.ProviderRecord;
type Cat = readonly Api.ProviderCatalogItem[] | null | undefined;
type Cfg = Api.RunModelConfig;
type Spec = Api.ModelSpec;
type AdvCfg = Api.AdvisorModelsConfig;
type Cache = { models: readonly Api.ProviderModelOption[]; stale: boolean; msg: string };

const R_KEY = "thermite:recent-models:v1";
const COMP_SEP = "\0";
const MAX_TEACHERS = 5;
const TEACHER_SLOT_KEYS = [
  "teacher-1",
  "teacher-2",
  "teacher-3",
  "teacher-4",
  "teacher-5",
] as const;

const cache = new Map<string, Cache>();
const inflight = new Map<string, Promise<Cache>>();
const cacheListeners = new Set<() => void>();

function notifyCache() {
  for (const fn of cacheListeners) fn();
}

export function invalidateProviderModelsCache(pid: string): void {
  if (!pid) return;
  if (cache.delete(pid)) notifyCache();
}

const LBL = "text-xs font-semibold text-foreground";
const SUB_LBL = "text-[11px] font-semibold uppercase tracking-wider text-quiet";
const LINK = "shrink-0 font-semibold text-brand-accent hover:underline";
const TRIG =
  "flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/50";
const CARD = "flex max-w-[720px] flex-col gap-4 rounded-md border bg-sidebar p-4 text-sm";
const SEL_SM = "max-w-none flex-1 [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs";
const OFF_MSG = "Could not reach /models — showing defaults. Type any model ID.";

export const TEACHER_INTERVAL_OPTIONS: readonly Readonly<{
  value: number;
  label: string;
  shortLabel: string;
}>[] = [
  { value: 0, label: "Off (bootstrap & rescue only)", shortLabel: "Off" },
  { value: 1_800_000, label: "30m", shortLabel: "30m" },
  { value: Api.DEFAULT_TEACHER_INTERVAL_MS, label: "1h (default)", shortLabel: "1h" },
  { value: 7_200_000, label: "2h", shortLabel: "2h" },
  { value: 21_600_000, label: "6h", shortLabel: "6h" },
];

export function formatTeacherInterval(ms?: number): string {
  const effective = ms === undefined ? Api.DEFAULT_TEACHER_INTERVAL_MS : ms;
  if (!Number.isFinite(effective) || effective <= 0) return "Off";
  if (effective % 86_400_000 === 0) return `${effective / 86_400_000}d`;
  if (effective % 3_600_000 === 0) return `${effective / 3_600_000}h`;
  if (effective % 60_000 === 0) return `${effective / 60_000}m`;
  return `${Math.max(1, Math.round(effective / 1000))}s`;
}

export function TeacherCadenceSelect({
  id,
  value,
  onChange,
  disabled,
  testId = "teacher-interval-select",
  className = "max-w-[240px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs",
}: {
  id?: string;
  value?: number;
  onChange?: (nextMs: number) => void;
  disabled?: boolean;
  testId?: string;
  className?: string;
}) {
  const effective =
    value !== undefined && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : Api.DEFAULT_TEACHER_INTERVAL_MS;
  const isPreset = TEACHER_INTERVAL_OPTIONS.some((o) => o.value === effective);

  return (
    <M.Select
      id={id}
      data-testid={testId}
      aria-label="Periodic Teacher cadence"
      value={String(effective)}
      disabled={disabled || !onChange}
      onChange={(e) => {
        if (!onChange) return;
        const parsed = Number.parseInt(e.target.value, 10);
        if (Number.isInteger(parsed) && parsed >= 0) onChange(parsed);
      }}
      className={className}
    >
      {TEACHER_INTERVAL_OPTIONS.map((opt) => (
        <P.NativeSelectOption key={opt.value} value={String(opt.value)}>
          {opt.label}
        </P.NativeSelectOption>
      ))}
      {!isPreset && (
        <P.NativeSelectOption value={String(effective)}>
          Custom ({formatTeacherInterval(effective)})
        </P.NativeSelectOption>
      )}
    </M.Select>
  );
}

function RoleEffortSelect({
  id,
  ariaLabel,
  testId,
  value,
  disabled,
  onChange,
}: {
  id: string;
  ariaLabel: string;
  testId: string;
  value?: Api.ReasoningEffort;
  disabled?: boolean;
  onChange: (next: RoleEffortValue) => void;
}) {
  return (
    <div className="flex items-center gap-2 sm:w-[104px] sm:shrink-0">
      <label htmlFor={id} className="w-11 shrink-0 text-[11px] font-medium text-quiet sm:hidden">
        Effort
      </label>
      <M.Select
        id={id}
        data-testid={testId}
        aria-label={ariaLabel}
        title="Thinking effort"
        value={value ?? ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as RoleEffortValue)}
        className="max-w-none flex-1 sm:w-[104px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
      >
        {ROLE_EFFORT_OPTIONS.map((opt) => (
          <P.NativeSelectOption key={opt.value || "inherit"} value={opt.value}>
            {opt.label}
          </P.NativeSelectOption>
        ))}
      </M.Select>
    </div>
  );
}

const ROLE_HELP = {
  worker:
    "Runs the core campaign loop across Goal, Hill-Climb, and Research modes inside its isolated workspace.",
  teacher:
    "Runs at bootstrap, on stuck-run rescue, and on a periodic non-overlapping cadence to research, review progress, update KB, curate the Priority Idea Queue, and inject 1 novel idea.",
  combiner:
    "Optional multi-teacher synthesis step inside Teacher that merges outputs when 2 or more teacher models are configured.",
  reviewer:
    "Main first judge with public worker-equivalent visibility; validates criteria and writes distilled KB lessons.",
  auditor:
    "Critical anti-gamer and hidden-verification gate with zero KB writes; checks cumulative diffs and hidden suites.",
} as const;

const toSpec = (p?: Pv, modelId?: string, effort?: Api.ReasoningEffort): Spec => ({
  ...(p && { providerId: p.id, providerKind: p.kind }),
  ...(modelId && { modelId }),
  ...(effort && effort !== "default" && { effort }),
});

const readRecents = (): Record<string, string[]> => {
  try {
    const x = JSON.parse(window.localStorage.getItem(R_KEY) || "{}") as unknown;
    return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, string[]>) : {};
  } catch {
    return {};
  }
};

export function recordRecentModel(pid: string, modelId: string): void {
  const id = modelId.trim();
  if (!pid || !id) return;
  try {
    const m = readRecents();
    m[pid] = [id, ...(Array.isArray(m[pid]) ? m[pid] : []).filter((x) => x !== id)].slice(0, 3);
    window.localStorage.setItem(R_KEY, JSON.stringify(m));
  } catch {
    // localStorage may throw SecurityError or QuotaExceededError in private/restricted browsers; recents are best-effort.
    return;
  }
}

function fetchModels(pid: string, refresh: boolean): Promise<Cache> {
  const k = `${pid}:${refresh ? 1 : 0}`;
  const cur = inflight.get(k);
  if (cur) return cur;
  const req = Api.listProviderModels(pid, refresh)
    .then(
      (r) => {
        const stale = Boolean(r.stale || r.source === "stale" || r.source === "stale_cache");
        const e = { models: r.models, stale, msg: r.warning ?? "" };
        cache.set(pid, e);
        notifyCache();
        return e;
      },
      (err) => {
        const e = { models: cache.get(pid)?.models ?? [], stale: true, msg: Api.errMsg(err) };
        cache.set(pid, e);
        notifyCache();
        return e;
      },
    )
    .finally(() => {
      inflight.delete(k);
      notifyCache();
    });
  inflight.set(k, req);
  notifyCache();
  return req;
}

export interface ProviderModelsCacheHandle {
  get: (pid: string) => Cache | null;
  isLoading: (pid: string) => boolean;
  isRefreshing: (pid: string) => boolean;
  anyLoading: boolean;
  anyRefreshing: boolean;
  ensure: (pid: string, force?: boolean) => Promise<Cache | null>;
  ensureAll: (force?: boolean) => Promise<void>;
}

/**
 * Reactive shared view over the module-level provider models cache & inflight map.
 * Prevents N-redundant /models fetches across multiple role/advisor pickers.
 */
export function useProviderModelsCache(providers: readonly Pv[]): ProviderModelsCacheHandle {
  const [, setTick] = useState(0);
  const enabledIds = useMemo(
    () => providers.filter((p) => p.enabled).map((p) => p.id),
    [providers],
  );
  const enabledIdsRef = useRef(enabledIds);
  enabledIdsRef.current = enabledIds;

  useEffect(() => {
    const onUpdate = () => setTick((t) => t + 1);
    cacheListeners.add(onUpdate);
    return () => {
      cacheListeners.delete(onUpdate);
    };
  }, []);

  const ensure = useCallback(async (pid: string, force = false): Promise<Cache | null> => {
    if (!pid) return null;
    const hit = cache.get(pid);
    if (!force && hit && !hit.stale) return hit;
    return fetchModels(pid, force);
  }, []);

  const ensureAll = useCallback(
    async (force = false): Promise<void> => {
      const ids = enabledIdsRef.current;
      if (!ids.length) return;
      await Promise.all(ids.map((pid) => ensure(pid, force)));
    },
    [ensure],
  );

  const get = useCallback((pid: string) => (pid ? (cache.get(pid) ?? null) : null), []);
  const isLoading = useCallback((pid: string) => Boolean(pid && inflight.has(`${pid}:0`)), []);
  const isRefreshing = useCallback((pid: string) => Boolean(pid && inflight.has(`${pid}:1`)), []);
  const anyLoading = enabledIds.some((pid) => inflight.has(`${pid}:0`));
  const anyRefreshing = enabledIds.some((pid) => inflight.has(`${pid}:1`));

  return { get, isLoading, isRefreshing, anyLoading, anyRefreshing, ensure, ensureAll };
}

function buildOptions(pv: Pv | undefined, cat: Cat, entry: Cache | null): ModelOption[] {
  if (!pv) return [];
  const byId = new Map((entry?.models ?? []).map((m) => [m.id, m]));
  const [seen, out] = [new Set<string>(), [] as ModelOption[]];
  const add = (id: string, group: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ ...(byId.get(id) ?? { id }), id, group });
  };
  const c = cat?.find((x) => x.id === pv.kind);
  const feat = [
    pv.defaultModel ?? "",
    ...(readRecents()[pv.id] ?? []),
    ...(c?.defaultModels ?? []),
    c?.recommended ?? "",
  ];
  for (const id of feat) add(id, "Default & recent");
  for (const m of entry?.models ?? []) add(m.id, "All models");
  for (const id of pv.modelIds ?? []) add(id, "All models");
  return out;
}

const encodeComposite = (providerId: string, modelId: string) =>
  `${providerId}${COMP_SEP}${modelId}`;

function decodeComposite(raw: string): { providerId?: string; modelId: string } {
  const idx = raw.indexOf(COMP_SEP);
  if (idx < 0) return { modelId: raw.trim() };
  return { providerId: raw.slice(0, idx), modelId: raw.slice(idx + 1).trim() };
}

function resolveProviderForSpec(
  spec: Spec | undefined,
  enabled: readonly Pv[],
  fallback?: Pv,
): Pv | undefined {
  if (!spec) return fallback ?? defaultProviderFor(enabled);
  return (
    enabled.find((x) => spec.providerId && x.id === spec.providerId) ??
    enabled.find((x) => spec.providerKind && x.kind === spec.providerKind) ??
    fallback ??
    defaultProviderFor(enabled)
  );
}

export function ProviderModelBox(
  p: {
    pv?: Pv;
    cat?: Cat;
    value: string;
    onChange: (m: string) => void;
    seq?: number;
    auto?: boolean;
    refreshBtn?: boolean;
  } & Pick<ModelComboboxProps, "size" | "placeholder" | "allowClear" | "clearLabel" | "disabled">,
) {
  const { pv, cat, value, onChange, seq = 0, auto = false, refreshBtn, ...rest } = p;
  const pid = pv?.id ?? "";
  const providersList = useMemo(() => (pv ? [pv] : []), [pv]);
  const modelsCache = useProviderModelsCache(providersList);
  const entry = modelsCache.get(pid);
  const loading = modelsCache.isLoading(pid);
  const refreshing = modelsCache.isRefreshing(pid);
  const prevPid = useRef("");

  useEffect(() => {
    if (!pid) {
      prevPid.current = "";
      return;
    }
    if (seq > 0) {
      void modelsCache.ensure(pid, true);
    } else if (auto && pid !== prevPid.current) {
      void modelsCache.ensure(pid, false);
    }
    prevPid.current = pid;
  }, [pid, auto, seq, modelsCache.ensure]);

  const options = buildOptions(pv, cat, entry);
  const onRetry = () => {
    if (pid) void modelsCache.ensure(pid, true);
  };
  const notice = !pv ? undefined : refreshing ? (
    `Refreshing models from ${pv.name}…`
  ) : entry?.stale ? (
    <span className="flex items-center justify-between gap-2">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <M.Dot tone="needs" className="size-1.5 shrink-0" />
        <span className="truncate">{entry.msg || OFF_MSG}</span>
      </span>
      <button type="button" onClick={onRetry} className={LINK}>
        Retry
      </button>
    </span>
  ) : undefined;
  const empty = loading && !options.length;
  const box = (
    <ModelCombobox
      size="sm"
      allowClear={false}
      {...rest}
      models={empty ? null : options}
      loading={empty}
      value={value}
      onOpen={() => {
        if (pid) void modelsCache.ensure(pid, false);
      }}
      onRefresh={onRetry}
      refreshing={refreshing}
      notice={notice}
      onChange={(m) => {
        if (pv && m) recordRecentModel(pv.id, m);
        onChange(m);
      }}
    />
  );
  if (!refreshBtn) return box;
  return (
    <div className="flex min-w-[180px] max-w-[380px] flex-1 items-center gap-1.5">
      <div className="min-w-0 flex-1">{box}</div>
      <P.Button
        type="button"
        size="icon-xs"
        variant="ghost"
        disabled={refreshing || rest.disabled}
        aria-label={`Refresh models for ${pv?.name ?? "provider"}`}
        title="Refresh models"
        onClick={onRetry}
      >
        <RefreshCwIcon className={refreshing ? "size-3.5 animate-spin" : "size-3.5"} />
      </P.Button>
    </div>
  );
}

/**
 * Cross-provider model selector using composite `${providerId}\0${modelId}` option values,
 * provider group headers with ProviderMark, and lazy shared catalog fetching on first open.
 */
export function CrossProviderModelBox({
  providers,
  catalog,
  modelsCache,
  fallbackProvider,
  value,
  onChange,
  placeholder,
  clearLabel,
  disabled,
  size = "sm",
  preserveEffort = true,
}: {
  providers: readonly Pv[];
  catalog?: Cat;
  modelsCache: ProviderModelsCacheHandle;
  fallbackProvider?: Pv;
  value?: Spec;
  onChange: (next?: Spec) => void;
  placeholder: string;
  clearLabel: string;
  disabled?: boolean;
  size?: "sm" | "md";
  preserveEffort?: boolean;
}) {
  const enabled = useMemo(() => providers.filter((p) => p.enabled), [providers]);

  // Unique provider group names (disambiguate only if two providers share the same display name).
  const { groupByProviderId, providerByGroup } = useMemo(() => {
    const nameCounts = new Map<string, number>();
    for (const pv of enabled) nameCounts.set(pv.name, (nameCounts.get(pv.name) ?? 0) + 1);
    const byId = new Map<string, string>();
    const byGroup = new Map<string, Pv>();
    for (const pv of enabled) {
      const group = (nameCounts.get(pv.name) ?? 0) > 1 ? `${pv.name} (${pv.kind})` : pv.name;
      byId.set(pv.id, group);
      byGroup.set(group, pv);
    }
    return { groupByProviderId: byId, providerByGroup: byGroup };
  }, [enabled]);

  // Order primary/fallback provider first so its models show at the top.
  const orderedProviders = useMemo(() => {
    if (!fallbackProvider) return enabled;
    return [fallbackProvider, ...enabled.filter((x) => x.id !== fallbackProvider.id)];
  }, [enabled, fallbackProvider]);

  const options = useMemo<ModelOption[]>(() => {
    const recents = readRecents();
    const out: ModelOption[] = [];
    for (const pv of orderedProviders) {
      const group = groupByProviderId.get(pv.id) ?? pv.name;
      const entry = modelsCache.get(pv.id);
      const byId = new Map((entry?.models ?? []).map((m) => [m.id, m]));
      const seen = new Set<string>();
      const add = (id: string) => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        out.push({
          ...(byId.get(id) ?? { id }),
          id,
          value: encodeComposite(pv.id, id),
          group,
        });
      };
      const c = catalog?.find((x) => x.id === pv.kind);
      const feat = [
        pv.defaultModel ?? "",
        ...(recents[pv.id] ?? []),
        ...(c?.defaultModels ?? []),
        c?.recommended ?? "",
      ];
      for (const id of feat) add(id);
      for (const m of entry?.models ?? []) add(m.id);
      for (const id of pv.modelIds ?? []) add(id);
    }
    return out;
  }, [orderedProviders, groupByProviderId, modelsCache, catalog]);

  const selectedProvider = resolveProviderForSpec(value, enabled, fallbackProvider);
  const compositeValue = value?.modelId
    ? selectedProvider
      ? encodeComposite(selectedProvider.id, value.modelId)
      : value.modelId
    : "";

  const triggerLabel = value?.modelId ? (
    <>
      {selectedProvider && (
        <ProviderMark entry={providerMarkEntry(selectedProvider, catalog)} size={14} />
      )}
      <span className="truncate font-mono">{value.modelId}</span>
    </>
  ) : undefined;

  const staleProviders = enabled.filter((pv) => modelsCache.get(pv.id)?.stale);
  const notice = modelsCache.anyRefreshing ? (
    "Refreshing provider models…"
  ) : modelsCache.anyLoading ? (
    "Loading models from connected providers…"
  ) : staleProviders.length > 0 ? (
    <span className="flex items-center justify-between gap-2">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <M.Dot tone="needs" className="size-1.5 shrink-0" />
        <span className="truncate">
          Using cached/default list for {staleProviders.map((x) => x.name).join(", ")}.
        </span>
      </span>
      <button type="button" onClick={() => void modelsCache.ensureAll(true)} className={LINK}>
        Retry
      </button>
    </span>
  ) : undefined;

  const emptyLoading = modelsCache.anyLoading && options.length === 0;

  return (
    <ModelCombobox
      size={size}
      models={emptyLoading ? null : options}
      loading={emptyLoading}
      value={compositeValue}
      placeholder={placeholder}
      allowClear
      clearLabel={clearLabel}
      disabled={disabled}
      onOpen={() => void modelsCache.ensureAll(false)}
      onRefresh={() => void modelsCache.ensureAll(true)}
      refreshing={modelsCache.anyRefreshing}
      notice={notice}
      triggerLabel={triggerLabel}
      renderGroupHeader={(group) => {
        const pv = providerByGroup.get(group);
        return (
          <span className="inline-flex items-center gap-1.5">
            {pv && <ProviderMark entry={providerMarkEntry(pv, catalog)} size={13} />}
            <span className="truncate">{group}</span>
          </span>
        );
      }}
      onChange={(raw) => {
        if (!raw) {
          onChange(preserveEffort ? updateRoleSpecModel(value, undefined, undefined) : undefined);
          return;
        }
        const { providerId, modelId } = decodeComposite(raw);
        if (!modelId) {
          onChange(preserveEffort ? updateRoleSpecModel(value, undefined, undefined) : undefined);
          return;
        }
        const pickedPv =
          (providerId ? enabled.find((x) => x.id === providerId) : undefined) ??
          selectedProvider ??
          fallbackProvider ??
          defaultProviderFor(enabled);
        if (pickedPv) recordRecentModel(pickedPv.id, modelId);
        onChange(updateRoleSpecModel(value, pickedPv, modelId));
      }}
    />
  );
}

function cleanAdvisors(next: AdvCfg): AdvCfg | undefined {
  const teachers = next.teachers;
  const hasMeaningfulTeachers = Boolean(
    teachers &&
      (teachers.length > 1 || (teachers.length === 1 && hasModelSpecOverride(teachers[0]))),
  );
  const hasMultiTeachers = Boolean(teachers && teachers.length >= 2);
  const out: AdvCfg = {
    ...(hasMeaningfulTeachers ? { teachers } : {}),
    ...(hasMultiTeachers && hasModelSpecOverride(next.combiner) ? { combiner: next.combiner } : {}),
    ...(hasMultiTeachers && next.combinerEnabled === false ? { combinerEnabled: false } : {}),
    ...(hasModelSpecOverride(next.auditor) ? { auditor: next.auditor } : {}),
    ...(hasModelSpecOverride(next.reviewer) ? { reviewer: next.reviewer } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function ModelPicker(p: {
  providers: readonly Pv[];
  catalog?: Cat;
  value: Cfg;
  onChange: (n: Cfg) => void;
  compact?: boolean;
  disabled?: boolean;
  refreshSeq?: number;
  statusLabel?: string;
  teacherIntervalMs?: number;
  onTeacherIntervalMsChange?: (nextMs: number) => void;
  defaultRolesOpen?: boolean;
}) {
  const id = useId();
  const [rolesOpen, setRolesOpen] = useState(Boolean(p.defaultRolesOpen));
  const enabled = useMemo(() => p.providers.filter((x) => x.enabled), [p.providers]);
  const modelsCache = useProviderModelsCache(enabled);
  const def = p.value.default;
  const prov =
    enabled.find((x) => x.id === def?.providerId) ??
    enabled.find((x) => def?.providerKind && x.kind === def.providerKind) ??
    defaultProviderFor(enabled);

  const roleN = countRoleOverrides(p.value);
  const showTeacherCadence =
    p.onTeacherIntervalMsChange !== undefined || p.teacherIntervalMs !== undefined;
  const hasCustomTeacherInterval =
    p.teacherIntervalMs !== undefined && p.teacherIntervalMs !== Api.DEFAULT_TEACHER_INTERVAL_MS;
  const roleTag = [
    roleN ? `${roleN} override${roleN > 1 ? "s" : ""}` : "",
    p.value.fallback?.modelId ? "+ fallback" : "",
    hasCustomTeacherInterval ? `Teacher ${formatTeacherInterval(p.teacherIntervalMs)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const setDef = (patch: Partial<Spec>) =>
    p.onChange({ ...p.value, default: { ...toSpec(prov), ...def, ...patch } });

  const setWorkerRole = (next?: Spec) => {
    const roles: Partial<Record<Api.ModelRole, Spec>> = { ...(p.value.roles ?? {}) };
    if (next) roles.worker = next;
    else delete roles.worker;
    const { roles: _r, ...rest } = p.value;
    p.onChange(Object.keys(roles).length ? { ...rest, roles } : rest);
  };

  const setFallback = (next?: Spec) => {
    const { fallback: _f, ...rest } = p.value;
    p.onChange(next?.modelId ? { ...rest, fallback: next } : rest);
  };

  const updateAdvisors = (mut: (cur: AdvCfg) => AdvCfg, clearLegacyAdvisor = false) => {
    const cur: AdvCfg = p.value.advisors ?? {};
    const cleaned = cleanAdvisors(mut(cur));
    const { advisors: _a, ...rest } = p.value;
    let nextRoles = rest.roles;
    if (clearLegacyAdvisor && rest.roles?.advisor) {
      const { advisor: _old, ...otherRoles } = rest.roles;
      nextRoles = Object.keys(otherRoles).length ? otherRoles : undefined;
    }
    const { roles: _r, ...restNoRoles } = rest;
    const base: Cfg = { ...restNoRoles, ...(nextRoles ? { roles: nextRoles } : {}) };
    p.onChange(cleaned ? { ...base, advisors: cleaned } : base);
  };

  const rawTeachers = p.value.advisors?.teachers;
  const teacherList: readonly Spec[] =
    rawTeachers && rawTeachers.length > 0 ? rawTeachers : [p.value.roles?.advisor ?? {}];
  const hasMultiTeachers = teacherList.length >= 2;
  const combinerEnabled = p.value.advisors?.combinerEnabled !== false;
  const teacher0FallbackPv = resolveProviderForSpec(teacherList[0], enabled, prov);

  const setTeacherAt = (idx: number, next?: Spec) => {
    updateAdvisors((cur) => {
      const base = [...teacherList];
      base[idx] = next ?? {};
      return { ...cur, teachers: base };
    }, true);
  };

  const addTeacher = () => {
    if (teacherList.length >= MAX_TEACHERS) return;
    updateAdvisors((cur) => ({ ...cur, teachers: [...teacherList, {}] }), true);
  };

  const removeTeacherAt = (idx: number) => {
    if (idx <= 0 || teacherList.length <= 1) return;
    updateAdvisors((cur) => {
      const next = teacherList.filter((_, i) => i !== idx);
      return { ...cur, teachers: next };
    }, true);
  };

  const provSel = (
    val: string,
    onPick: (x: Pv) => void,
    o: { id?: string; aria?: string; sm?: boolean; def?: boolean },
  ) => (
    <M.Select
      id={o.id}
      aria-label={o.aria}
      disabled={p.disabled}
      value={val}
      className={o.sm ? SEL_SM : "max-w-none flex-1 [&_select]:text-base sm:[&_select]:text-sm"}
      onChange={(e) => {
        const x = enabled.find((i) => i.id === e.target.value);
        if (x) onPick(x);
      }}
    >
      {enabled.map((x) => (
        <P.NativeSelectOption key={x.id} value={x.id}>
          {o.def && x.isDefault ? `${x.name} (default)` : x.name}
        </P.NativeSelectOption>
      ))}
    </M.Select>
  );

  const Icon = rolesOpen ? ChevronDownIcon : ChevronRightIcon;

  const body = !enabled.length ? (
    <M.Callout
      tone="needs"
      className="px-3 py-2.5"
      action={
        <a href="#/setup" className={`text-xs ${LINK}`}>
          Connect a provider →
        </a>
      }
    >
      <span className="text-xs text-foreground">
        No model provider connected. Runs need a provider to propose edits.
      </span>
    </M.Callout>
  ) : (
    <>
      <div className={p.compact ? "flex flex-col gap-3" : "grid grid-cols-1 gap-3 sm:grid-cols-2"}>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-p`} className={LBL}>
            Provider
          </label>
          <div className="flex items-center gap-2">
            {prov && (
              <ProviderMark entry={providerMarkEntry(prov, p.catalog)} size={p.compact ? 26 : 30} />
            )}
            {provSel(prov?.id ?? "", (x) => setDef(toSpec(x, defaultModelFor(x, p.catalog))), {
              id: `${id}-p`,
              sm: p.compact,
              def: true,
            })}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className={LBL}>Model</span>
          <ProviderModelBox
            pv={prov}
            cat={p.catalog}
            value={def?.modelId ?? ""}
            size={p.compact ? "sm" : "md"}
            disabled={p.disabled}
            seq={p.refreshSeq}
            auto
            onChange={(m) => setDef({ modelId: m || undefined })}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={LBL}>Effort</span>
        <M.Segmented
          small
          label="Reasoning effort"
          options={EFFORT_OPTIONS}
          chosen={def?.effort ?? "default"}
          onChoose={(effort) => setDef({ effort })}
        />
      </div>

      <P.Collapsible
        open={rolesOpen}
        onOpenChange={setRolesOpen}
        className="rounded-md border bg-background"
      >
        <P.CollapsibleTrigger asChild>
          <button type="button" className={TRIG}>
            <span className="inline-flex items-center gap-1.5">
              <Icon className="size-3.5 text-quiet" />
              Role overrides &amp; fallback
            </span>
            <span className="font-mono text-[11px] text-quiet">
              {roleTag || "All roles use primary"}
            </span>
          </button>
        </P.CollapsibleTrigger>
        <P.CollapsibleContent className="flex flex-col gap-3 border-t px-3 py-2.5">
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <span className={LBL}>Worker</span>
                <M.Info>{ROLE_HELP.worker}</M.Info>
              </span>
              <label
                htmlFor={`${id}-effort-worker`}
                className="hidden w-[104px] shrink-0 text-[11px] font-medium text-quiet sm:block"
              >
                Effort
              </label>
            </div>
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <CrossProviderModelBox
                  providers={enabled}
                  catalog={p.catalog}
                  modelsCache={modelsCache}
                  fallbackProvider={prov}
                  value={p.value.roles?.worker}
                  placeholder="Same as run model"
                  clearLabel="Same as run model"
                  disabled={p.disabled}
                  onChange={setWorkerRole}
                />
              </div>
              <RoleEffortSelect
                id={`${id}-effort-worker`}
                testId="role-effort-worker"
                ariaLabel="Worker reasoning effort"
                value={p.value.roles?.worker?.effort}
                disabled={p.disabled}
                onChange={(ef) => setWorkerRole(updateRoleSpecEffort(p.value.roles?.worker, ef))}
              />
            </div>
          </div>

          <div
            data-testid="model-picker-teacher-card"
            className="flex flex-col gap-2.5 rounded-md border border-border bg-sidebar/40 p-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <span className={LBL}>Teacher</span>
                <M.Info>{ROLE_HELP.teacher}</M.Info>
              </span>
              {teacherList.length < MAX_TEACHERS && (
                <P.Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={p.disabled}
                  onClick={addTeacher}
                  className="h-6 gap-1 px-2 text-xs text-brand-accent"
                >
                  <PlusIcon className="size-3" aria-hidden="true" />
                  Add teacher
                </P.Button>
              )}
            </div>

            {teacherList.map((tSpec, idx) => {
              const isPrimary = idx === 0;
              const placeholder = isPrimary ? "Same as run model" : "Same as Teacher 1";
              const slotKey = TEACHER_SLOT_KEYS[idx] ?? `teacher-slot-${tSpec.modelId ?? "empty"}`;
              const effortId = `${id}-effort-teacher-${idx}`;
              const currentSpec = hasModelSpecOverride(tSpec) ? tSpec : undefined;
              return (
                <div key={slotKey} className="flex flex-col gap-1">
                  {(hasMultiTeachers || !isPrimary) && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11.5px] font-medium text-soft">Teacher {idx + 1}</span>
                      {!isPrimary && (
                        <button
                          type="button"
                          disabled={p.disabled}
                          onClick={() => removeTeacherAt(idx)}
                          aria-label={`Remove Teacher ${idx + 1}`}
                          className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-quiet transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                        >
                          <XIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                      <CrossProviderModelBox
                        providers={enabled}
                        catalog={p.catalog}
                        modelsCache={modelsCache}
                        fallbackProvider={isPrimary ? prov : teacher0FallbackPv}
                        value={currentSpec}
                        placeholder={placeholder}
                        clearLabel={placeholder}
                        disabled={p.disabled}
                        onChange={(next) => setTeacherAt(idx, next)}
                      />
                    </div>
                    <RoleEffortSelect
                      id={effortId}
                      testId={`role-effort-teacher-${idx}`}
                      ariaLabel={
                        hasMultiTeachers
                          ? `Teacher ${idx + 1} reasoning effort`
                          : "Teacher reasoning effort"
                      }
                      value={currentSpec?.effort}
                      disabled={p.disabled}
                      onChange={(ef) => setTeacherAt(idx, updateRoleSpecEffort(currentSpec, ef))}
                    />
                  </div>
                </div>
              );
            })}

            {hasMultiTeachers && (
              <div
                data-testid="model-picker-combiner"
                className="flex flex-col gap-1.5 rounded-sm border border-border bg-background p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={LBL}>Combiner</span>
                    <M.Info>{ROLE_HELP.combiner}</M.Info>
                  </span>
                  <div className="inline-flex items-center gap-1.5 text-[11px] text-quiet">
                    <P.Switch
                      id={`${id}-combiner`}
                      size="sm"
                      checked={combinerEnabled}
                      disabled={p.disabled}
                      aria-label="Enable combiner"
                      onCheckedChange={(checked) =>
                        updateAdvisors((cur) => ({
                          ...cur,
                          combinerEnabled: checked ? undefined : false,
                        }))
                      }
                    />
                    <label htmlFor={`${id}-combiner`} className="cursor-pointer">
                      {combinerEnabled ? "Auto" : "Off"}
                    </label>
                  </div>
                </div>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <CrossProviderModelBox
                      providers={enabled}
                      catalog={p.catalog}
                      modelsCache={modelsCache}
                      fallbackProvider={teacher0FallbackPv}
                      value={p.value.advisors?.combiner}
                      placeholder={combinerEnabled ? "Same as Teacher 1" : "Combiner disabled"}
                      clearLabel="Same as Teacher 1"
                      disabled={p.disabled || !combinerEnabled}
                      onChange={(next) => updateAdvisors((cur) => ({ ...cur, combiner: next }))}
                    />
                  </div>
                  <RoleEffortSelect
                    id={`${id}-effort-combiner`}
                    testId="role-effort-combiner"
                    ariaLabel="Combiner reasoning effort"
                    value={p.value.advisors?.combiner?.effort}
                    disabled={p.disabled || !combinerEnabled}
                    onChange={(ef) =>
                      updateAdvisors((cur) => ({
                        ...cur,
                        combiner: updateRoleSpecEffort(cur.combiner, ef),
                      }))
                    }
                  />
                </div>
              </div>
            )}

            {showTeacherCadence && (
              <div className="flex flex-col gap-1.5 border-t border-border pt-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <label
                    htmlFor={`${id}-teacher-interval`}
                    className="block text-xs font-medium text-foreground"
                  >
                    Periodic Teacher cadence{" "}
                    <span className="font-mono text-[11px] font-normal text-quiet">
                      (teacherIntervalMs)
                    </span>
                  </label>
                  <p className="text-[11px] text-quiet">
                    Non-overlapping schedule; skips if a prior Teacher run is active.
                  </p>
                </div>
                <TeacherCadenceSelect
                  id={`${id}-teacher-interval`}
                  testId="model-picker-teacher-interval"
                  value={p.teacherIntervalMs}
                  onChange={p.onTeacherIntervalMsChange}
                  disabled={p.disabled}
                  className="w-full shrink-0 sm:w-[190px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                />
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t pt-2.5">
            <span className={SUB_LBL}>Judges</span>
            {(
              [
                ["reviewer", "Reviewer"],
                ["auditor", "Auditor"],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={LBL}>{label}</span>
                    <M.Info>{ROLE_HELP[key]}</M.Info>
                  </span>
                  <label
                    htmlFor={`${id}-effort-${key}`}
                    className="hidden w-[104px] shrink-0 text-[11px] font-medium text-quiet sm:block"
                  >
                    Effort
                  </label>
                </div>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <CrossProviderModelBox
                      providers={enabled}
                      catalog={p.catalog}
                      modelsCache={modelsCache}
                      fallbackProvider={teacher0FallbackPv}
                      value={p.value.advisors?.[key]}
                      placeholder="Same as Teacher 1"
                      clearLabel="Same as Teacher 1"
                      disabled={p.disabled}
                      onChange={(next) => updateAdvisors((cur) => ({ ...cur, [key]: next }))}
                    />
                  </div>
                  <RoleEffortSelect
                    id={`${id}-effort-${key}`}
                    testId={`role-effort-${key}`}
                    ariaLabel={`${label} reasoning effort`}
                    value={p.value.advisors?.[key]?.effort}
                    disabled={p.disabled}
                    onChange={(ef) =>
                      updateAdvisors((cur) => ({
                        ...cur,
                        [key]: updateRoleSpecEffort(cur[key], ef),
                      }))
                    }
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-col gap-1 border-t pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className={LBL}>Fallback model</span>
              <label
                htmlFor={`${id}-effort-fallback`}
                className="hidden w-[104px] shrink-0 text-[11px] font-medium text-quiet sm:block"
              >
                Effort
              </label>
            </div>
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <CrossProviderModelBox
                  providers={enabled}
                  catalog={p.catalog}
                  modelsCache={modelsCache}
                  fallbackProvider={prov}
                  value={p.value.fallback}
                  placeholder="No fallback"
                  clearLabel="No fallback"
                  disabled={p.disabled}
                  preserveEffort={false}
                  onChange={setFallback}
                />
              </div>
              <RoleEffortSelect
                id={`${id}-effort-fallback`}
                testId="role-effort-fallback"
                ariaLabel="Fallback model reasoning effort"
                value={p.value.fallback?.modelId ? p.value.fallback?.effort : undefined}
                disabled={p.disabled || !p.value.fallback?.modelId}
                onChange={(ef) => setFallback(updateRoleSpecEffort(p.value.fallback, ef))}
              />
            </div>
          </div>
        </P.CollapsibleContent>
      </P.Collapsible>
    </>
  );

  if (p.compact) return <div className="flex flex-col gap-3 text-sm">{body}</div>;
  return (
    <section aria-label="Model selection" className={CARD}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="font-semibold text-foreground">Model</span>
          <p className="text-xs text-quiet">
            Snapshotted onto each run; can be switched live mid-run without restarting.
          </p>
        </div>
        {p.statusLabel && <span className="font-mono text-xs text-quiet">{p.statusLabel}</span>}
      </div>
      {body}
    </section>
  );
}
