import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ModelSpecSchema, RunModelConfigSchema } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import {
  type MachineResourceAllocation,
  type ModelSpec,
  patchRunModelConfig,
  type RunBriefingEntry,
  type RunConfig,
  type RunKbConfig,
  type RunMode,
} from "@thermite/core/machine";
import { z } from "zod";

type R<T> = Readonly<T>;
type S = string;
type Obj = Record<S, unknown>;
type Line = R<{ ln: number; indent: number; text: S }>;
type Cur = { readonly s: S; p: number; readonly ln: number };

const NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const MODES = new Set<RunMode>(["hill_climb", "goal", "research"]);
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LITS: Obj = { true: true, false: false, null: null, "~": null };
const yErr = (ln: number, m: S) => new ThermiteError("VALIDATION_ERROR", `Line ${ln}: ${m}`);
const checkKey = (k: S, ln: number): S => {
  if (!k) throw yErr(ln, "Empty mapping key.");
  if (BAD_KEYS.has(k)) throw yErr(ln, `Forbidden key "${k}".`);
  return k;
};
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isSeq = (s: S) => s === "-" || s.startsWith("- ");
const ws = (c: Cur) => {
  while (c.p < c.s.length && (c.s[c.p] === " " || c.s[c.p] === "\t")) c.p += 1;
};
const eat = (c: Cur, ch: S) => {
  if (c.s[c.p] !== ch) return false;
  c.p += 1;
  return true;
};
function scan(s: S, match: (ch: S, i: number) => boolean): number {
  let q: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i] ?? "";
    if (q === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') q = null;
    } else if (q === "'") {
      if (ch === "'" && s[i + 1] === "'") i += 1;
      else if (ch === "'") q = null;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (match(ch, i)) return i;
  }
  return -1;
}
function findColon(s: S): number {
  let d = 0;
  return scan(s, (ch, i) => {
    if (ch === "{" || ch === "[") d += 1;
    else if ((ch === "}" || ch === "]") && d > 0) d -= 1;
    else return d === 0 && ch === ":" && (i + 1 === s.length || /[ \t]/.test(s[i + 1] ?? ""));
    return false;
  });
}
function parseQuoted(c: Cur): S {
  const [q, st] = [c.s[c.p++], c.p];
  if (q === "'") {
    while (c.p < c.s.length)
      if (c.s[c.p++] === "'" && !eat(c, "'")) return c.s.slice(st, c.p - 1).replaceAll("''", "'");
    throw yErr(c.ln, "Unterminated single-quoted string.");
  }
  while (c.p < c.s.length) {
    const ch = c.s[c.p++];
    if (ch === "\\") c.p += 1;
    else if (ch === '"') {
      const r = c.s.slice(st - 1, c.p).replace(/\\(.)/g, (m, g: S) => (g === "0" ? "\\u0000" : m));
      try {
        return JSON.parse(r) as S;
      } catch {
        throw yErr(c.ln, "Invalid escape sequence in double-quoted string.");
      }
    }
  }
  throw yErr(c.ln, "Unterminated double-quoted string.");
}
const scalar = (r: S): unknown =>
  Object.hasOwn(LITS, r) ? LITS[r] : NUM_RE.test(r) && Number.isFinite(Number(r)) ? Number(r) : r;
const eatWs = (c: Cur, ch: S) => {
  ws(c);
  return eat(c, ch);
};
function parseFlowColl(c: Cur, isMap: boolean): Obj | unknown[] {
  const [close, label] = isMap ? ["}", "flow mapping"] : ["]", "flow list"];
  c.p += 1;
  const [obj, arr]: [Obj, unknown[]] = [{}, []];
  while (!eatWs(c, close)) {
    if (c.p >= c.s.length) throw yErr(c.ln, `Unterminated ${label} (missing "${close}").`);
    if (isMap) {
      let k: S;
      if (c.s[c.p] === '"' || c.s[c.p] === "'") k = parseQuoted(c);
      else {
        const st = c.p;
        while (c.p < c.s.length && c.s[c.p] !== ":") {
          if (",{}[]".includes(c.s[c.p] ?? "")) throw yErr(c.ln, `Unexpected "${c.s[c.p]}".`);
          c.p += 1;
        }
        k = c.s.slice(st, c.p).trim();
      }
      k = checkKey(k, c.ln);
      if (!eatWs(c, ":")) throw yErr(c.ln, `Expected ":" after key "${k}".`);
      if (Object.hasOwn(obj, k)) throw yErr(c.ln, `Duplicate key "${k}".`);
      ws(c);
      obj[k] = c.s[c.p] === "," || c.s[c.p] === "}" ? null : parseFlowVal(c, ",}");
    } else arr.push(parseFlowVal(c, ",]"));
    if (eatWs(c, close)) break;
    if (!eat(c, ",")) throw yErr(c.ln, `Expected "," or "${close}" in ${label}.`);
  }
  return isMap ? obj : arr;
}
function parseFlowVal(c: Cur, stops = ""): unknown {
  ws(c);
  const ch = c.s[c.p];
  if (ch === "{" || ch === "[") return parseFlowColl(c, ch === "{");
  if (ch === '"' || ch === "'") return parseQuoted(c);
  const st = c.p;
  let d = 0;
  while (c.p < c.s.length) {
    const cur = c.s[c.p] ?? "";
    if (d === 0 && stops && stops.includes(cur)) break;
    if (cur === "{" || cur === "[") d += 1;
    else if (cur === "}" || cur === "]") {
      if (d > 0) d -= 1;
      else if (stops) break;
    }
    c.p += 1;
  }
  if (d > 0) throw yErr(c.ln, "Unbalanced bracket in scalar value.");
  const raw = c.s.slice(st, c.p).trim();
  if (!raw && stops) throw yErr(c.ln, "Missing value in flow collection.");
  return scalar(raw);
}
function parseInline(text: S, ln: number): unknown {
  const c: Cur = { s: text, p: 0, ln };
  const val = parseFlowVal(c);
  ws(c);
  if (c.p < c.s.length) throw yErr(ln, `Unexpected trailing content "${c.s.slice(c.p)}".`);
  return val;
}
const blockKey = (raw: S, ln: number): S =>
  checkKey(raw[0] === '"' || raw[0] === "'" ? String(parseInline(raw, ln)) : raw, ln);
const child = (ls: readonly Line[], cur: { i: number }, n: Line) =>
  isSeq(n.text) ? parseSeq(ls, cur, n.indent) : parseMap(ls, cur, n.indent);
function parseSeq(ls: readonly Line[], cur: { i: number }, ind: number): unknown[] {
  const out: unknown[] = [];
  while (cur.i < ls.length) {
    const l = ls[cur.i];
    if (!l || l.indent < ind || (l.indent === ind && !isSeq(l.text))) break;
    if (l.indent > ind) throw yErr(l.ln, "Unexpected indentation in sequence.");
    const rest = l.text.slice(1).trim();
    cur.i += 1;
    const nxt = ls[cur.i];
    const col = !rest || rest[0] === "{" || rest[0] === "[" ? -1 : findColon(rest);
    if (!rest) out.push(!nxt || nxt.indent <= ind ? null : child(ls, cur, nxt));
    else if (col === -1) out.push(parseInline(rest, l.ln));
    else {
      const kInd = l.indent + l.text.length - l.text.slice(1).trimStart().length;
      const [k, vr] = [blockKey(rest.slice(0, col).trim(), l.ln), rest.slice(col + 1).trim()];
      const sub = !vr && nxt && (nxt.indent > kInd || (nxt.indent === kInd && isSeq(nxt.text)));
      const val = vr ? parseInline(vr, l.ln) : sub ? child(ls, cur, nxt) : null;
      const item: Obj = { [k]: val };
      const sib = ls[cur.i];
      if (sib && sib.indent === kInd && !isSeq(sib.text))
        for (const [ek, ev] of Object.entries(parseMap(ls, cur, kInd))) {
          if (Object.hasOwn(item, ek)) throw yErr(sib.ln, `Duplicate key "${ek}".`);
          item[ek] = ev;
        }
      out.push(item);
    }
  }
  return out;
}
function parseMap(ls: readonly Line[], cur: { i: number }, ind: number): Obj {
  const out: Obj = {};
  while (cur.i < ls.length) {
    const l = ls[cur.i];
    if (!l || l.indent < ind) break;
    if (l.indent > ind) throw yErr(l.ln, "Unexpected indentation.");
    if (isSeq(l.text)) throw yErr(l.ln, "Unexpected sequence item in mapping.");
    const col = findColon(l.text);
    if (col === -1) throw yErr(l.ln, 'Expected "key: value" mapping entry.');
    const k = blockKey(l.text.slice(0, col).trim(), l.ln);
    if (Object.hasOwn(out, k)) throw yErr(l.ln, `Duplicate key "${k}".`);
    const rest = l.text.slice(col + 1).trim();
    cur.i += 1;
    const nxt = ls[cur.i];
    const noCh = !nxt || nxt.indent < ind || (nxt.indent === ind && !isSeq(nxt.text));
    out[k] = rest ? parseInline(rest, l.ln) : noCh ? null : child(ls, cur, nxt);
  }
  return out;
}
export function parseSimpleYaml(src: S): Record<S, unknown> {
  const ls: Line[] = [];
  for (const [i, raw] of src.split(/\r?\n/).entries()) {
    if (/^[ \t]*\t/.test(raw)) throw yErr(i + 1, "Tabs are not allowed in indentation.");
    const ci = scan(raw, (ch, x) => ch === "#" && (x === 0 || /\s/.test(raw[x - 1] ?? "")));
    const c = (ci === -1 ? raw : raw.slice(0, ci)).trimEnd();
    if (c.trim()) ls.push({ ln: i + 1, indent: c.length - c.trimStart().length, text: c.trim() });
  }
  const f = ls[0];
  if (!f) return {};
  if (f.indent > 0) throw yErr(f.ln, "Unexpected leading indentation.");
  if (isSeq(f.text) || findColon(f.text) === -1) throw yErr(f.ln, "Top-level YAML must be a map.");
  const cur = { i: 0 };
  const res = parseMap(ls, cur, 0);
  if (cur.i < ls.length) throw yErr(ls[cur.i]?.ln ?? 1, "Unexpected trailing YAML.");
  return res;
}

const isHttp = (v: S) => /^https?:\/\//i.test(v) && URL.canParse(v);
const [ne, opt, b] = [z.string().min(1), z.string().min(1).optional(), z.boolean()];
const [n, o, en, arr] = [z.number(), z.object, z.enum, z.array];
const [pos, pi, nn] = [n.positive().optional(), n.int().positive().optional(), n.nonnegative()];
const CaseS = o({ hidden: b.optional() }).catchall(z.unknown());
const G_ACT = en(["push", "pr", "tag", "none"]).default("none");
const GitS = o({ onChampion: G_ACT, branch: opt, base: opt });
const L1 = { memoryMb: pos, timeoutMs: pos, maxTurns: pi, maxAttempts: pi };
const LimS = o({ ...L1, maxDurationMs: pos, maxSpendUsd: pos });
const MachineResS = o({
  machineId: ne,
  cpuCores: n.positive().max(1024).optional(),
  memoryMb: pi,
  gpuCount: n.int().nonnegative().max(64).optional(),
  gpuMemoryMb: pi,
  deviceIds: arr(ne).max(64).optional(),
});
const ResS = o({
  cpuCores: n.positive().max(1024).optional(),
  memoryMb: pi,
  gpuCount: n.int().nonnegative().max(64).optional(),
  gpuMemoryMb: pi,
  machineId: opt,
  machines: arr(MachineResS)
    .min(1)
    .max(64)
    .refine(
      (ms) => new Set(ms.map((m) => m.machineId)).size === ms.length,
      "Duplicate machineId in resources.machines",
    )
    .optional(),
});
const MetricSpecS = o({
  metric: ne,
  direction: en(["min", "max"]).optional(),
  unit: opt,
  label: opt,
});
const GuardMetricS = o({
  metric: ne,
  op: en(["<", "<=", ">", ">=", "=="]),
  value: n.finite(),
  label: opt,
});
const BriefingEntryS = o({
  itemId: pi,
  collectionId: opt,
  title: ne,
  content: ne,
  kind: opt,
  version: pi,
});
const KnowledgeS = o({
  collectionId: opt,
  readableCollections: arr(ne).optional(),
  ownRunOnly: b.optional(),
  briefingItemIds: arr(n.int().positive()).optional(),
  briefing: arr(BriefingEntryS).optional(),
});
const S1 = { metric: ne.default("time_s"), direction: en(["min", "max"]).default("min") };
const ScoreS = o({ ...S1, minEffect: nn.default(0.03), equivalenceBand: nn.optional() });
const G1 = { id: ne, run: ne, metric: opt, op: en(["<", "<=", ">", ">=", "=="]).optional() };
const GoalS = o({ ...G1, value: n.finite().optional(), review: b.optional() });
const SeedS = z.string().refine(isHttp, "Seed URL must use http:// or https://.");
const DEF_SC = { metric: "time_s", direction: "min" as const, minEffect: 0.03 };
const MODE = en(["hill_climb", "goal", "research"]).default("hill_climb");
const M1 = { name: ne, mode: MODE, repo: opt, kit: opt, device: ne.default("cpu") };
const M2 = { editable_paths: arr(ne).default(["**"]), live: b.default(false) };
const M3 = {
  git: GitS.default({ onChampion: "none" }),
  limits: LimS.optional(),
  resources: ResS.optional(),
  build: opt,
};
const M4 = { run: opt, check: opt, cases: z.record(ne, CaseS).optional() };
const M5 = {
  score: ScoreS.default(DEF_SC),
  scoreExplicit: b.optional(),
  goals: arr(GoalS).optional(),
};
const M6 = { reviewPanel: b.optional(), topic: opt, questions: arr(ne).optional() };
const M7 = { seeds: arr(SeedS).optional(), maxRounds: pi };
const M8 = { model: ModelSpecSchema.optional(), models: RunModelConfigSchema.optional() };
const M9 = {
  objective: opt,
  secondaryMetrics: arr(MetricSpecS).optional(),
  tertiaryMetrics: arr(MetricSpecS).optional(),
  guards: arr(GuardMetricS).optional(),
  knowledge: KnowledgeS.optional(),
};
const M_AL =
  "providerKind:provider_kind providerId:provider_id modelId:model_id modelId:model".split(" ");
const M_DROP = new Set("provider_kind provider_id model_id model".split(" "));
const normSpec = (v: unknown): unknown =>
  typeof v === "string"
    ? { modelId: v.trim() }
    : isObj(v)
      ? Object.fromEntries(Object.entries(al(v, ...M_AL)).filter(([k]) => !M_DROP.has(k)))
      : v;
const normAdvisors = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const o1: Obj = { ...v };
  if (o1.combinerEnabled === undefined && o1.combiner_enabled !== undefined)
    o1.combinerEnabled = o1.combiner_enabled;
  delete o1.combiner_enabled;
  if (o1.combiner === undefined && o1.merged_by !== undefined) o1.combiner = o1.merged_by;
  delete o1.merged_by;
  if (typeof o1.combiner === "boolean") {
    if (o1.combiner === false || o1.combinerEnabled === undefined) o1.combinerEnabled = o1.combiner;
    delete o1.combiner;
  } else if (o1.combiner !== undefined) {
    o1.combiner = normSpec(o1.combiner);
  }
  if (o1.teachers === undefined && o1.teacher !== undefined) {
    o1.teachers = Array.isArray(o1.teacher) ? o1.teacher : [o1.teacher];
  }
  delete o1.teacher;
  if (Array.isArray(o1.teachers)) o1.teachers = o1.teachers.map(normSpec);
  for (const k of ["auditor", "strategist", "reviewer"])
    if (o1[k] !== undefined) o1[k] = normSpec(o1[k]);
  return o1;
};
const normModels = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const o1: Obj = { ...v };
  for (const k of ["default", "fallback"]) if (o1[k] !== undefined) o1[k] = normSpec(o1[k]);
  for (const k of ["roles", "lanes"])
    if (isObj(o1[k]))
      o1[k] = Object.fromEntries(Object.entries(o1[k]).map(([mk, mv]) => [mk, normSpec(mv)]));
  if (o1.advisors !== undefined) o1.advisors = normAdvisors(o1.advisors);
  return o1;
};
const normMachineRes = (v: unknown): unknown =>
  isObj(v)
    ? al(
        v,
        "machineId:machine_id",
        "cpuCores:cpu_cores",
        "memoryMb:memory_mb",
        "gpuCount:gpu_count",
        "gpuMemoryMb:gpu_memory_mb",
        "deviceIds:device_ids",
      )
    : v;
const normResources = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const r = al(
    v,
    "cpuCores:cpu_cores",
    "memoryMb:memory_mb",
    "gpuCount:gpu_count",
    "gpuMemoryMb:gpu_memory_mb",
    "machineId:machine_id",
  );
  if (Array.isArray(r.machines)) r.machines = r.machines.map(normMachineRes);
  return r;
};
const normMetrics = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map((x) =>
        typeof x === "string" ? { metric: x.trim() } : isObj(x) ? al(x, "metric:name") : x,
      )
    : v;
const normBriefing = (v: unknown): unknown => {
  if (typeof v === "string") {
    const t = v.trim();
    return t ? [{ title: "Campaign briefing", content: t }] : undefined;
  }
  if (!Array.isArray(v)) return v;
  return v.map((x) =>
    typeof x === "string"
      ? { title: "Campaign briefing", content: x.trim() }
      : isObj(x)
        ? al(x, "itemId:item_id", "collectionId:collection_id")
        : x,
  );
};
const normKnowledge = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const k = al(
    v,
    "collectionId:collection_id",
    "readableCollections:readable_collections",
    "ownRunOnly:own_run_only",
    "briefingItemIds:briefing_items",
    "briefingItemIds:briefing_item_ids",
    "briefing:briefing_text",
    "briefing:briefingText",
  );
  if (k.briefing !== undefined) k.briefing = normBriefing(k.briefing);
  return k;
};
const al = (d: Obj, ...ps: S[]) => {
  const r: Obj = { ...d };
  for (const p of ps) {
    const [t = "", f = ""] = p.split(":");
    if (r[t] === undefined && r[f] !== undefined) r[t] = r[f];
  }
  return r;
};
const normManifest = (i: unknown) => {
  if (!isObj(i)) return i;
  const o1 = al(
    i,
    "device:target",
    "editable_paths:editablePaths",
    "reviewPanel:review_panel",
    "maxRounds:max_rounds",
    "secondaryMetrics:secondary_metrics",
    "tertiaryMetrics:tertiary_metrics",
    "guards:guard_metrics",
    "knowledge:kb",
  );
  if (
    o1.editable_paths === null ||
    (Array.isArray(o1.editable_paths) && o1.editable_paths.length === 0)
  ) {
    delete o1.editable_paths;
  }
  if (o1.score !== undefined && o1.score !== null && o1.scoreExplicit === undefined)
    o1.scoreExplicit = true;
  if (isObj(o1.git)) o1.git = al(o1.git, "onChampion:on_champion");
  if (isObj(o1.score))
    o1.score = al(o1.score, "minEffect:min_effect", "equivalenceBand:equivalence_band");
  if (isObj(o1.limits))
    o1.limits = al(
      o1.limits,
      "memoryMb:memory_mb",
      "timeoutMs:timeout_ms",
      "maxTurns:max_turns",
      "maxAttempts:max_attempts",
      "maxDurationMs:max_duration_ms",
      "maxSpendUsd:max_spend_usd",
    );
  if (o1.resources !== undefined) o1.resources = normResources(o1.resources);
  if (o1.secondaryMetrics !== undefined) o1.secondaryMetrics = normMetrics(o1.secondaryMetrics);
  if (o1.tertiaryMetrics !== undefined) o1.tertiaryMetrics = normMetrics(o1.tertiaryMetrics);
  if (o1.knowledge !== undefined) o1.knowledge = normKnowledge(o1.knowledge);
  if (o1.model !== undefined) o1.model = normSpec(o1.model);
  if (o1.models !== undefined) o1.models = normModels(o1.models);
  return o1;
};

const M_ALL = o({ ...M1, ...M2, ...M3, ...M4, ...M5, ...M6, ...M7, ...M8, ...M9 });
type RawManifest = z.output<typeof M_ALL>;
export function validateManifestModelWarnings(m: Pick<RawManifest, "model" | "models">): S[] {
  const out: S[] = [];
  const chk = (loc: S, s?: ModelSpec) => {
    const id = s?.providerId || (s?.providerKind?.startsWith("prv_") ? s.providerKind : "");
    if (id) out.push(`Portable YAML uses machine-local "${id}" at ${loc}; use provider_kind.`);
  };
  chk("model", m.model);
  chk("models.default", m.models?.default);
  chk("models.fallback", m.models?.fallback);
  for (const [r, s] of Object.entries(m.models?.roles ?? {})) chk(`models.roles.${r}`, s);
  for (const [l, s] of Object.entries(m.models?.lanes ?? {})) chk(`models.lanes.${l}`, s);
  const adv = m.models?.advisors;
  if (adv) {
    for (const [idx, s] of (adv.teachers ?? []).entries())
      chk(`models.advisors.teachers[${idx}]`, s);
    chk("models.advisors.combiner", adv.combiner);
    chk("models.advisors.auditor", adv.auditor);
    chk("models.advisors.strategist", adv.strategist);
    chk("models.advisors.reviewer", adv.reviewer);
  }
  return out;
}
export const CampaignManifestSchema = z.preprocess(normManifest, M_ALL).transform((m) => {
  const mw = validateManifestModelWarnings(m);
  return (mw.length ? { ...m, modelWarnings: mw } : m) as RawManifest &
    R<{ modelWarnings?: readonly S[] }>;
});
export type CampaignCase = z.output<typeof CaseS>;
export type CampaignManifest = z.output<typeof CampaignManifestSchema>;
type P1 = { valid: boolean; mode: RunMode; manifest?: CampaignManifest };
export type ParsedCampaignResult = R<P1 & { errors: S[]; warnings: S[] }>;
type LimOv = R<{ memoryMb?: number; timeoutMs?: number }>;
type H1 = { runnerRamBytes?: number; baselineMs?: number; overrides?: LimOv };
export type HostProportionalLimitsInput = R<H1>;
export type HostProportionalLimits = R<{ memoryMb: number; timeoutMs: number }>;
type Opt1 = { snapshotRoot: S; judgeFiles?: R<Record<S, S>>; forbiddenRoots?: readonly S[] };
export type CreateJudgeSnapshotOptions = R<Opt1>;
type J1 = { snapshotId: S; digest: S; dir: S; manifest: CampaignManifest };
type J2 = { hiddenCases: R<Record<S, CampaignCase>>; visibleCases: R<Record<S, CampaignCase>> };
export type JudgeSnapshot = R<J1 & J2 & { cleanup: () => Promise<void> }>;

const F0 = { valid: false as const, warnings: [] as S[] };
const failYaml = (errors: S[], mode: RunMode = "hill_climb"): ParsedCampaignResult => ({
  ...F0,
  mode,
  errors,
});
export function needsTeacherBootstrap(
  manifest: Pick<CampaignManifest, "mode" | "objective" | "run" | "goals">,
): boolean {
  if (manifest.mode === "hill_climb") {
    return Boolean(manifest.objective?.trim()) && !manifest.run?.trim();
  }
  if (manifest.mode === "goal") {
    return Boolean(manifest.objective?.trim()) && !manifest.goals?.length && !manifest.run?.trim();
  }
  return false;
}
export function parseCampaignYaml(yaml: S, opts?: R<{ strict?: boolean }>): ParsedCampaignResult {
  if (!yaml.trim()) return failYaml(["Empty campaign YAML."]);
  let raw: Obj;
  try {
    raw = parseSimpleYaml(yaml);
  } catch (e) {
    return failYaml([e instanceof Error ? e.message : String(e)]);
  }
  if (!Object.keys(raw).length) return failYaml(["Empty campaign YAML."]);
  const rawMode = Object.hasOwn(raw, "mode") ? raw.mode : "";
  const rm = MODES.has(rawMode as RunMode) ? (rawMode as RunMode) : "hill_climb";
  const p = CampaignManifestSchema.safeParse(raw);
  if (!p.success) {
    const es = p.error.issues.map(
      (i) => `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`,
    );
    return failYaml(es, rm);
  }
  const m = p.data;
  const miss = [
    ...(m.mode === "hill_climb" && !m.run && !needsTeacherBootstrap(m)
      ? ['Hill-climb campaign should define "run".']
      : []),
    ...(m.mode === "goal" && !m.goals?.length && !needsTeacherBootstrap(m)
      ? ['Goal campaign needs non-empty "goals".']
      : []),
    ...(m.mode === "research" && !m.topic ? ['Research campaign should define "topic".'] : []),
  ];
  const mw = m.modelWarnings ? [...m.modelWarnings] : [];
  const bad = Boolean(opts?.strict && miss.length);
  const [errors, warnings] = bad ? [miss, mw] : [[], [...miss, ...mw]];
  return { valid: !bad, mode: m.mode, manifest: m, errors, warnings };
}
export function computeHostProportionalLimits(i: HostProportionalLimitsInput = {}) {
  const ram = Math.max(256, Math.floor(((i.runnerRamBytes ?? os.totalmem()) * 0.75) / 1048576));
  const bm = i.baselineMs;
  const tm = bm !== undefined ? Math.min(3_600_000, Math.max(10_000, Math.round(bm * 5))) : 600_000;
  const [mo, to] = [i.overrides?.memoryMb, i.overrides?.timeoutMs];
  const memoryMb = mo !== undefined ? Math.round(mo) : ram;
  const timeoutMs = to !== undefined ? Math.round(to) : tm;
  return { memoryMb, timeoutMs } satisfies HostProportionalLimits;
}

const isIn = (r: S, t: S) => {
  const rel = path.relative(r, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
async function realOrVirt(p: S): Promise<S> {
  const [abs, tail] = [path.resolve(p), [] as S[]];
  for (let cur = abs; ; cur = path.dirname(cur)) {
    const real = await fs.realpath(cur).catch(() => "");
    if (real) return tail.length ? path.join(real, ...tail.reverse()) : real;
    if (path.dirname(cur) === cur) return abs;
    tail.push(path.basename(cur));
  }
}
async function unlock(dir: S): Promise<void> {
  await fs.chmod(dir, 0o700).catch(() => undefined);
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    await (e.isDirectory()
      ? unlock(path.join(dir, e.name))
      : fs.chmod(path.join(dir, e.name), 0o600).catch(() => undefined));
}
export async function createJudgeSnapshot(
  manifest: CampaignManifest,
  opts: CreateJudgeSnapshotOptions,
): Promise<JudgeSnapshot> {
  const snapRoot = await realOrVirt(opts.snapshotRoot);
  for (const f of opts.forbiddenRoots ?? []) {
    const forb = await realOrVirt(f);
    if (isIn(forb, snapRoot) || isIn(snapRoot, forb))
      throw new ThermiteError("FORBIDDEN", `Judge snapshot root overlaps forbidden root "${f}".`);
  }
  const [hiddenCases, visibleCases]: [Record<S, CampaignCase>, Record<S, CampaignCase>] = [{}, {}];
  for (const [k, c] of Object.entries(manifest.cases ?? {}))
    (c.hidden ? hiddenCases : visibleCases)[k] = c;
  const j2 = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const casesObj = { all: manifest.cases ?? {}, visible: visibleCases, hidden: hiddenCases };
  const files: Record<S, S> = { "manifest.json": j2(manifest), "cases.json": j2(casesObj) };
  for (const [rel, body] of Object.entries(opts.judgeFiles ?? {})) {
    const k = rel.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!k || k.includes("\0") || path.isAbsolute(k) || k.split("/").includes(".."))
      throw new ThermiteError("VALIDATION_ERROR", `Invalid judge file path: "${rel}".`);
    files[k] = body;
  }
  const [hash, names] = [createHash("sha256"), Object.keys(files).sort()];
  for (const k of names) hash.update(`${k}\0${files[k] ?? ""}\0`);
  const digest = `sha256:${hash.digest("hex")}`;
  const snapshotId = `snap_${digest.slice(7, 19)}_${randomBytes(4).toString("hex")}`;
  const dir = path.join(snapRoot, snapshotId);
  await fs.mkdir(dir, { recursive: true });
  const subs = new Set<S>();
  for (const k of names) {
    const tgt = path.resolve(dir, k);
    if (!isIn(dir, tgt)) throw new ThermiteError("VALIDATION_ERROR", `Judge escapes root: "${k}".`);
    for (let c = path.dirname(tgt); c !== dir && isIn(dir, c); c = path.dirname(c)) subs.add(c);
    await fs.mkdir(path.dirname(tgt), { recursive: true });
    await fs.writeFile(tgt, files[k] ?? "", "utf8");
    await fs.chmod(tgt, 0o444);
  }
  for (const d of [...subs].sort((a, b) => b.length - a.length)) await fs.chmod(d, 0o555);
  await fs.chmod(dir, 0o555);
  const cleanup = () => unlock(dir).then(() => fs.rm(dir, { recursive: true, force: true }));
  return { snapshotId, digest, dir, manifest, hiddenCases, visibleCases, cleanup };
}
function cleanMachineRes(m: MachineResourceAllocation): MachineResourceAllocation {
  const out: Record<string, unknown> = { machineId: m.machineId };
  if (m.cpuCores !== undefined) out.cpuCores = m.cpuCores;
  if (m.memoryMb !== undefined) out.memoryMb = m.memoryMb;
  if (m.gpuCount !== undefined) out.gpuCount = m.gpuCount;
  if (m.gpuMemoryMb !== undefined) out.gpuMemoryMb = m.gpuMemoryMb;
  if (m.deviceIds?.length) out.deviceIds = [...m.deviceIds];
  return out as MachineResourceAllocation;
}
function cleanResources(r: RunConfig["resources"] | undefined): RunConfig["resources"] {
  if (!r) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined) continue;
    if (k === "machines" && Array.isArray(v)) {
      const cleaned = (v as readonly MachineResourceAllocation[]).map(cleanMachineRes);
      if (cleaned.length) out.machines = cleaned;
    } else {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? (out as RunConfig["resources"]) : undefined;
}
function cleanBriefingEntry(b0: RunBriefingEntry): RunBriefingEntry {
  return {
    ...(b0.itemId !== undefined && { itemId: b0.itemId }),
    ...(b0.collectionId !== undefined && { collectionId: b0.collectionId }),
    title: b0.title,
    content: b0.content,
    ...(b0.kind !== undefined && { kind: b0.kind }),
    ...(b0.version !== undefined && { version: b0.version }),
  };
}
function cleanKb(k: RunKbConfig | undefined): RunKbConfig | undefined {
  if (!k) return undefined;
  const out: Record<string, unknown> = {};
  if (k.collectionId !== undefined) out.collectionId = k.collectionId;
  if (k.readableCollections?.length) out.readableCollections = [...k.readableCollections];
  if (k.ownRunOnly !== undefined) out.ownRunOnly = k.ownRunOnly;
  if (k.briefing?.length) out.briefing = k.briefing.map(cleanBriefingEntry);
  return Object.keys(out).length ? (out as RunKbConfig) : undefined;
}
export function manifestToRunConfig(m: CampaignManifest, ov?: Partial<RunConfig>): RunConfig {
  const lim = m.limits;
  const ks = ["maxTurns", "maxAttempts", "maxDurationMs", "maxSpendUsd"] as const;
  const rc = Object.fromEntries(ks.flatMap((k) => (lim?.[k] !== undefined ? [[k, lim[k]]] : [])));
  const to = lim?.timeoutMs !== undefined ? { defaultJobTimeoutMs: lim.timeoutMs } : {};
  const bc = Object.keys(rc).length ? { caps: rc } : {};
  const baseRes = cleanResources(m.resources);
  const br = baseRes ? { resources: baseRes } : {};
  const baseModels =
    m.model || m.models
      ? patchRunModelConfig(m.model ? { default: m.model } : undefined, m.models ?? {})
      : undefined;
  const bm = baseModels ? { models: baseModels } : {};
  const baseKb = cleanKb(m.knowledge);
  const bk = baseKb ? { kb: baseKb } : {};
  const base: RunConfig = {
    mode: m.mode,
    live: m.live,
    gitPolicy: { ...m.git },
    ...to,
    ...bc,
    ...br,
    ...bm,
    ...bk,
  };
  if (!ov) return base;
  const pairs = Object.entries(ov).filter(([, v]) => v !== undefined);
  const cl = Object.fromEntries(pairs) as Partial<RunConfig>;
  const { resources: clResRaw, models: clModels, kb: clKbRaw, ...clRest } = cl;
  const caps = cl.caps || base.caps ? { caps: { ...base.caps, ...cl.caps } } : {};
  const ovRes = cleanResources(clResRaw);
  const mergedRes = baseRes || ovRes ? { ...baseRes, ...ovRes } : undefined;
  const mergedModels = clModels ? patchRunModelConfig(baseModels, clModels) : baseModels;
  const ovKb = cleanKb(clKbRaw);
  const mergedKb = baseKb || ovKb ? { ...baseKb, ...ovKb } : undefined;
  return {
    ...base,
    ...clRest,
    gitPolicy: cl.gitPolicy ?? base.gitPolicy,
    ...caps,
    ...(mergedRes ? { resources: mergedRes } : {}),
    ...(mergedModels ? { models: mergedModels } : {}),
    ...(mergedKb ? { kb: mergedKb } : {}),
  };
}
