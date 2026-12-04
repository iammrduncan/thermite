import type * as Api from "./api.ts";

type Pv = Api.ProviderRecord;
type Cat = readonly Api.ProviderCatalogItem[] | null | undefined;
type Cfg = Api.RunModelConfig;
type Spec = Api.ModelSpec;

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
