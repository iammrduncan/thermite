import { z } from "zod";
import {
  ARTIFACT_DIGEST_RE,
  ARTIFACT_PROVIDER_ID_RE,
  CampaignBuildCacheInputSchema,
  CampaignBuildCacheSchema,
  CampaignRuntimeInputSchema,
  CampaignRuntimeMountSchema,
  CampaignRuntimeSchema,
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  isValidBuildCacheMountPath,
  isValidHiddenMountAt,
  isValidRuntimeMountTarget,
  isValidSafeVolumeName,
  JudgeConfigSchema,
  JudgeHiddenRepoSchema,
  JudgeHiddenSchema,
  JudgeSystem1Schema,
  MAX_DOCKERFILE_INLINE_BYTES,
  MAX_RUNTIME_GUIDANCE_CHARS,
  ModelSpecSchema,
  normalizeCampaignRuntime,
  OCI_IMAGE_REF_RE,
  ResearchConfigSchema,
  ResearchQuestionSpecSchema,
  ResourcePoolEntrySchema,
  RUNTIME_MOUNT_PREFIXES,
  RunModelConfigSchema,
  RunParallelismConfigSchema,
  SAFE_VOLUME_NAME_RE,
} from "../api/actions.ts";
import { ThermiteError } from "../errors.ts";
import {
  type MachineResourceAllocation,
  type ModelSpec,
  patchRunModelConfig,
  type ResearchQuestionSpec,
  type RunBriefingEntry,
  type RunConfig,
  type RunKbConfig,
  type RunMode,
} from "../machine/index.ts";
import {
  type CampaignExtensionOverride,
  CampaignExtensionOverrideSchema,
  type CampaignExtensions,
  CampaignExtensionsSchema,
} from "../plugin/agent-extensions.ts";
import { type CampaignPlugin, resolveModeRuntimeRequirements } from "../plugin/types.ts";

export type { CampaignExtensionOverride, CampaignExtensions };
export {
  ARTIFACT_DIGEST_RE,
  ARTIFACT_PROVIDER_ID_RE,
  CampaignBuildCacheInputSchema,
  CampaignBuildCacheSchema,
  CampaignExtensionOverrideSchema,
  CampaignExtensionsSchema,
  CampaignRuntimeInputSchema,
  CampaignRuntimeMountSchema,
  CampaignRuntimeSchema,
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  isValidBuildCacheMountPath,
  isValidHiddenMountAt,
  isValidRuntimeMountTarget,
  isValidSafeVolumeName,
  JudgeConfigSchema,
  JudgeHiddenRepoSchema,
  JudgeHiddenSchema,
  JudgeSystem1Schema,
  MAX_DOCKERFILE_INLINE_BYTES,
  MAX_RUNTIME_GUIDANCE_CHARS,
  normalizeCampaignRuntime,
  OCI_IMAGE_REF_RE,
  ResearchConfigSchema,
  ResearchQuestionSpecSchema,
  ResourcePoolEntrySchema,
  RUNTIME_MOUNT_PREFIXES,
  RunParallelismConfigSchema,
  SAFE_VOLUME_NAME_RE,
};

type R<T> = Readonly<T>;
type S = string;
type Obj = Record<S, unknown>;
type Line = R<{ ln: number; indent: number; text: S; blockValue?: S }>;
type Cur = { readonly s: S; p: number; readonly ln: number };

const NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const SAFE_PLAIN_RE = /^[A-Za-z0-9._/@+-]+$/;
const SAFE_GIT_BASE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;
const BLOCK_SCALAR_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/;
const PINNED_DIGEST_RE = /@sha256:[a-f0-9]{64}$/;
const MODES = new Set<RunMode>(["hill_climb", "goal", "research"]);
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BAD_EDITABLE_SEG = new Set(["", ".", "..", ".git", ".thermite"]);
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
    else if (col === -1)
      out.push(l.blockValue !== undefined ? l.blockValue : parseInline(rest, l.ln));
    else {
      const kInd = l.indent + l.text.length - l.text.slice(1).trimStart().length;
      const [k, vr] = [blockKey(rest.slice(0, col).trim(), l.ln), rest.slice(col + 1).trim()];
      const sub = !vr && nxt && (nxt.indent > kInd || (nxt.indent === kInd && isSeq(nxt.text)));
      const val =
        l.blockValue !== undefined
          ? l.blockValue
          : vr
            ? parseInline(vr, l.ln)
            : sub
              ? child(ls, cur, nxt)
              : null;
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
    out[k] =
      l.blockValue !== undefined
        ? l.blockValue
        : rest
          ? parseInline(rest, l.ln)
          : noCh
            ? null
            : child(ls, cur, nxt);
  }
  return out;
}
function matchBlockScalarLine(
  indent: number,
  text: S,
): {
  style: "|" | ">";
  chomp: "" | "-" | "+";
  explicitIndent: number;
  parentIndent: number;
} | null {
  let candidate = "";
  let parentIndent = indent;
  if (isSeq(text)) {
    const seqRest = text.slice(1).trim();
    if (!seqRest || seqRest[0] === "{" || seqRest[0] === "[") return null;
    const col = findColon(seqRest);
    if (col === -1) {
      candidate = seqRest;
      parentIndent = indent;
    } else {
      candidate = seqRest.slice(col + 1).trim();
      parentIndent = indent + text.length - text.slice(1).trimStart().length;
    }
  } else {
    const col = findColon(text);
    if (col === -1) return null;
    candidate = text.slice(col + 1).trim();
  }
  const m = BLOCK_SCALAR_RE.exec(candidate);
  if (!m) return null;
  const style = (m[1] ?? "|") as "|" | ">";
  const chomp = (m[2] ?? m[5] ?? "") as "" | "-" | "+";
  const explicitIndent = Number(m[3] ?? m[4] ?? 0);
  return { style, chomp, explicitIndent, parentIndent };
}
function consumeBlockScalar(
  rawLines: readonly S[],
  startIdx: number,
  meta: { style: "|" | ">"; chomp: "" | "-" | "+"; explicitIndent: number; parentIndent: number },
): { value: S; nextIdx: number } {
  const items: { blank: boolean; raw: S; spaces: number }[] = [];
  let contentIndent: number | null =
    meta.explicitIndent > 0 ? meta.parentIndent + meta.explicitIndent : null;
  let j = startIdx;
  while (j < rawLines.length) {
    const raw = rawLines[j] ?? "";
    let sp = 0;
    while (sp < raw.length && raw[sp] === " ") sp += 1;
    const isBlank = raw.trim().length === 0;
    if (!isBlank && raw[sp] === "\t" && (contentIndent === null || sp < contentIndent))
      throw yErr(j + 1, "Tabs are not allowed in indentation.");
    if (isBlank) {
      items.push({ blank: true, raw, spaces: sp });
      j += 1;
      continue;
    }
    if (sp <= meta.parentIndent) break;
    if (contentIndent === null) contentIndent = sp;
    else if (sp < contentIndent) throw yErr(j + 1, "Invalid indentation in block scalar.");
    items.push({ blank: false, raw, spaces: sp });
    j += 1;
  }
  let lastNonBlank = items.length - 1;
  while (lastNonBlank >= 0 && items[lastNonBlank]?.blank) lastNonBlank -= 1;
  if (lastNonBlank < 0) {
    return { value: meta.chomp === "+" ? "\n".repeat(items.length) : "", nextIdx: j };
  }
  const baseIndent = contentIndent ?? meta.parentIndent + 1;
  const bodyLines = items.slice(0, lastNonBlank + 1).map((it) => {
    if (it.blank) return it.spaces > baseIndent ? it.raw.slice(baseIndent) : "";
    return it.raw.slice(baseIndent);
  });
  let body: S;
  if (meta.style === "|") {
    body = bodyLines.join("\n");
  } else {
    body = "";
    for (let k = 0; k < bodyLines.length; k += 1) {
      const cur = bodyLines[k] ?? "";
      if (k === 0) {
        body = cur;
        continue;
      }
      const prev = bodyLines[k - 1] ?? "";
      const curMore = cur.startsWith(" ") || cur.startsWith("\t");
      const prevMore = prev.startsWith(" ") || prev.startsWith("\t");
      if (cur === "" || prev === "" || curMore || prevMore) body += `\n${cur}`;
      else body += ` ${cur}`;
    }
  }
  const trailingBlanks = items.length - 1 - lastNonBlank;
  const suffix =
    meta.chomp === "-" ? "" : meta.chomp === "+" ? `\n${"\n".repeat(trailingBlanks)}` : "\n";
  return { value: `${body}${suffix}`, nextIdx: j };
}
export function parseSimpleYaml(src: S): Record<S, unknown> {
  const ls: Line[] = [];
  const rawLines = src.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; ) {
    const raw = rawLines[i] ?? "";
    if (/^[ \t]*\t/.test(raw)) throw yErr(i + 1, "Tabs are not allowed in indentation.");
    const ci = scan(raw, (ch, x) => ch === "#" && (x === 0 || /\s/.test(raw[x - 1] ?? "")));
    const c = (ci === -1 ? raw : raw.slice(0, ci)).trimEnd();
    if (!c.trim()) {
      i += 1;
      continue;
    }
    const indent = c.length - c.trimStart().length;
    const text = c.trim();
    const blockMeta = matchBlockScalarLine(indent, text);
    if (blockMeta) {
      const consumed = consumeBlockScalar(rawLines, i + 1, blockMeta);
      ls.push({ ln: i + 1, indent, text, blockValue: consumed.value });
      i = consumed.nextIdx;
      continue;
    }
    ls.push({ ln: i + 1, indent, text });
    i += 1;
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

export function yamlScalar(v: string | number | boolean | null): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "0";
  if (
    v.length > 0 &&
    SAFE_PLAIN_RE.test(v) &&
    v !== "true" &&
    v !== "false" &&
    v !== "null" &&
    v !== "~" &&
    !NUM_RE.test(v)
  ) {
    return v;
  }
  return JSON.stringify(v);
}

function yamlFlowVal(v: unknown): string {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return yamlScalar(v);
  if (Array.isArray(v)) return `[${v.map(yamlFlowVal).join(", ")}]`;
  if (isObj(v)) return yamlFlowObj(v);
  return "null";
}

export function yamlFlowObj(obj: R<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const keyOut = SAFE_PLAIN_RE.test(k) ? k : JSON.stringify(k);
    parts.push(`${keyOut}: ${yamlFlowVal(v)}`);
  }
  return `{ ${parts.join(", ")} }`;
}

export function normalizeEditablePath(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.includes("\0")) return "";
  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  if (collapsed === "." || /^(?:\.\/)+$/.test(collapsed)) return "**";
  const strippedLeading = collapsed.replace(/^(?:\.\/)+/, "");
  if (!strippedLeading || strippedLeading.startsWith("/")) return "";
  const trailingSlash = strippedLeading.endsWith("/");
  const withoutTrailing = strippedLeading.replace(/\/+$/, "");
  if (!withoutTrailing) return "";
  if (withoutTrailing === "**" || withoutTrailing === ".") return "**";
  if (withoutTrailing.split("/").some((seg) => BAD_EDITABLE_SEG.has(seg.toLowerCase()))) return "";
  if (trailingSlash && !withoutTrailing.endsWith("/**")) return `${withoutTrailing}/**`;
  return withoutTrailing;
}

export function normalizeEditablePaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeEditablePath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function validateEditablePaths(
  paths: readonly string[],
): R<{ valid: boolean; normalized: string[]; invalid: string[] }> {
  const normalized: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeEditablePath(raw);
    if (!norm) {
      invalid.push(raw);
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      normalized.push(norm);
    }
  }
  return { valid: invalid.length === 0, normalized, invalid };
}

export function isDefaultEditablePaths(paths: readonly string[]): boolean {
  if (paths.length === 0) return true;
  return paths.every((p) => !p.trim() || normalizeEditablePath(p) === "**");
}

const isHttp = (v: S) => /^https?:\/\//i.test(v) && URL.canParse(v);
const [ne, opt, b] = [z.string().min(1), z.string().min(1).optional(), z.boolean()];
const [n, o, en, arr] = [z.number(), z.object, z.enum, z.array];
const [pos, pi, nn] = [n.positive().optional(), n.int().positive().optional(), n.nonnegative()];
const CaseS = o({ hidden: b.optional() }).catchall(z.unknown());
const G_ACT = en(["push", "pr", "tag", "none"]).default("none");
const GitS = o({ onChampion: G_ACT, branch: opt, base: opt });
const L1 = { memoryMb: pos, timeoutMs: pos, maxTurns: pi, maxAttempts: pi };
const LimS = o({ ...L1, maxDurationMs: pos, maxSpendUsd: pos, maxFailedAttempts: pi });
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
  pools: arr(ResourcePoolEntrySchema)
    .min(1)
    .max(64)
    .refine(
      (ps) => new Set(ps.map((p) => p.poolId)).size === ps.length,
      "Duplicate poolId in resources.pools",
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
const MaxBlocksS = z.union([z.literal(4), z.literal(6), z.literal(8)], {
  message: "score.maxBlocks must be 4, 6, or 8.",
});
const ScoreS = o({
  ...S1,
  scale: en(["ratio", "diff"]).default("ratio"),
  deterministic: b.default(false),
  minEffect: nn.default(0.03),
  equivalenceBand: nn.optional(),
  maxBlocks: MaxBlocksS.optional(),
  target: n.finite().optional(),
  targetOp: en(["<", "<=", ">", ">=", "=="]).optional(),
}).superRefine((v, ctx) => {
  if (v.targetOp !== undefined && v.target === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["targetOp"],
      message: "score.targetOp requires score.target.",
    });
  }
});
const G1 = { id: ne, run: ne, metric: opt, op: en(["<", "<=", ">", ">=", "=="]).optional() };
const GoalS = o({
  ...G1,
  value: n.finite().optional(),
  review: b.optional(),
  watchPaths: arr(ne).max(64).optional(),
  dependsOn: arr(ne).max(64).optional(),
  kind: en(["deterministic", "llm", "hybrid"]).optional(),
  rubric: z.string().max(8_000).optional(),
  judgeId: opt,
  hidden: b.optional(),
  timeoutMs: pos,
  continueOnFail: b.optional(),
}).superRefine((g, ctx) => {
  const count = [g.metric !== undefined, g.op !== undefined, g.value !== undefined].filter(
    Boolean,
  ).length;
  if (count !== 0 && count !== 3) {
    ctx.addIssue({
      code: "custom",
      path: ["metric"],
      message: 'Goal threshold requires all three of "metric", "op", and "value", or none.',
    });
  }
});
const SeedS = z.string().refine(isHttp, "Seed URL must use http:// or https://.");
const DEF_SC = {
  metric: "time_s",
  direction: "min" as const,
  scale: "ratio" as const,
  deterministic: false,
  minEffect: 0.03,
};
export function isValidGitBaseRef(ref: string): boolean {
  if (typeof ref !== "string" || ref.length < 1 || ref.length > 256) return false;
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (
    ref.startsWith("-") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("/.") ||
    ref.includes("@{") ||
    /[\s\\*?[\]]/.test(ref)
  ) {
    return false;
  }
  return SAFE_GIT_BASE_REF_RE.test(ref);
}

const BaseRefS = z
  .string()
  .min(1)
  .max(256)
  .refine(
    isValidGitBaseRef,
    "Invalid base_ref. Use a valid Git branch, tag, or commit SHA (1-256 chars; no leading '-', whitespace, control chars, '..', '@{', or glob chars).",
  )
  .optional();
const MODE = en(["hill_climb", "goal", "research"]).default("hill_climb");
const M1 = {
  name: ne,
  mode: MODE,
  repo: opt,
  kit: opt,
  baseRef: BaseRefS,
  device: ne.default("cpu"),
};
const M2 = { editable_paths: arr(ne).default(["**"]), live: b.default(false) };
const M3 = {
  runtime: CampaignRuntimeSchema.optional(),
  git: GitS.default({ onChampion: "none" }),
  requireRemotePush: b.optional(),
  limits: LimS.optional(),
  resources: ResS.optional(),
  parallelism: RunParallelismConfigSchema.optional(),
  build: opt,
};
const M4 = {
  run: opt,
  check: opt,
  buildWatchPaths: arr(ne).max(64).optional(),
  checkWatchPaths: arr(ne).max(64).optional(),
  cases: z.record(ne, CaseS).optional(),
};
const M5 = {
  score: ScoreS.default(DEF_SC),
  scoreExplicit: b.optional(),
  goals: arr(GoalS).optional(),
  goalValidation: en(["affected", "all"]).optional(),
  globalTriggerPaths: arr(ne).max(64).optional(),
  judge: JudgeConfigSchema.optional(),
};
const M6 = {
  reviewPanel: b.optional(),
  topic: opt,
  thesis: opt,
  questions: arr(z.union([ne, ResearchQuestionSpecSchema]))
    .max(64)
    .optional(),
  research: ResearchConfigSchema.optional(),
};
const M7 = {
  seeds: arr(SeedS).optional(),
  maxRounds: pi,
  teacherIntervalMs: n
    .int()
    .nonnegative()
    .max(7 * 86_400_000)
    .optional(),
};
const M8 = { model: ModelSpecSchema.optional(), models: RunModelConfigSchema.optional() };
const M9 = {
  objective: opt,
  secondaryMetrics: arr(MetricSpecS).optional(),
  tertiaryMetrics: arr(MetricSpecS).optional(),
  informationalMetrics: arr(MetricSpecS).optional(),
  guards: arr(GuardMetricS).optional(),
  knowledge: KnowledgeS.optional(),
  extensions: CampaignExtensionsSchema.optional(),
};
const M_AL =
  "providerKind:provider_kind providerId:provider_id modelId:model_id modelId:model".split(" ");
const M_DROP = new Set("provider_kind provider_id model_id model".split(" "));
const al = (d: Obj, ...ps: S[]) => {
  const r: Obj = { ...d };
  for (const p of ps) {
    const [t = "", f = ""] = p.split(":");
    if (r[t] === undefined && r[f] !== undefined) r[t] = r[f];
  }
  return r;
};
const normSpec = (v: unknown): unknown =>
  typeof v === "string"
    ? { modelId: v.trim() }
    : isObj(v)
      ? Object.fromEntries(Object.entries(al(v, ...M_AL)).filter(([k]) => !M_DROP.has(k)))
      : v;
export function collectLegacyRoleWarnings(raw: unknown): S[] {
  if (!isObj(raw)) return [];
  const out: S[] = [];
  const models = isObj(raw.models) ? raw.models : undefined;
  if (models) {
    if (isObj(models.roles) && Object.hasOwn(models.roles, "planner")) {
      out.push(
        'Deprecated "models.roles.planner" was stripped (Planner role has been removed; use Worker and periodic Teacher).',
      );
    }
    if (isObj(models.advisors) && Object.hasOwn(models.advisors, "strategist")) {
      out.push(
        'Deprecated "models.advisors.strategist" was stripped (Strategist role has been removed; use periodic Teacher).',
      );
    }
  }
  return out;
}

const normAdvisors = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const o1: Obj = { ...v };
  delete o1.strategist;
  if (o1.combinerEnabled === undefined && o1.combiner_enabled !== undefined)
    o1.combinerEnabled = o1.combiner_enabled;
  delete o1.combiner_enabled;
  if (o1.combiner === undefined && o1.merged_by !== undefined) o1.combiner = o1.merged_by;
  delete o1.merged_by;
  if (typeof o1.combiner === "boolean") {
    if (o1.combiner === false || o1.combinerEnabled === undefined) o1.combinerEnabled = o1.combiner;
    delete o1.combiner;
  } else if (o1.combiner !== undefined) o1.combiner = normSpec(o1.combiner);
  if (o1.teachers === undefined && o1.teacher !== undefined)
    o1.teachers = Array.isArray(o1.teacher) ? o1.teacher : [o1.teacher];
  delete o1.teacher;
  if (Array.isArray(o1.teachers)) o1.teachers = o1.teachers.map(normSpec);
  for (const k of ["auditor", "reviewer"]) if (o1[k] !== undefined) o1[k] = normSpec(o1[k]);
  return o1;
};
const normModels = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const o1: Obj = { ...v };
  for (const k of ["default", "fallback"]) if (o1[k] !== undefined) o1[k] = normSpec(o1[k]);
  if (isObj(o1.roles)) {
    const cleanRoles: Obj = {};
    for (const [mk, mv] of Object.entries(o1.roles)) {
      if (mk === "planner") continue;
      cleanRoles[mk] = normSpec(mv);
    }
    if (Object.keys(cleanRoles).length) o1.roles = cleanRoles;
    else delete o1.roles;
  }
  if (isObj(o1.lanes)) {
    o1.lanes = Object.fromEntries(Object.entries(o1.lanes).map(([mk, mv]) => [mk, normSpec(mv)]));
  }
  if (o1.advisors !== undefined) {
    const cleanAdv = normAdvisors(o1.advisors);
    if (isObj(cleanAdv) && Object.keys(cleanAdv).length === 0) delete o1.advisors;
    else o1.advisors = cleanAdv;
  }
  return o1;
};
const normGoal = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const g = al(
    v,
    "watchPaths:watch_paths",
    "dependsOn:depends_on",
    "judgeId:judge_id",
    "timeoutMs:timeout_ms",
    "continueOnFail:continue_on_fail",
  );
  delete g.watch_paths;
  delete g.depends_on;
  delete g.judge_id;
  delete g.timeout_ms;
  delete g.continue_on_fail;
  return g;
};
const normJudge = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const j = al(v, "system1:system_1");
  delete j.system_1;
  if (isObj(j.hidden)) {
    const h = al(j.hidden, "hiddenFeedback:hidden_feedback");
    delete h.hidden_feedback;
    if (isObj(h.repo)) {
      const rp = al(h.repo, "credentialId:credential_id", "mountAt:mount_at");
      delete rp.credential_id;
      delete rp.mount_at;
      h.repo = rp;
    }
    j.hidden = h;
  }
  if (isObj(j.system1)) {
    const s1 = al(
      j.system1,
      "judgeId:judge_id",
      "passThreshold:pass_threshold",
      "failThreshold:fail_threshold",
    );
    delete s1.judge_id;
    delete s1.pass_threshold;
    delete s1.fail_threshold;
    j.system1 = s1;
  }
  return j;
};
const normDeviceFraction = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const d = al(
    v,
    "deviceId:device_id",
    "gpuShare:gpu_share",
    "gpuMilliShare:gpu_milli_share",
    "gpuMemoryMb:gpu_memory_mb",
    "isolationPreference:isolation_preference",
  );
  delete d.device_id;
  delete d.gpu_share;
  delete d.gpu_milli_share;
  delete d.gpu_memory_mb;
  delete d.isolation_preference;
  return d;
};
const normPoolEntry = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const p = al(
    v,
    "poolId:pool_id",
    "machineId:machine_id",
    "cpuCores:cpu_cores",
    "cpuSet:cpu_set",
    "cpuCoreClass:cpu_core_class",
    "cpuSmtPolicy:cpu_smt_policy",
    "memoryMb:memory_mb",
    "diskMb:disk_mb",
    "gpuShare:gpu_share",
    "gpuMemoryMb:gpu_memory_mb",
    "deviceIds:device_ids",
    "attachedDevices:attached_devices",
    "isolationPreference:isolation_preference",
  );
  delete p.pool_id;
  delete p.machine_id;
  delete p.cpu_cores;
  delete p.cpu_set;
  delete p.cpu_core_class;
  delete p.cpu_smt_policy;
  delete p.memory_mb;
  delete p.disk_mb;
  delete p.gpu_share;
  delete p.gpu_memory_mb;
  delete p.device_ids;
  delete p.attached_devices;
  delete p.isolation_preference;
  if (typeof p.cpuSet === "number" && Number.isInteger(p.cpuSet) && p.cpuSet >= 0) {
    p.cpuSet = String(p.cpuSet);
  }
  if (isObj(p.role)) {
    const roleObj = al(p.role, "laneId:lane_id");
    delete roleObj.lane_id;
    p.role = roleObj;
  }
  if (Array.isArray(p.devices)) p.devices = p.devices.map(normDeviceFraction);
  return p;
};
const normDemand = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const d = al(
    v,
    "cpuCores:cpu_cores",
    "memoryMb:memory_mb",
    "diskMb:disk_mb",
    "gpuShare:gpu_share",
    "gpuMemoryMb:gpu_memory_mb",
    "attachedDevices:attached_devices",
    "exclusiveDevice:exclusive_device",
  );
  delete d.cpu_cores;
  delete d.memory_mb;
  delete d.disk_mb;
  delete d.gpu_share;
  delete d.gpu_memory_mb;
  delete d.attached_devices;
  delete d.exclusive_device;
  return d;
};
const normParallelism = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const p = al(
    v,
    "workerLanes:worker_lanes",
    "judgeConcurrency:judge_concurrency",
    "experimentDemand:experiment_demand",
    "workerDemand:worker_demand",
    "judgeDemand:judge_demand",
    "laneSubmitPolicy:lane_submit_policy",
    "allowSharedJudgeTiming:allow_shared_judge_timing",
    "submissionGate:submission_gate",
    "workerMaxRegressionPct:worker_max_regression_pct",
    "workerProbe:worker_probe",
  );
  delete p.worker_lanes;
  delete p.judge_concurrency;
  delete p.experiment_demand;
  delete p.worker_demand;
  delete p.judge_demand;
  delete p.lane_submit_policy;
  delete p.allow_shared_judge_timing;
  delete p.submission_gate;
  delete p.worker_max_regression_pct;
  delete p.worker_probe;
  if (p.experimentDemand !== undefined) p.experimentDemand = normDemand(p.experimentDemand);
  if (p.workerDemand !== undefined) p.workerDemand = normDemand(p.workerDemand);
  if (p.judgeDemand !== undefined) p.judgeDemand = normDemand(p.judgeDemand);
  return p;
};
const normResearchQuestion = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const q = al(v, "targetGrade:target_grade", "proposedBy:proposed_by");
  delete q.target_grade;
  delete q.proposed_by;
  return q;
};
const normResearchConfig = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const r = al(
    v,
    "minDurationMs:min_duration_ms",
    "noProgressCooldownMs:no_progress_cooldown_ms",
    "targetGrade:target_grade",
    "allowAgentProposedQuestions:allow_agent_proposed_questions",
    "outputKind:output_kind",
  );
  delete r.min_duration_ms;
  delete r.no_progress_cooldown_ms;
  delete r.target_grade;
  delete r.allow_agent_proposed_questions;
  delete r.output_kind;
  if (Array.isArray(r.questions)) r.questions = r.questions.map(normResearchQuestion);
  return r;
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
  if (Array.isArray(r.pools)) r.pools = r.pools.map(normPoolEntry);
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
const normExtensionOverride = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const o1 = al(
    v,
    "inheritWorkspaceDefaults:inherit_workspace_defaults",
    "disabledIds:disabled_ids",
    "enabledIds:enabled_ids",
    "roleOverrides:role_overrides",
  );
  delete o1.inherit_workspace_defaults;
  delete o1.disabled_ids;
  delete o1.enabled_ids;
  delete o1.role_overrides;
  return o1;
};
const normExtensions = (v: unknown): unknown => {
  if (!isObj(v)) return v;
  const out: Obj = {};
  for (const [k, val] of Object.entries(v)) out[k] = normExtensionOverride(val);
  return out;
};
const normManifest = (i: unknown) => {
  if (!isObj(i)) return i;
  const o1 = al(
    i,
    "device:target",
    "baseRef:base_ref",
    "editable_paths:editablePaths",
    "reviewPanel:review_panel",
    "maxRounds:max_rounds",
    "secondaryMetrics:secondary_metrics",
    "tertiaryMetrics:tertiary_metrics",
    "informationalMetrics:informational_metrics",
    "guards:guard_metrics",
    "knowledge:kb",
    "goalValidation:goal_validation",
    "globalTriggerPaths:global_trigger_paths",
    "buildWatchPaths:build_watch_paths",
    "checkWatchPaths:check_watch_paths",
    "teacherIntervalMs:teacher_interval_ms",
    "requireRemotePush:require_remote_push",
  );
  delete o1.base_ref;
  delete o1.goal_validation;
  delete o1.global_trigger_paths;
  delete o1.build_watch_paths;
  delete o1.check_watch_paths;
  delete o1.teacher_interval_ms;
  delete o1.require_remote_push;
  delete o1.informational_metrics;
  if (o1.mode === "research" && o1.objective === undefined && typeof o1.topic === "string") {
    o1.objective = o1.topic;
  }
  if (Array.isArray(o1.goals)) o1.goals = o1.goals.map(normGoal);
  if (Array.isArray(o1.questions)) o1.questions = o1.questions.map(normResearchQuestion);
  if (o1.research === null) delete o1.research;
  else if (o1.research !== undefined) o1.research = normResearchConfig(o1.research);
  if (o1.judge === null) delete o1.judge;
  else if (o1.judge !== undefined) o1.judge = normJudge(o1.judge);
  if (
    o1.editable_paths === null ||
    (Array.isArray(o1.editable_paths) && o1.editable_paths.length === 0)
  )
    delete o1.editable_paths;
  if (o1.score !== undefined && o1.score !== null && o1.scoreExplicit === undefined)
    o1.scoreExplicit = true;
  if (isObj(o1.git)) o1.git = al(o1.git, "onChampion:on_champion");
  if (isObj(o1.score)) {
    const sc = al(
      o1.score,
      "minEffect:min_effect",
      "equivalenceBand:equivalence_band",
      "maxBlocks:max_blocks",
      "targetOp:target_op",
      "scale:score_scale",
      "deterministic:is_deterministic",
    );
    delete sc.target_op;
    delete sc.score_scale;
    delete sc.is_deterministic;
    o1.score = sc;
  }
  if (isObj(o1.limits)) {
    const lm = al(
      o1.limits,
      "memoryMb:memory_mb",
      "timeoutMs:timeout_ms",
      "maxTurns:max_turns",
      "maxAttempts:max_attempts",
      "maxDurationMs:max_duration_ms",
      "maxSpendUsd:max_spend_usd",
      "maxFailedAttempts:max_failed_attempts",
    );
    delete lm.max_failed_attempts;
    o1.limits = lm;
  }
  if (o1.runtime === null) delete o1.runtime;
  else if (o1.runtime !== undefined) o1.runtime = normalizeCampaignRuntime(o1.runtime);
  if (o1.resources !== undefined) o1.resources = normResources(o1.resources);
  if (o1.parallelism === null) delete o1.parallelism;
  else if (o1.parallelism !== undefined) o1.parallelism = normParallelism(o1.parallelism);
  if (o1.secondaryMetrics !== undefined) o1.secondaryMetrics = normMetrics(o1.secondaryMetrics);
  if (o1.tertiaryMetrics !== undefined) o1.tertiaryMetrics = normMetrics(o1.tertiaryMetrics);
  if (o1.informationalMetrics !== undefined)
    o1.informationalMetrics = normMetrics(o1.informationalMetrics);
  if (o1.informationalMetrics !== undefined && o1.tertiaryMetrics === undefined) {
    o1.tertiaryMetrics = o1.informationalMetrics;
  } else if (o1.tertiaryMetrics !== undefined && o1.informationalMetrics === undefined) {
    o1.informationalMetrics = o1.tertiaryMetrics;
  }
  if (o1.knowledge !== undefined) o1.knowledge = normKnowledge(o1.knowledge);
  if (o1.extensions === null) delete o1.extensions;
  else if (o1.extensions !== undefined) o1.extensions = normExtensions(o1.extensions);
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
export type CampaignGoal = z.output<typeof GoalS>;
export type CampaignManifest = z.output<typeof CampaignManifestSchema>;

/**
 * Pure Sans-I/O Goal dependency DAG validator (REQ-113):
 * rejects self-dependencies, unknown goal IDs, public goals depending on `hidden: true` goals,
 * and cycles (reporting the exact cycle path via 3-color DFS).
 */
export function validateGoalDependencies(
  goals?: readonly Pick<CampaignGoal, "id" | "dependsOn" | "hidden">[],
): S[] {
  if (!goals?.length) return [];
  const errors: S[] = [];
  const byId = new Map<string, Pick<CampaignGoal, "id" | "dependsOn" | "hidden">>();
  for (const g of goals) {
    byId.set(g.id, g);
  }
  for (const g of goals) {
    if (!g.dependsOn?.length) continue;
    for (const depId of g.dependsOn) {
      if (depId === g.id) {
        errors.push(`Goal "${g.id}" cannot depend on itself.`);
        continue;
      }
      const dep = byId.get(depId);
      if (!dep) {
        errors.push(`Goal "${g.id}" depends on unknown goal "${depId}".`);
        continue;
      }
      if (g.hidden !== true && dep.hidden === true) {
        errors.push(`Public goal "${g.id}" cannot depend on hidden goal "${depId}".`);
      }
    }
  }
  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = done)
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const stackIdx = new Map<string, number>();
  const reportedCycles = new Set<string>();
  const visit = (id: string): void => {
    color.set(id, 1);
    stackIdx.set(id, stack.length);
    stack.push(id);
    const goal = byId.get(id);
    for (const depId of goal?.dependsOn ?? []) {
      if (depId === id || !byId.has(depId)) continue;
      const c = color.get(depId) ?? 0;
      if (c === 1) {
        const start = stackIdx.get(depId) ?? 0;
        const cyclePath = [...stack.slice(start), depId].join(" -> ");
        if (!reportedCycles.has(cyclePath)) {
          reportedCycles.add(cyclePath);
          errors.push(`Cyclic goal dependency detected: ${cyclePath}.`);
        }
      } else if (c === 0) {
        visit(depId);
      }
    }
    stack.pop();
    stackIdx.delete(id);
    color.set(id, 2);
  };
  for (const g of goals) {
    if ((color.get(g.id) ?? 0) === 0) visit(g.id);
  }
  return errors;
}
export type ParsedCampaignResult = R<{
  valid: boolean;
  mode: RunMode;
  manifest?: CampaignManifest;
  errors: S[];
  warnings: S[];
}>;

const failYaml = (errors: S[], mode: RunMode = "hill_climb"): ParsedCampaignResult => ({
  valid: false,
  mode,
  errors,
  warnings: [],
});

export function isUnpinnedRuntimeImage(image: string): boolean {
  return !PINNED_DIGEST_RE.test(image.trim());
}

export function validateManifestRuntimeWarnings(m: Pick<RawManifest, "runtime">): S[] {
  const rt = m.runtime;
  if (!rt) return [];
  const out: S[] = [];
  if (rt.image && isUnpinnedRuntimeImage(rt.image)) {
    out.push(
      `Runtime image "${rt.image}" is not pinned by @sha256 digest and may drift across machines.`,
    );
  }
  if (rt.env && Object.hasOwn(rt.env, "PYTHONPATH")) {
    out.push(
      'runtime.env overrides "PYTHONPATH"; verify this does not shadow container Python libraries.',
    );
  }
  if (rt.tmpfsExec) {
    out.push("runtime.tmpfs_exec is enabled (executable /tmp inside container wall).");
  }
  if (rt.hostEnvAllowlist?.length) {
    out.push(
      "runtime.host_env_allowlist is honored only under --wall host and intersected with runner allowedHostEnv.",
    );
  }
  return out;
}

export function isPathBlockedByRuntime(
  relPath: string,
  manifest?: Pick<RawManifest, "runtime"> | null,
): boolean {
  const df = manifest?.runtime?.dockerfile;
  if (!df) return false;
  const clean = (p: string) =>
    p
      .trim()
      .replaceAll("\\", "/")
      .replace(/\/{2,}/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "")
      .toLowerCase();
  const target = clean(relPath);
  const blocked = clean(df);
  if (!target || !blocked) return false;
  return target === blocked || target.startsWith(`${blocked}/`);
}

const MAX_OV_LEN = 512;
const SCRIPT_EXT_RE =
  /\.(?:sh|bash|zsh|ksh|ash|py|mjs|cjs|js|ts|mts|cts|rb|pl|awk|lua|ps1|mk|cmake)$/i;
const SCRIPT_BASES = new Set([
  "makefile",
  "gnumakefile",
  "cmakelists.txt",
  "justfile",
  "rakefile",
  "conftest.py",
]);
const INTERP_RE =
  /^(?:python(?:\d+(?:\.\d+)*)?|pypy3?|node|deno|bun|tsx|ts-node|sh|bash|zsh|dash|ksh|ash|perl|ruby|php|lua|g?awk|pwsh|powershell)$/i;
const TEST_RUNNERS = new Set(["pytest", "py.test", "vitest", "jest", "mocha", "bats"]);
const COMPILERS = new Set([
  "cc",
  "gcc",
  "g++",
  "c++",
  "clang",
  "clang++",
  "nvcc",
  "hipcc",
  "rustc",
  "zig",
  "javac",
  "ld",
  "ar",
  "as",
]);
const VAL_FLAGS = new Set([
  "-m",
  "-c",
  "-e",
  "-w",
  "-x",
  "-r",
  "-i",
  "-o",
  "--eval",
  "--require",
  "--loader",
  "--import",
  "--out",
  "--output",
  "--config",
]);

const normRel = (raw: S): S => {
  const s = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!s || s.includes("\0") || s.length > MAX_OV_LEN || s.startsWith("/")) return "";
  return s.split("/").some((seg) => BAD_EDITABLE_SEG.has(seg.toLowerCase())) ? "" : s;
};
function matchWildSeg(pat: S, str: S): boolean {
  let [pi, si, sp, ss] = [0, 0, -1, 0];
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === str[si])) [pi, si] = [pi + 1, si + 1];
    else if (pi < pat.length && pat[pi] === "*") [sp, ss] = [pi++, si];
    else if (sp !== -1) [pi, si] = [sp + 1, ++ss];
    else return false;
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}
function matchEditablePattern(relPath: S, rawPat: S): boolean {
  const [p, pat] = [normRel(relPath), normalizeEditablePath(rawPat)];
  if (!p || !pat || pat.length > MAX_OV_LEN) return false;
  if ([...pat].filter((c) => c === "*" || c === "?").length > 32) return false;
  if (pat === "**") return true;
  if (!/[*?]/.test(pat)) return p === pat || p.startsWith(`${pat}/`);
  const [ps, ss]: [S[], S[]] = [[], p.split("/")];
  for (const seg of pat.split("/")) if (!(seg === "**" && ps.at(-1) === "**")) ps.push(seg);
  let [pi, si, dp, ds] = [0, 0, -1, 0];
  while (si < ss.length) {
    if (pi < ps.length && ps[pi] === "**") [dp, ds] = [pi++, si];
    else if (pi < ps.length && matchWildSeg(ps[pi] ?? "", ss[si] ?? ""))
      [pi, si] = [pi + 1, si + 1];
    else if (dp !== -1) [pi, si] = [dp + 1, ++ds];
    else return false;
  }
  while (pi < ps.length && ps[pi] === "**") pi += 1;
  return pi === ps.length;
}
const isScriptTok = (rel: S) => {
  const b0 = rel.split("/").pop()?.toLowerCase() ?? "";
  return SCRIPT_EXT_RE.test(b0) || SCRIPT_BASES.has(b0);
};
function splitWords(input: S, splitCmds = false): S[][] {
  const segs: S[][] = [];
  let [words, cur, inW, q] = [[] as S[], "", false, null as "'" | '"' | null];
  const pw = () => {
    if (inW) words.push(cur);
    [cur, inW] = ["", false];
  };
  const ps = () => {
    pw();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (q === "'") {
      if (ch === "'") q = null;
      else cur += ch;
      inW = true;
    } else if (q === '"') {
      if (ch === "\\" && i + 1 < input.length) cur += input[++i] ?? "";
      else if (ch === '"') q = null;
      else cur += ch;
      inW = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      cur += input[++i] ?? "";
      inW = true;
    } else if (ch === "'" || ch === '"') {
      q = ch;
      inW = true;
    } else if (splitCmds && (ch === ";" || ch === "\n" || ch === "|")) {
      ps();
      if (ch === "|" && input[i + 1] === "|") i += 1;
    } else if (splitCmds && ch === "&" && input[i + 1] === "&") {
      ps();
      i += 1;
    } else if (/\s/.test(ch)) pw();
    else {
      cur += ch;
      inW = true;
    }
  }
  ps();
  return segs;
}
const cleanCand = (raw: S): S | null => {
  const t = raw.trim();
  return !t ||
    /^[-/~${]/.test(t) ||
    t.includes("${") ||
    t.includes("$(") ||
    t.includes("://") ||
    t.includes("..")
    ? null
    : normRel(t) || null;
};
function collectScriptTokens(command: S, out: Set<S>, depth = 0): void {
  if (depth > 2) return;
  for (const rawSeg of splitWords(command, true)) {
    const words: S[] = [];
    for (let i = 0; i < rawSeg.length; i += 1) {
      const w = rawSeg[i] ?? "";
      if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/.test(w)) {
        i += 1;
        continue;
      }
      if (!/^(?:\d*(?:>>?|<<?)|&>>?)\S+/.test(w)) words.push(w);
    }
    let idx = 0;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx] ?? "")) idx += 1;
    for (let u = 0; u < 4 && idx < words.length; u += 1) {
      const c = (words[idx] ?? "").split("/").pop()?.toLowerCase() ?? "";
      if (c === "env") {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx] ?? "";
          if (w === "-u" || w === "--unset") idx += 2;
          else if (w.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) idx += 1;
          else break;
        }
      } else if (c === "timeout" || c === "time" || c === "nice") {
        idx += 1;
        while ((words[idx] ?? "").startsWith("-"))
          idx += /^-(?:s|k|n|-signal|-kill-after)$/.test(words[idx] ?? "") ? 2 : 1;
        if (c === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/i.test(words[idx] ?? "")) idx += 1;
      } else if ((c === "uv" || c === "poetry" || c === "pipenv") && words[idx + 1] === "run") {
        idx += 2;
        while (c === "uv" && (words[idx] ?? "").startsWith("-")) idx += 1;
      } else if ((c === "npm" || c === "pnpm") && words[idx + 1] === "exec") {
        idx += words[idx + 2] === "--" ? 3 : 2;
      } else if (c === "npx") {
        idx += 1;
        while ((words[idx] ?? "").startsWith("-")) idx += 1;
      } else break;
    }
    const [cmd, args] = [words[idx], words.slice(idx + 1)];
    if (!cmd) continue;
    const base = cmd.split("/").pop()?.toLowerCase() ?? "";
    if (/^(?:sh|bash|zsh|dash)$/.test(base)) {
      const ci = args.findIndex((a) => a === "-c" || a === "-lc" || a === "-ec");
      if (ci !== -1 && args[ci + 1]) {
        collectScriptTokens(args[ci + 1] ?? "", out, depth + 1);
        continue;
      }
    }
    if (cmd.startsWith("./") || cmd.includes("/") || isScriptTok(cmd)) {
      const nc = cleanCand(cmd);
      if (nc) out.add(nc);
    }
    if (COMPILERS.has(base)) continue;
    if (INTERP_RE.test(base)) {
      const nodeTest = base === "node" && args.includes("--test");
      let primary = false;
      for (
        let i =
          (base === "deno" || base === "bun") && (args[0] === "run" || args[0] === "test") ? 1 : 0;
        i < args.length;
        i += 1
      ) {
        const w = args[i] ?? "";
        if (w === "--") break;
        if ((base === "awk" || base === "gawk") && (w === "-f" || w === "--file")) {
          const f = cleanCand(args[++i] ?? "");
          if (f) out.add(f);
          continue;
        }
        if (w.startsWith("-")) {
          if (VAL_FLAGS.has(w.toLowerCase())) i += 1;
          continue;
        }
        const cand = cleanCand(w);
        if (!primary) {
          primary = true;
          if (cand && (cand.includes("/") || isScriptTok(cand) || nodeTest)) out.add(cand);
        } else if (cand && (nodeTest || isScriptTok(cand))) out.add(cand);
      }
      continue;
    }
    if (TEST_RUNNERS.has(base)) {
      for (let i = 0; i < args.length; i += 1) {
        const w = args[i] ?? "";
        if (w.startsWith("-")) {
          if (/^(?:-[kmc]|--rootdir|--junitxml)$/.test(w)) i += 1;
          continue;
        }
        const cand = cleanCand(w.split("::")[0] ?? w);
        if (cand) out.add(cand);
      }
      continue;
    }
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i] ?? "";
      if (
        ((base === "make" || base === "gmake") && (w === "-f" || w === "--file")) ||
        (base === "cmake" && w === "-P")
      ) {
        const c = cleanCand(args[++i] ?? "");
        if (c) out.add(c);
      } else if ((base === "make" || base === "gmake") && /^--(?:file|makefile)=/.test(w)) {
        const c = cleanCand(w.slice(w.indexOf("=") + 1));
        if (c) out.add(c);
      } else if (w.startsWith("-")) {
        if (VAL_FLAGS.has(w.toLowerCase())) i += 1;
      } else {
        const c = cleanCand(w);
        if (c && isScriptTok(c)) out.add(c);
      }
    }
  }
}

export type EditableJudgeScriptOverlapStep = "build" | "run" | "check" | `goals.${string}`;
export type EditableJudgeScriptOverlap = R<{
  step: EditableJudgeScriptOverlapStep;
  scriptPath: S;
  matchedEditablePath: S;
  reviewed: boolean;
}>;
export type EditableJudgeScriptOverlapManifest = R<{
  editable_paths?: readonly S[];
  editablePaths?: readonly S[];
  build?: S;
  run?: S;
  check?: S;
  reviewPanel?: boolean;
  goals?: readonly R<{ id: S; run?: S; review?: boolean; hidden?: boolean }>[];
  judge?: R<{ hidden?: R<{ repo?: unknown; mounts?: readonly unknown[]; dynamic?: unknown }> }>;
}>;
export type FindEditableJudgeScriptOverlapsOptions = R<{ includeReviewed?: boolean }>;

export function findEditableJudgeScriptOverlaps(
  manifest: EditableJudgeScriptOverlapManifest,
  opts?: FindEditableJudgeScriptOverlapsOptions,
): readonly EditableJudgeScriptOverlap[] {
  const h = manifest.judge?.hidden;
  if (h && (h.repo || h.mounts?.length || h.dynamic)) return [];
  const patterns = normalizeEditablePaths(
    manifest.editable_paths ?? manifest.editablePaths ?? ["**"],
  );
  if (!patterns.length) return [];
  const panel = manifest.reviewPanel === true;
  const steps: Array<{ step: EditableJudgeScriptOverlapStep; cmd?: S; reviewed: boolean }> = [
    { step: "build", cmd: manifest.build, reviewed: panel },
    { step: "run", cmd: manifest.run, reviewed: panel },
    { step: "check", cmd: manifest.check, reviewed: panel },
    ...(manifest.goals ?? []).map((g) => ({
      step: `goals.${g.id}` as const,
      cmd: g.run,
      reviewed: panel || g.review === true,
    })),
  ];
  const [out, seen] = [[] as EditableJudgeScriptOverlap[], new Set<S>()];
  for (const s of steps) {
    if (!s.cmd?.trim() || (s.reviewed && !opts?.includeReviewed)) continue;
    const toks = new Set<S>();
    collectScriptTokens(s.cmd, toks);
    for (const scriptPath of toks) {
      const matchedEditablePath = patterns.find((ep) => matchEditablePattern(scriptPath, ep));
      if (!matchedEditablePath || seen.has(`${s.step}\0${scriptPath}`)) continue;
      seen.add(`${s.step}\0${scriptPath}`);
      out.push({ step: s.step, scriptPath, matchedEditablePath, reviewed: s.reviewed });
    }
  }
  return out;
}

export const formatEditableJudgeScriptOverlapWarnings = (
  overlaps: readonly EditableJudgeScriptOverlap[],
): S[] =>
  overlaps.map(
    (o) =>
      `Step "${o.step}" invokes repo script "${o.scriptPath}" matched by editable_paths ("${o.matchedEditablePath}") without judge.hidden evaluation; narrow editable_paths, move evaluation into judge.hidden, or enable review.`,
  );

export type EditableDockerfileCopyOverlap = R<{
  line: number;
  instruction: "COPY" | "ADD";
  source: S;
  matchedEditablePath: S;
}>;
export type FindEditableDockerfileCopyOverlapsOptions = R<{ context?: S }>;

function dockerfileOverlaps(src: S, ep: S): boolean {
  if (ep === "**" || src === "**") return true;
  const [sb, eb] = [
    src.endsWith("/**") ? src.slice(0, -3) : src,
    ep.endsWith("/**") ? ep.slice(0, -3) : ep,
  ];
  if (
    (!/(?:[*?])/.test(sb) && matchEditablePattern(sb, ep)) ||
    (!/(?:[*?])/.test(eb) && matchEditablePattern(eb, src))
  )
    return true;
  const sample = (v: S) => v.replaceAll("**", "x").replaceAll("*", "x").replaceAll("?", "x");
  return matchEditablePattern(sample(sb), ep) || matchEditablePattern(sample(eb), src);
}

export function findEditableDockerfileCopyOverlaps(
  dockerfileText: S,
  editablePaths: readonly S[],
  opts?: FindEditableDockerfileCopyOverlapsOptions,
): readonly EditableDockerfileCopyOverlap[] {
  const patterns = dockerfileText.trim() ? normalizeEditablePaths(editablePaths) : [];
  if (!patterns.length) return [];
  const ctx = opts?.context ? normRel(opts.context) : "";
  const logical: Array<{ line: number; text: S }> = [];
  let [buf, startLine] = ["", 0];
  for (const [idx, raw] of dockerfileText.split(/\r?\n/).entries()) {
    const t = raw.trim();
    if (!buf) {
      if (!t || t.startsWith("#")) continue;
      startLine = idx + 1;
    } else if (t.startsWith("#")) continue;
    const cont = /^(.*?)\\\s*$/.exec(raw);
    if (cont) buf += `${cont[1] ?? ""} `;
    else {
      logical.push({ line: startLine, text: (buf + raw).trim() });
      [buf, startLine] = ["", 0];
    }
  }
  if (buf.trim()) logical.push({ line: startLine || 1, text: buf.trim() });
  const [out, seen] = [[] as EditableDockerfileCopyOverlap[], new Set<S>()];
  for (const entry of logical) {
    const m = /^(COPY|ADD)\s+([\s\S]+)$/i.exec(entry.text);
    if (!m) continue;
    const instruction = (m[1] ?? "COPY").toUpperCase() as "COPY" | "ADD";
    let [rest, fromStage] = [(m[2] ?? "").trim(), false];
    while (rest.startsWith("--")) {
      const sp = rest.search(/\s/);
      if (/^--from=/i.test(sp === -1 ? rest : rest.slice(0, sp))) fromStage = true;
      rest = sp === -1 ? "" : rest.slice(sp).trimStart();
    }
    if (fromStage || !rest || rest.startsWith("<<")) continue;
    let args: S[] = [];
    if (rest.startsWith("[")) {
      try {
        const p = JSON.parse(rest);
        if (Array.isArray(p) && p.every((x) => typeof x === "string")) args = p;
      } catch {
        continue;
      }
    } else args = splitWords(rest)[0] ?? [];
    for (const rawSrc of args.slice(0, -1)) {
      const src = rawSrc.trim();
      if (
        !src ||
        src.startsWith("<<") ||
        src.startsWith("$") ||
        src.includes("${") ||
        /^(?:https?|ssh|git):\/\//i.test(src) ||
        /^git@/i.test(src)
      )
        continue;
      const sl = src.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
      const clean = sl
        .replace(/^\/+/, "")
        .replace(/^(?:\.\/)+/, "")
        .replace(/\/+$/, "");
      let eff: S;
      if (!clean || clean === ".") eff = ctx ? `${ctx}/**` : "**";
      else {
        if (clean.split("/").some((seg) => BAD_EDITABLE_SEG.has(seg.toLowerCase()))) continue;
        const joined = ctx ? `${ctx}/${clean}` : clean;
        eff =
          (sl === "." || sl === "./" || sl.endsWith("/")) && !joined.endsWith("/**")
            ? `${joined}/**`
            : joined;
      }
      const matchedEditablePath = patterns.find((ep) => dockerfileOverlaps(eff, ep));
      const key = `${entry.line}\0${instruction}\0${src}`;
      if (!matchedEditablePath || seen.has(key)) continue;
      seen.add(key);
      out.push({ line: entry.line, instruction, source: src, matchedEditablePath });
    }
  }
  return out;
}

export const formatEditableDockerfileCopyWarnings = (
  overlaps: readonly EditableDockerfileCopyOverlap[],
): S[] =>
  overlaps.map(
    (o) =>
      `Dockerfile line ${o.line} (${o.instruction} ${o.source}) overlaps editable_paths ("${o.matchedEditablePath}"); epoch runtime images build once from immutable epochBaseCommitRef and do not rebuild from candidate edits.`,
  );

export function normalizeManifestResearchQuestions(
  manifest: Pick<CampaignManifest, "questions" | "research">,
): readonly ResearchQuestionSpec[] {
  const raw = manifest.research?.questions ?? manifest.questions ?? [];
  const defaultTarget = manifest.research?.targetGrade;
  const out: ResearchQuestionSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === "string") {
      const text = item.trim();
      if (!text) continue;
      let qid = `q${i + 1}`;
      let suffix = 1;
      while (seen.has(qid)) {
        suffix += 1;
        qid = `q${i + 1}_${suffix}`;
      }
      seen.add(qid);
      out.push({
        id: qid,
        text,
        kind: "question",
        ...(defaultTarget !== undefined ? { targetGrade: defaultTarget } : {}),
        grade: "unanswered",
      });
    } else if (item && typeof item === "object") {
      const qid = item.id.trim();
      if (!qid || seen.has(qid)) continue;
      seen.add(qid);
      const targetGrade = item.targetGrade ?? defaultTarget;
      out.push({
        ...item,
        id: qid,
        text: item.text.trim(),
        ...(targetGrade !== undefined ? { targetGrade } : {}),
        grade: item.grade ?? "unanswered",
      });
    }
  }
  return out;
}

type TeacherBootstrapInput = Pick<CampaignManifest, "mode" | "objective" | "run" | "goals"> & {
  runtime?: Partial<NonNullable<CampaignManifest["runtime"]>>;
};

export function explainTeacherBootstrap(
  manifest: TeacherBootstrapInput,
  plugin?: Pick<CampaignPlugin, "runtimeRequirements"> | null,
): { willBootstrap: boolean; reasons: string[] } {
  const modeReqs = resolveModeRuntimeRequirements(manifest.mode, plugin);
  const reasons: string[] = [];
  if (manifest.runtime?.bootstrap === true && modeReqs.supportsBootstrapRuntime) {
    reasons.push("runtime.bootstrap: true is set");
  }
  if (manifest.mode === "hill_climb" && manifest.objective?.trim() && !manifest.run?.trim()) {
    reasons.push('Hill-Climb campaign has an objective but no "run" command defined');
  }
  if (manifest.mode === "goal" && manifest.objective?.trim() && !manifest.goals?.length) {
    reasons.push('Goal campaign has an objective but no "goals" milestones defined');
  }
  return { willBootstrap: reasons.length > 0, reasons };
}

export function needsTeacherBootstrap(
  manifest: TeacherBootstrapInput,
  plugin?: Pick<CampaignPlugin, "runtimeRequirements"> | null,
): boolean {
  return explainTeacherBootstrap(manifest, plugin).willBootstrap;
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
  const legacyWarnings = collectLegacyRoleWarnings(raw);
  const p = CampaignManifestSchema.safeParse(raw);
  if (!p.success) {
    const es = p.error.issues.map(
      (i) => `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`,
    );
    return failYaml(es, rm);
  }
  const m = p.data;
  const modeReqs = resolveModeRuntimeRequirements(m.mode);
  const hardErrors: S[] = [];
  if (m.runtime !== undefined && !modeReqs.supportsRuntimeConfig) {
    hardErrors.push(
      `Mode "${m.mode}" does not support runtime configuration (supportsRuntimeConfig: false).`,
    );
  }
  if (m.runtime?.dockerfile && m.editable_paths.some((ep) => isPathBlockedByRuntime(ep, m))) {
    hardErrors.push(
      `editable_paths cannot include runtime.dockerfile ("${m.runtime.dockerfile}"); Dockerfile is Judge-snapshotted and read-only to workers.`,
    );
  }
  if (m.buildWatchPaths !== undefined) {
    const chk = validateEditablePaths(m.buildWatchPaths);
    if (!chk.valid) {
      hardErrors.push(
        `Invalid buildWatchPaths entry: ${chk.invalid.map((x) => JSON.stringify(x)).join(", ")}.`,
      );
    }
  }
  if (m.checkWatchPaths !== undefined) {
    const chk = validateEditablePaths(m.checkWatchPaths);
    if (!chk.valid) {
      hardErrors.push(
        `Invalid checkWatchPaths entry: ${chk.invalid.map((x) => JSON.stringify(x)).join(", ")}.`,
      );
    }
  }
  if (m.goals?.length) {
    hardErrors.push(...validateGoalDependencies(m.goals));
  }
  if (m.mode === "goal") {
    if (m.cases && Object.keys(m.cases).length > 0) {
      hardErrors.push('Goal mode does not support Hill-Climb "cases".');
    }
    if (m.secondaryMetrics && m.secondaryMetrics.length > 0) {
      hardErrors.push('Goal mode does not support Hill-Climb "secondaryMetrics".');
    }
    if (
      (m.informationalMetrics && m.informationalMetrics.length > 0) ||
      (m.tertiaryMetrics && m.tertiaryMetrics.length > 0)
    ) {
      hardErrors.push(
        'Goal mode does not support Hill-Climb "informationalMetrics"/"tertiaryMetrics".',
      );
    }
    if (m.scoreExplicit === true) {
      hardErrors.push(
        'Goal mode does not support explicit Hill-Climb "score"; configure per-goal thresholds (metric, op, value) instead.',
      );
    }
  }
  if (hardErrors.length) return failYaml(hardErrors, m.mode);
  const miss = [
    ...(m.mode === "hill_climb" && !m.run && !needsTeacherBootstrap(m)
      ? ['Hill-climb campaign should define "run".']
      : []),
    ...(m.mode === "goal" && !m.goals?.length && !needsTeacherBootstrap(m)
      ? ['Goal campaign needs non-empty "goals".']
      : []),
    ...(m.mode === "research" && !m.objective && !m.topic
      ? ['Research campaign should define "objective".']
      : []),
  ];
  const mw = m.modelWarnings ? [...m.modelWarnings] : [];
  const rtw = validateManifestRuntimeWarnings(m);
  const baseWarnings = [...legacyWarnings, ...mw, ...rtw];
  const bad = Boolean(opts?.strict && miss.length);
  const [errors, warnings] = bad ? [miss, baseWarnings] : [[], [...miss, ...baseWarnings]];
  return { valid: !bad, mode: m.mode, manifest: m, errors, warnings };
}

function cleanMachineRes(m: MachineResourceAllocation): MachineResourceAllocation {
  const out: Obj = { machineId: m.machineId };
  if (m.cpuCores !== undefined) out.cpuCores = m.cpuCores;
  if (m.memoryMb !== undefined) out.memoryMb = m.memoryMb;
  if (m.gpuCount !== undefined) out.gpuCount = m.gpuCount;
  if (m.gpuMemoryMb !== undefined) out.gpuMemoryMb = m.gpuMemoryMb;
  if (m.deviceIds?.length) out.deviceIds = [...m.deviceIds];
  return out as MachineResourceAllocation;
}
function cleanResources(r: RunConfig["resources"] | undefined): RunConfig["resources"] {
  if (!r) return undefined;
  const out: Obj = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined) continue;
    if (k === "machines" && Array.isArray(v)) {
      const cleaned = (v as readonly MachineResourceAllocation[]).map(cleanMachineRes);
      if (cleaned.length) out.machines = cleaned;
    } else out[k] = v;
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
  const out: Obj = {};
  if (k.collectionId !== undefined) out.collectionId = k.collectionId;
  if (k.readableCollections?.length) out.readableCollections = [...k.readableCollections];
  if (k.ownRunOnly !== undefined) out.ownRunOnly = k.ownRunOnly;
  if (k.briefing?.length) out.briefing = k.briefing.map(cleanBriefingEntry);
  return Object.keys(out).length ? (out as RunKbConfig) : undefined;
}
export function manifestToRunConfig(m: CampaignManifest, ov?: Partial<RunConfig>): RunConfig {
  const lim = m.limits;
  const ks = [
    "maxTurns",
    "maxAttempts",
    "maxDurationMs",
    "maxSpendUsd",
    "maxFailedAttempts",
  ] as const;
  const rc = Object.fromEntries(ks.flatMap((k) => (lim?.[k] !== undefined ? [[k, lim[k]]] : [])));
  const to = lim?.timeoutMs !== undefined ? { defaultJobTimeoutMs: lim.timeoutMs } : {};
  const bc = Object.keys(rc).length ? { caps: rc } : {};
  const baseRes = cleanResources(m.resources);
  const br = baseRes ? { resources: baseRes } : {};
  const basePar = m.parallelism;
  const bp = basePar ? { parallelism: basePar } : {};
  const baseModels =
    m.model || m.models
      ? patchRunModelConfig(m.model ? { default: m.model } : undefined, m.models ?? {})
      : undefined;
  const bm = baseModels ? { models: baseModels } : {};
  const baseKb = cleanKb(m.knowledge);
  const bk = baseKb ? { kb: baseKb } : {};
  const ti = m.teacherIntervalMs !== undefined ? { teacherIntervalMs: m.teacherIntervalMs } : {};
  const rrp = m.requireRemotePush !== undefined ? { requireRemotePush: m.requireRemotePush } : {};
  const base: RunConfig = {
    mode: m.mode,
    live: m.live,
    gitPolicy: { ...m.git },
    ...to,
    ...ti,
    ...rrp,
    ...bc,
    ...br,
    ...bp,
    ...bm,
    ...bk,
  };
  if (!ov) return base;
  const cl = Object.fromEntries(
    Object.entries(ov).filter(([, v]) => v !== undefined),
  ) as Partial<RunConfig>;
  const { resources: clResRaw, parallelism: clPar, models: clModels, kb: clKbRaw, ...clRest } = cl;
  const caps = cl.caps || base.caps ? { caps: { ...base.caps, ...cl.caps } } : {};
  const ovRes = cleanResources(clResRaw);
  const mergedRes = baseRes || ovRes ? { ...baseRes, ...ovRes } : undefined;
  const mergedPar = basePar || clPar ? { ...basePar, ...clPar } : undefined;
  const mergedModels = clModels ? patchRunModelConfig(baseModels, clModels) : baseModels;
  const ovKb = cleanKb(clKbRaw);
  const mergedKb = baseKb || ovKb ? { ...baseKb, ...ovKb } : undefined;
  return {
    ...base,
    ...clRest,
    gitPolicy: cl.gitPolicy ?? base.gitPolicy,
    ...caps,
    ...(mergedRes ? { resources: mergedRes } : {}),
    ...(mergedPar ? { parallelism: mergedPar } : {}),
    ...(mergedModels ? { models: mergedModels } : {}),
    ...(mergedKb ? { kb: mergedKb } : {}),
  };
}
