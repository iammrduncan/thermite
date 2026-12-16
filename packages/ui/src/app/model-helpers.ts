import type * as Api from "./api.ts";

type Pv = Api.ProviderRecord;
type Cat = readonly Api.ProviderCatalogItem[] | null | undefined;
type Cfg = Api.RunModelConfig;
type Spec = Api.ModelSpec;
type SpecPatch = Exclude<Api.RunModelConfigPatch["default"], null | undefined>;

export type RoleEffortValue = "" | Api.ReasoningEffort;

export const EFFORT_OPTIONS: readonly { value: Api.ReasoningEffort; label: string }[] = [
  { value: "default", label: "Auto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
];

export const ROLE_EFFORT_OPTIONS: readonly { value: RoleEffortValue; label: string }[] = [
  { value: "", label: "Inherit" },
  { value: "default", label: "Auto" },
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
];

export const formatEffort = (e?: string) => (!e || e === "default" || e === "off" ? "" : e);

export const formatModelShort = (id?: string, e?: string) =>
  !id ? "" : formatEffort(e) ? `${id} (${formatEffort(e)})` : id;

export function hasModelSpecOverride(spec?: Spec | null): spec is Spec {
  return Boolean(spec && (spec.modelId || spec.effort));
}

export function updateRoleSpecModel(
  prev: Spec | undefined,
  pickedProvider: Pv | undefined,
  modelId: string | undefined,
): Spec | undefined {
  const effort = prev?.effort;
  const temperature = prev?.temperature;
  const topP = prev?.topP;
  if (!modelId) {
    const rest: Spec = {
      ...(effort ? { effort } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
    };
    return Object.keys(rest).length > 0 ? rest : undefined;
  }
  return {
    ...(pickedProvider && { providerId: pickedProvider.id, providerKind: pickedProvider.kind }),
    modelId,
    ...(effort ? { effort } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
  };
}

export function updateRoleSpecEffort(
  prev: Spec | undefined,
  nextEffort: RoleEffortValue,
): Spec | undefined {
  const next: Spec = {
    ...(prev?.providerId ? { providerId: prev.providerId } : {}),
    ...(prev?.providerKind ? { providerKind: prev.providerKind } : {}),
    ...(prev?.modelId ? { modelId: prev.modelId } : {}),
    ...(nextEffort ? { effort: nextEffort } : {}),
    ...(prev?.temperature !== undefined ? { temperature: prev.temperature } : {}),
    ...(prev?.topP !== undefined ? { topP: prev.topP } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

const SPEC_KEYS = [
  "providerId",
  "providerKind",
  "modelId",
  "effort",
  "temperature",
  "topP",
] as const;

function diffSpecPatch(
  prev: Spec | undefined,
  next: Spec | undefined,
  requireOverride: boolean,
): SpecPatch | null | undefined {
  const hasNext = requireOverride
    ? hasModelSpecOverride(next)
    : Boolean(next && Object.keys(next).length > 0);
  if (!hasNext) return prev ? null : undefined;
  const out: Record<string, unknown> = {};
  for (const k of SPEC_KEYS) {
    const nv = next?.[k];
    const pv = prev?.[k];
    if (nv !== undefined) out[k] = nv;
    else if (pv !== undefined) out[k] = null;
  }
  return out as SpecPatch;
}

export function buildRunModelConfigPatch(
  prev: Cfg | undefined,
  next: Cfg,
): Api.RunModelConfigPatch {
  const defPatch = diffSpecPatch(prev?.default, next.default, false);
  const roles: Partial<Record<Api.ModelRole, SpecPatch | null>> = {};
  for (const k of ["worker", "advisor", "research", "judge"] as const) {
    const rp = diffSpecPatch(prev?.roles?.[k], next.roles?.[k], true);
    if (rp !== undefined) roles[k] = rp;
  }
  const fbPatch = next.fallback?.modelId
    ? diffSpecPatch(prev?.fallback, next.fallback, true)
    : prev?.fallback
      ? null
      : undefined;
  const prevAdv = prev?.advisors;
  const nextAdv = next.advisors;
  let advisors: Api.AdvisorModelsConfigPatch | null | undefined;
  if (nextAdv || prevAdv) {
    const patchAdv: {
      teachers?: readonly Spec[] | null;
      combiner?: SpecPatch | null;
      combinerEnabled?: boolean | null;
      auditor?: SpecPatch | null;
      reviewer?: SpecPatch | null;
    } = {};
    if (nextAdv?.teachers && nextAdv.teachers.length > 0) {
      patchAdv.teachers = nextAdv.teachers;
    } else if (prevAdv?.teachers && prevAdv.teachers.length > 0) {
      patchAdv.teachers = null;
    }
    const combPatch = diffSpecPatch(prevAdv?.combiner, nextAdv?.combiner, true);
    if (combPatch !== undefined) patchAdv.combiner = combPatch;
    if (nextAdv?.combinerEnabled !== undefined) patchAdv.combinerEnabled = nextAdv.combinerEnabled;
    else if (prevAdv?.combinerEnabled !== undefined) patchAdv.combinerEnabled = null;
    for (const k of ["auditor", "reviewer"] as const) {
      const kp = diffSpecPatch(prevAdv?.[k], nextAdv?.[k], true);
      if (kp !== undefined) patchAdv[k] = kp;
    }
    if (Object.keys(patchAdv).length > 0) advisors = patchAdv;
  }
  return {
    ...(defPatch !== undefined && { default: defPatch }),
    ...(fbPatch !== undefined && { fallback: fbPatch }),
    ...(Object.keys(roles).length && { roles }),
    ...(advisors !== undefined && { advisors }),
  };
}

export function countRoleOverrides(c?: Cfg | null): number {
  if (!c) return 0;
  let n = 0;
  if (hasModelSpecOverride(c.roles?.worker)) n += 1;
  if (hasModelSpecOverride(c.roles?.research)) n += 1;

  const adv = c.advisors;
  const teachers = adv?.teachers ?? [];
  const hasTeacher0 = hasModelSpecOverride(teachers[0]);
  if (hasTeacher0 || hasModelSpecOverride(c.roles?.advisor)) n += 1;
  if (teachers.length > 1) n += teachers.length - 1;
  if (
    teachers.length >= 2 &&
    (hasModelSpecOverride(adv?.combiner) || adv?.combinerEnabled === false)
  ) {
    n += 1;
  }
  if (hasModelSpecOverride(adv?.auditor)) n += 1;
  if (hasModelSpecOverride(adv?.reviewer)) n += 1;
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
