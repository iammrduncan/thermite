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

const LBL = "text-xs font-semibold text-foreground";
const SUB_LBL = "text-[11px] font-semibold uppercase tracking-wider text-quiet";
const LINK = "shrink-0 font-semibold text-brand-accent hover:underline";
const EMPTY =
  "flex flex-wrap items-center justify-between gap-2 rounded-md border border-l-2 border-l-needs bg-background px-3 py-2.5 text-xs";
const TRIG =
  "flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/50";
const CARD = "flex max-w-[720px] flex-col gap-4 rounded-md border bg-sidebar p-4 text-sm";
const SEL_SM = "max-w-none flex-1 [&_select]:h-8 [&_select]:text-xs";
const OFF_MSG = "Could not reach /models — showing defaults. Type any model ID.";

export const EFFORT_OPTIONS: readonly { value: Api.ReasoningEffort; label: string }[] = [
  { value: "default", label: "Auto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

export const formatEffort = (e?: string) => (!e || e === "default" || e === "off" ? "" : e);
export const formatModelShort = (id?: string, e?: string) =>
  !id ? "" : formatEffort(e) ? `${id} (${formatEffort(e)})` : id;

export function countRoleOverrides(c?: Cfg | null): number {
  if (!c) return 0;
  let n = 0;
  if (c.roles?.worker?.modelId) n += 1;
  if (c.roles?.planner?.modelId) n += 1;
  if (c.roles?.research?.modelId) n += 1;

  const adv = c.advisors;
  const teachers = adv?.teachers ?? [];
  const hasTeacher0 = Boolean(teachers[0]?.modelId);
  if (hasTeacher0 || c.roles?.advisor?.modelId) n += 1;
  if (teachers.length > 1) n += teachers.length - 1;
  if (teachers.length >= 2 && (adv?.combiner?.modelId || adv?.combinerEnabled === false)) n += 1;
  if (adv?.auditor?.modelId) n += 1;
  if (adv?.strategist?.modelId) n += 1;
  if (adv?.reviewer?.modelId) n += 1;
  return n;
}

export const providerMarkEntry = (p: Pick<Pv, "kind" | "name">, cat?: Cat) => {
  const md = cat?.find((x) => x.id === p.kind)?.modelsDev;
  return { id: p.kind, name: p.name, ...(md ? { modelsDev: md } : {}) };
};

export const defaultProviderFor = (ps: readonly Pv[]) =>
  ps.find((p) => p.enabled && p.isDefault) ?? ps.find((p) => p.enabled);

export const defaultModelFor = (p?: Pv, cat?: Cat) => {
  const c = cat?.find((x) => x.id === p?.kind);
  return p?.defaultModel || p?.modelIds?.[0] || c?.defaultModels?.[0] || c?.recommended || "";
};

const toSpec = (p?: Pv, modelId?: string, effort?: Api.ReasoningEffort): Spec => ({
  ...(p && { providerId: p.id, providerKind: p.kind }),
  ...(modelId && { modelId }),
  ...(effort && effort !== "default" && { effort }),
});

export const defaultRunModelConfig = (ps: readonly Pv[], cat?: Cat): Cfg => {
  const p = defaultProviderFor(ps);
  return p ? { default: toSpec(p, defaultModelFor(p, cat), p.defaultEffort) } : {};
};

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
          onChange(undefined);
          return;
        }
        const { providerId, modelId } = decodeComposite(raw);
        if (!modelId) {
          onChange(undefined);
          return;
        }
        const pickedPv =
          (providerId ? enabled.find((x) => x.id === providerId) : undefined) ??
          selectedProvider ??
          fallbackProvider ??
          defaultProviderFor(enabled);
        if (pickedPv) recordRecentModel(pickedPv.id, modelId);
        onChange(toSpec(pickedPv, modelId));
      }}
    />
  );
}

function cleanAdvisors(next: AdvCfg): AdvCfg | undefined {
  const teachers = next.teachers;
  const hasMeaningfulTeachers = Boolean(
    teachers && (teachers.length > 1 || (teachers.length === 1 && teachers[0]?.modelId)),
  );
  const hasMultiTeachers = Boolean(teachers && teachers.length >= 2);
  const out: AdvCfg = {
    ...(hasMeaningfulTeachers ? { teachers } : {}),
    ...(hasMultiTeachers && next.combiner?.modelId ? { combiner: next.combiner } : {}),
    ...(hasMultiTeachers && next.combinerEnabled === false ? { combinerEnabled: false } : {}),
    ...(next.auditor?.modelId ? { auditor: next.auditor } : {}),
    ...(next.strategist?.modelId ? { strategist: next.strategist } : {}),
    ...(next.reviewer?.modelId ? { reviewer: next.reviewer } : {}),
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
}) {
  const id = useId();
  const [rolesOpen, setRolesOpen] = useState(false);
  const enabled = useMemo(() => p.providers.filter((x) => x.enabled), [p.providers]);
  const modelsCache = useProviderModelsCache(enabled);
  const def = p.value.default;
  const prov =
    enabled.find((x) => x.id === def?.providerId) ??
    enabled.find((x) => def?.providerKind && x.kind === def.providerKind) ??
    defaultProviderFor(enabled);

  const roleN = countRoleOverrides(p.value);
  const roleTag = [
    roleN ? `${roleN} override${roleN > 1 ? "s" : ""}` : "",
    p.value.fallback?.modelId ? "+ fallback" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const setDef = (patch: Partial<Spec>) =>
    p.onChange({ ...p.value, default: { ...toSpec(prov), ...def, ...patch } });

  const setCoreRole = (k: "worker" | "planner", next?: Spec) => {
    const roles: Partial<Record<Api.ModelRole, Spec>> = { ...(p.value.roles ?? {}) };
    if (next) roles[k] = next;
    else delete roles[k];
    const { roles: _r, ...rest } = p.value;
    p.onChange(Object.keys(roles).length ? { ...rest, roles } : rest);
  };

  const setFallback = (next?: Spec) => {
    const { fallback: _f, ...rest } = p.value;
    p.onChange(next ? { ...rest, fallback: next } : rest);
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
      className={o.sm ? SEL_SM : "max-w-none flex-1"}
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
    <div className={EMPTY}>
      <span className="inline-flex min-w-0 items-center gap-2 text-foreground">
        <M.Dot tone="needs" className="size-1.5 shrink-0" />
        No model provider connected. Runs need a provider to propose edits.
      </span>
      <a href="#/setup" className={LINK}>
        Connect a provider →
      </a>
    </div>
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
        <P.CollapsibleContent className="flex flex-col gap-2.5 border-t px-3 py-2.5">
          {(
            [
              ["worker", "Worker"],
              ["planner", "Planner"],
            ] as const
          ).map(([key, label]) => (
            <div key={key} className="flex flex-col gap-1">
              <span className={LBL}>{label}</span>
              <CrossProviderModelBox
                providers={enabled}
                catalog={p.catalog}
                modelsCache={modelsCache}
                fallbackProvider={prov}
                value={p.value.roles?.[key]}
                placeholder="Same as run model"
                clearLabel="Same as run model"
                disabled={p.disabled}
                onChange={(next) => setCoreRole(key, next)}
              />
            </div>
          ))}

          <div className="flex flex-col gap-2 border-t pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className={SUB_LBL}>Advisors</span>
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
              return (
                <div key={slotKey} className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className={LBL}>Teacher {idx + 1}</span>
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
                  <CrossProviderModelBox
                    providers={enabled}
                    catalog={p.catalog}
                    modelsCache={modelsCache}
                    fallbackProvider={isPrimary ? prov : teacher0FallbackPv}
                    value={tSpec?.modelId ? tSpec : undefined}
                    placeholder={placeholder}
                    clearLabel={placeholder}
                    disabled={p.disabled}
                    onChange={(next) => setTeacherAt(idx, next)}
                  />
                </div>
              );
            })}

            {hasMultiTeachers && (
              <div className="flex flex-col gap-1 rounded-md border bg-sidebar/60 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className={LBL}>Combiner</span>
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
            )}

            {(
              [
                ["auditor", "Auditor"],
                ["strategist", "Strategist"],
                ["reviewer", "Reviewer"],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex flex-col gap-1">
                <span className={LBL}>{label}</span>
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
            ))}
          </div>

          <div className="flex flex-col gap-1 border-t pt-2.5">
            <span className={LBL}>Fallback model</span>
            <CrossProviderModelBox
              providers={enabled}
              catalog={p.catalog}
              modelsCache={modelsCache}
              fallbackProvider={prov}
              value={p.value.fallback}
              placeholder="No fallback"
              clearLabel="No fallback"
              disabled={p.disabled}
              onChange={setFallback}
            />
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
