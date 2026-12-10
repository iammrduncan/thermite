import type { CampaignManifestPatch } from "../api/actions.ts";
import { ThermiteError } from "../errors.ts";
import { patchRunModelConfig } from "../machine/index.ts";
import {
  type CampaignManifest,
  CampaignManifestSchema,
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  normalizeCampaignRuntime,
  validateEditablePaths,
  validateGoalDependencies,
  yamlFlowObj,
  yamlScalar,
} from "./yaml.ts";

const ALIAS_GROUPS: readonly (readonly [string, readonly string[]])[] = [
  ["device", ["device", "target"]],
  ["editable_paths", ["editable_paths", "editablePaths"]],
  ["reviewPanel", ["reviewPanel", "review_panel"]],
  ["secondaryMetrics", ["secondaryMetrics", "secondary_metrics"]],
  [
    "informationalMetrics",
    ["informationalMetrics", "informational_metrics", "tertiaryMetrics", "tertiary_metrics"],
  ],
  ["guards", ["guards", "guard_metrics"]],
  ["maxRounds", ["maxRounds", "max_rounds"]],
  ["goalValidation", ["goalValidation", "goal_validation"]],
  ["globalTriggerPaths", ["globalTriggerPaths", "global_trigger_paths"]],
  ["buildWatchPaths", ["buildWatchPaths", "build_watch_paths"]],
  ["checkWatchPaths", ["checkWatchPaths", "check_watch_paths"]],
  ["teacherIntervalMs", ["teacherIntervalMs", "teacher_interval_ms"]],
  ["requireRemotePush", ["requireRemotePush", "require_remote_push"]],
  ["models", ["models", "model"]],
  ["knowledge", ["knowledge", "kb"]],
];
const ALIAS_TO_CANONICAL = new Map<string, string>(
  ALIAS_GROUPS.flatMap(([canon, aliases]) => aliases.map((a) => [a, canon] as const)),
);

const RENDER_ORDER = [
  "name",
  "mode",
  "repo",
  "kit",
  "device",
  "runtime",
  "objective",
  "build",
  "run",
  "check",
  "buildWatchPaths",
  "checkWatchPaths",
  "editable_paths",
  "score",
  "goals",
  "goalValidation",
  "globalTriggerPaths",
  "judge",
  "reviewPanel",
  "secondaryMetrics",
  "informationalMetrics",
  "guards",
  "cases",
  "topic",
  "thesis",
  "questions",
  "research",
  "seeds",
  "maxRounds",
  "teacherIntervalMs",
  "git",
  "requireRemotePush",
  "live",
  "limits",
  "resources",
  "parallelism",
  "model",
  "models",
  "knowledge",
  "extensions",
] as const;

const flowList = (key: string, items?: readonly Readonly<Record<string, unknown>>[]) =>
  items?.length ? [`${key}:`, ...items.map((x) => `  - ${yamlFlowObj(x)}`)] : [];
const strList = (key: string, items?: readonly string[]) =>
  items?.length ? [`${key}:`, ...items.map((x) => `  - ${yamlScalar(x)}`)] : [];
const optScalar = (key: string, v: string | number | boolean | undefined) =>
  v !== undefined && (typeof v !== "string" || v.length > 0) ? [`${key}: ${yamlScalar(v)}`] : [];

function renderTopLevelSection(key: string, m: CampaignManifest): string[] {
  switch (key) {
    case "name":
    case "mode":
    case "device":
    case "repo":
    case "kit":
    case "objective":
    case "build":
    case "run":
    case "check":
    case "topic":
    case "thesis":
    case "live":
      return optScalar(key, m[key]);
    case "requireRemotePush":
      return optScalar("require_remote_push", m.requireRemotePush);
    case "runtime": {
      const rt = m.runtime;
      if (!rt) return [];
      const out: string[] = [];
      if (rt.bootstrap !== undefined) out.push(`  bootstrap: ${rt.bootstrap ? "true" : "false"}`);
      if (rt.guidance) out.push(`  guidance: ${yamlScalar(rt.guidance)}`);
      if (rt.image) out.push(`  image: ${yamlScalar(rt.image)}`);
      if (rt.dockerfile) out.push(`  dockerfile: ${yamlScalar(rt.dockerfile)}`);
      if (rt.dockerfileInline) {
        const norm = rt.dockerfileInline.replace(/\r\n/g, "\n");
        const header = norm.endsWith("\n\n")
          ? "  dockerfile_inline: |+"
          : norm.endsWith("\n")
            ? "  dockerfile_inline: |"
            : "  dockerfile_inline: |-";
        const body = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
        out.push(header, ...body.split("\n").map((ln) => (ln ? `    ${ln}` : "")));
      }
      if (rt.context) out.push(`  context: ${yamlScalar(rt.context)}`);
      if (rt.buildArgs && Object.keys(rt.buildArgs).length) {
        out.push(
          "  build_args:",
          ...Object.entries(rt.buildArgs).map(([k, v]) => `    ${k}: ${yamlScalar(v)}`),
        );
      }
      if (rt.tmpfsMb !== DEFAULT_RUNTIME_TMPFS_MB) out.push(`  tmpfs_mb: ${rt.tmpfsMb}`);
      if (rt.tmpfsExec !== DEFAULT_RUNTIME_TMPFS_EXEC)
        out.push(`  tmpfs_exec: ${rt.tmpfsExec ? "true" : "false"}`);
      if (rt.maxProcs !== DEFAULT_RUNTIME_MAX_PROCS) out.push(`  max_procs: ${rt.maxProcs}`);
      if (rt.prepareTimeoutMs !== DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS)
        out.push(`  prepare_timeout_ms: ${rt.prepareTimeoutMs}`);
      if (rt.mounts?.length) {
        out.push("  mounts:", ...rt.mounts.map((mt) => `    - ${yamlFlowObj(mt)}`));
      }
      if (rt.env && Object.keys(rt.env).length) {
        out.push("  env:", ...Object.entries(rt.env).map(([k, v]) => `    ${k}: ${yamlScalar(v)}`));
      }
      if (rt.hostEnvAllowlist?.length) {
        out.push(
          `  host_env_allowlist: [${rt.hostEnvAllowlist.map((v) => yamlScalar(v)).join(", ")}]`,
        );
      }
      if (rt.buildCache) {
        out.push(`  build_cache: ${yamlFlowObj(rt.buildCache)}`);
      }
      return out.length ? ["runtime:", ...out] : ["runtime:", `  tmpfs_mb: ${rt.tmpfsMb}`];
    }
    case "reviewPanel":
      return optScalar("review_panel", m.reviewPanel);
    case "maxRounds":
      return optScalar("max_rounds", m.maxRounds);
    case "goalValidation":
      return optScalar("goal_validation", m.goalValidation);
    case "globalTriggerPaths":
      return strList("global_trigger_paths", m.globalTriggerPaths);
    case "buildWatchPaths":
      return strList("build_watch_paths", m.buildWatchPaths);
    case "checkWatchPaths":
      return strList("check_watch_paths", m.checkWatchPaths);
    case "judge":
      return m.judge ? [`judge: ${yamlFlowObj(m.judge)}`] : [];
    case "teacherIntervalMs":
      return optScalar("teacher_interval_ms", m.teacherIntervalMs);
    case "editable_paths":
      return m.editable_paths.length
        ? [`editable_paths: [${m.editable_paths.map((p) => yamlScalar(p)).join(", ")}]`]
        : [];
    case "score":
      return m.scoreExplicit || m.mode === "hill_climb" ? [`score: ${yamlFlowObj(m.score)}`] : [];
    case "goals":
      return flowList("goals", m.goals);
    case "secondaryMetrics":
      return flowList("secondary_metrics", m.secondaryMetrics);
    case "informationalMetrics":
      return flowList("informational_metrics", m.informationalMetrics ?? m.tertiaryMetrics);
    case "guards":
      return flowList("guards", m.guards);
    case "questions":
      return m.questions?.length
        ? [
            "questions:",
            ...m.questions.map((q) =>
              typeof q === "string" ? `  - ${yamlScalar(q)}` : `  - ${yamlFlowObj(q)}`,
            ),
          ]
        : [];
    case "research":
      return m.research && Object.values(m.research).some((v) => v !== undefined)
        ? [`research: ${yamlFlowObj(m.research)}`]
        : [];
    case "parallelism":
      return m.parallelism && Object.values(m.parallelism).some((v) => v !== undefined)
        ? [`parallelism: ${yamlFlowObj(m.parallelism)}`]
        : [];
    case "seeds":
      return strList("seeds", m.seeds);
    case "cases":
      return m.cases && Object.keys(m.cases).length
        ? [
            "cases:",
            ...Object.entries(m.cases).map(([k, v]) => `  ${yamlScalar(k)}: ${yamlFlowObj(v)}`),
          ]
        : [];
    case "git":
      return [`git: ${yamlFlowObj(m.git)}`];
    case "limits":
      return m.limits && Object.values(m.limits).some((v) => v !== undefined)
        ? [`limits: ${yamlFlowObj(m.limits)}`]
        : [];
    case "resources": {
      if (!m.resources) return [];
      const { machines, pools, ...flat } = m.resources;
      const flatLines = Object.entries(flat)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `  ${k}: ${yamlScalar(v as string | number | boolean)}`);
      if (!flatLines.length && !machines?.length && !pools?.length) return [];
      return [
        "resources:",
        ...flatLines,
        ...(machines?.length
          ? ["  machines:", ...machines.map((x) => `    - ${yamlFlowObj(x)}`)]
          : []),
        ...(pools?.length ? ["  pools:", ...pools.map((x) => `    - ${yamlFlowObj(x)}`)] : []),
      ];
    }
    case "model":
      return m.model && !m.models ? [`model: ${yamlFlowObj(m.model)}`] : [];
    case "models": {
      const mm = m.models;
      if (!mm) return [];
      const out: string[] = [];
      if (mm.default) out.push(`  default: ${yamlFlowObj(mm.default)}`);
      if (mm.fallback) out.push(`  fallback: ${yamlFlowObj(mm.fallback)}`);
      for (const grp of ["roles", "lanes"] as const) {
        const lines = Object.entries(mm[grp] ?? {}).flatMap(([k, v]) =>
          v ? [`    ${k}: ${yamlFlowObj(v)}`] : [],
        );
        if (lines.length) out.push(`  ${grp}:`, ...lines);
      }
      const adv = mm.advisors;
      if (adv && Object.keys(adv).length) {
        const aOut: string[] = [];
        if (adv.teachers?.length)
          aOut.push("    teachers:", ...adv.teachers.map((t) => `      - ${yamlFlowObj(t)}`));
        if (adv.combinerEnabled !== undefined)
          aOut.push(`    combinerEnabled: ${adv.combinerEnabled ? "true" : "false"}`);
        for (const k of ["combiner", "auditor", "reviewer"] as const) {
          if (adv[k]) aOut.push(`    ${k}: ${yamlFlowObj(adv[k])}`);
        }
        if (aOut.length) out.push("  advisors:", ...aOut);
      }
      return out.length ? ["models:", ...out] : [];
    }
    case "knowledge": {
      const kb = m.knowledge;
      if (!kb) return [];
      const out: string[] = [];
      if (kb.collectionId) out.push(`  collectionId: ${yamlScalar(kb.collectionId)}`);
      if (kb.readableCollections?.length)
        out.push(
          `  readableCollections: [${kb.readableCollections.map((c) => yamlScalar(c)).join(", ")}]`,
        );
      if (kb.ownRunOnly !== undefined)
        out.push(`  ownRunOnly: ${kb.ownRunOnly ? "true" : "false"}`);
      if (kb.briefingItemIds?.length)
        out.push(`  briefingItemIds: [${kb.briefingItemIds.join(", ")}]`);
      if (kb.briefing?.length)
        out.push("  briefing:", ...kb.briefing.map((b) => `    - ${yamlFlowObj(b)}`));
      return out.length ? ["knowledge:", ...out] : [];
    }
    case "extensions": {
      const exts = m.extensions;
      if (!exts || !Object.keys(exts).length) return [];
      const entries = Object.entries(exts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return [
        "extensions:",
        ...entries.map(([slug, cfg]) => `  ${yamlScalar(slug)}: ${yamlFlowObj(cfg)}`),
      ];
    }
    default:
      return [];
  }
}

export function renderCampaignYaml(manifest: CampaignManifest): string {
  return `${RENDER_ORDER.flatMap((k) => renderTopLevelSection(k, manifest)).join("\n")}\n`;
}

function mergeNullableObj(
  cur: Readonly<Record<string, unknown>> | undefined,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function applyCampaignManifestPatch(
  current: CampaignManifest,
  patch: CampaignManifestPatch,
): CampaignManifest {
  const next: Record<string, unknown> = { ...current };
  delete next.modelWarnings;
  if (current.scoreExplicit !== true) delete next.score;

  const setStr = (k: string, v: string | null | undefined) => {
    if (v === undefined) return;
    if (v === null || !v.trim()) delete next[k];
    else next[k] = v;
  };
  const setArr = (k: string, v: readonly unknown[] | null | undefined) => {
    if (v === undefined) return;
    if (v === null || v.length === 0) delete next[k];
    else next[k] = [...v];
  };
  const setOpt = (k: string, v: unknown) => {
    if (v === undefined) return;
    if (v === null) delete next[k];
    else next[k] = v;
  };

  if (patch.name !== undefined) next.name = patch.name;
  if (patch.device !== undefined) next.device = patch.device;
  if (patch.runtime !== undefined) {
    if (patch.runtime === null) delete next.runtime;
    else next.runtime = normalizeCampaignRuntime(patch.runtime);
  }
  if (patch.live !== undefined) next.live = patch.live;
  setStr("objective", patch.objective);
  setStr("build", patch.build);
  setStr("run", patch.run);
  setStr("check", patch.check);
  setStr("topic", patch.topic);
  setStr("thesis", patch.thesis);
  setArr("goals", patch.goals);
  setOpt("goalValidation", patch.goalValidation);
  setArr("globalTriggerPaths", patch.globalTriggerPaths);
  for (const key of ["buildWatchPaths", "checkWatchPaths"] as const) {
    const rawWatch = patch[key];
    if (rawWatch === undefined) continue;
    if (rawWatch === null || rawWatch.length === 0) {
      delete next[key];
    } else {
      const chk = validateEditablePaths(rawWatch);
      if (!chk.valid) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid ${key} entry: ${chk.invalid.map((x) => JSON.stringify(x)).join(", ")}.`,
        );
      }
      next[key] = chk.normalized;
    }
  }
  setOpt("judge", patch.judge);
  setOpt("teacherIntervalMs", patch.teacherIntervalMs);
  setArr("guards", patch.guards);
  setArr("secondaryMetrics", patch.secondaryMetrics);
  if (patch.informationalMetrics !== undefined) {
    setArr("informationalMetrics", patch.informationalMetrics);
    setArr("tertiaryMetrics", patch.informationalMetrics);
  } else if (patch.tertiaryMetrics !== undefined) {
    setArr("tertiaryMetrics", patch.tertiaryMetrics);
    setArr("informationalMetrics", patch.tertiaryMetrics);
  }
  setArr("questions", patch.questions);
  setOpt("research", patch.research);
  setArr("seeds", patch.seeds);
  setOpt("reviewPanel", patch.reviewPanel);
  setOpt("maxRounds", patch.maxRounds);
  setOpt("requireRemotePush", patch.requireRemotePush);
  setOpt("resources", patch.resources);
  setOpt("parallelism", patch.parallelism);

  if (patch.editable_paths !== undefined) {
    if (patch.editable_paths === null || patch.editable_paths.length === 0) {
      next.editable_paths = ["**"];
    } else {
      const chk = validateEditablePaths(patch.editable_paths);
      if (!chk.valid) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Invalid editable_paths entry: ${chk.invalid.map((x) => JSON.stringify(x)).join(", ")}.`,
        );
      }
      next.editable_paths = chk.normalized.length ? chk.normalized : ["**"];
    }
  }
  if (patch.score !== undefined) {
    next.score = mergeNullableObj(current.score, patch.score) ?? current.score;
    next.scoreExplicit = true;
  }
  if (patch.cases !== undefined) {
    if (patch.cases === null || !Object.keys(patch.cases).length) delete next.cases;
    else next.cases = { ...patch.cases };
  }
  if (patch.limits !== undefined) {
    const merged =
      patch.limits === null ? undefined : mergeNullableObj(current.limits, patch.limits);
    if (merged) next.limits = merged;
    else delete next.limits;
  }
  if (patch.git !== undefined) {
    next.git = mergeNullableObj(current.git, patch.git) ?? { onChampion: "none" };
  }
  if (patch.models !== undefined) {
    delete next.model;
    const baseModels = current.models ?? (current.model ? { default: current.model } : undefined);
    const merged =
      patch.models === null ? undefined : patchRunModelConfig(baseModels, patch.models);
    if (merged) next.models = merged;
    else delete next.models;
  }
  if (patch.knowledge !== undefined) {
    const kb: Record<string, unknown> = { ...(current.knowledge ?? {}) };
    const pk = patch.knowledge;
    if (pk.readableCollections !== undefined) {
      if (pk.readableCollections === null || !pk.readableCollections.length)
        delete kb.readableCollections;
      else kb.readableCollections = [...pk.readableCollections];
    }
    if (pk.ownRunOnly !== undefined) kb.ownRunOnly = pk.ownRunOnly;
    if (pk.briefingItemIds !== undefined) {
      if (!pk.briefingItemIds.length) delete kb.briefingItemIds;
      else kb.briefingItemIds = [...pk.briefingItemIds];
    }
    if (pk.briefingText !== undefined) {
      if (pk.briefingText === null || !pk.briefingText.trim()) delete kb.briefing;
      else kb.briefing = [{ title: "Campaign briefing", content: pk.briefingText.trim() }];
    }
    if (Object.keys(kb).length) next.knowledge = kb;
    else delete next.knowledge;
  }
  if (patch.extensions !== undefined) {
    if (patch.extensions === null || !Object.keys(patch.extensions).length) {
      delete next.extensions;
    } else {
      const merged: Record<string, unknown> = { ...(current.extensions ?? {}) };
      for (const [slug, cfg] of Object.entries(patch.extensions)) {
        if (cfg === null) delete merged[slug];
        else merged[slug] = cfg;
      }
      if (Object.keys(merged).length) next.extensions = merged;
      else delete next.extensions;
    }
  }

  const parsed = CampaignManifestSchema.safeParse(next);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".")}${i.path.length ? ": " : ""}${i.message}`)
      .join("; ");
    throw new ThermiteError("VALIDATION_ERROR", `Invalid campaign patch: ${msg}`);
  }
  const depErrors = validateGoalDependencies(parsed.data.goals);
  if (depErrors.length > 0) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid campaign patch: ${depErrors.join("; ")}`);
  }
  return parsed.data;
}

function parseTopKey(rawLine: string): string | null {
  if (!rawLine || rawLine[0] === " " || rawLine[0] === "\t" || rawLine[0] === "#") return null;
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  const col = trimmed.indexOf(":");
  if (col <= 0) return null;
  const k = trimmed.slice(0, col).trim();
  return (k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))
    ? k.slice(1, -1)
    : k;
}

export function patchCampaignYamlTopLevel(
  baseYaml: string,
  changedTopLevelKeys: readonly string[],
  nextManifest: CampaignManifest,
): string {
  const targets = new Set<string>();
  for (const raw of changedTopLevelKeys) {
    const root = raw.split(".")[0]?.trim() ?? "";
    if (root) targets.add(ALIAS_TO_CANONICAL.get(root) ?? root);
  }
  if (targets.size === 0) return baseYaml;

  const lines = baseYaml.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const out: string[] = [];
  const emitted = new Set<string>();
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    const topKey = parseTopKey(line);
    const canon = topKey !== null ? (ALIAS_TO_CANONICAL.get(topKey) ?? topKey) : null;
    if (canon && targets.has(canon)) {
      let end = i + 1;
      while (end < lines.length) {
        const cur = lines[end] ?? "";
        const tr = cur.trim();
        if (tr && !tr.startsWith("#") && cur.length === cur.trimStart().length) break;
        end += 1;
      }
      while (end > i + 1) {
        const prev = lines[end - 1] ?? "";
        const tr = prev.trim();
        if (tr === "" || (prev.length === prev.trimStart().length && tr.startsWith("#"))) end -= 1;
        else break;
      }
      if (!emitted.has(canon)) {
        out.push(...renderTopLevelSection(canon, nextManifest));
        emitted.add(canon);
      }
      i = end;
      continue;
    }
    out.push(line);
    i += 1;
  }

  for (const canon of targets) {
    if (emitted.has(canon)) continue;
    out.push(...renderTopLevelSection(canon, nextManifest));
    emitted.add(canon);
  }
  return `${out.join("\n")}\n`;
}
