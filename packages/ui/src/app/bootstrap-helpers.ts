import {
  normalizeCampaignRuntime,
  parseCampaignYaml,
  parseSimpleYaml,
} from "@thermite/core/campaign";
import * as Api from "./api.ts";
import {
  isAllEditablePaths,
  parseEditablePathsFromYaml,
  parseEditablePathsInput,
  type RuntimeDraft,
  type RuntimeMode,
  renderRuntimeYamlLines,
  runtimeDraftToInput,
  runtimeModeFromSpec,
  runtimeSpecToDraft,
  yamlScalar,
} from "./campaign-draft.ts";

export type BootstrapMetricDraft = {
  key: string;
  metric: string;
  direction: Api.MetricDirection;
  unit: string;
  label: string;
};

export type BootstrapGuardDraft = {
  key: string;
  metric: string;
  op: Api.GuardOp;
  value: string;
  label: string;
};

export type BootstrapGoalDraft = {
  key: string;
  id: string;
  run: string;
  metric: string;
  op: "" | Api.GuardOp;
  value: string;
  review: boolean;
};

let bootstrapRowSeq = 0;
export const nextBootstrapRowKey = (prefix: string) => `${prefix}-${++bootstrapRowSeq}`;

export type ProposalEditDraft = {
  build: string;
  run: string;
  check: string;
  metric: string;
  direction: Api.MetricDirection;
  goals: BootstrapGoalDraft[];
  secondaryMetrics: BootstrapMetricDraft[];
  tertiaryMetrics: BootstrapMetricDraft[];
  guards: BootstrapGuardDraft[];
  editablePaths: string;
  runtime: RuntimeDraft;
  chosenRuntimeMode: RuntimeMode;
};

export function extractProposalEditablePaths(proposal?: Api.BootstrapProposal): string[] {
  if (!proposal) return [];
  const direct = (proposal.editablePaths ?? []).map((s) => s.trim()).filter(Boolean);
  if (direct.length > 0) return direct;
  if (proposal.yaml) return parseEditablePathsFromYaml(proposal.yaml);
  return [];
}

export function extractProposalRuntime(
  proposal?: Api.BootstrapProposal,
): Partial<Api.CampaignRuntimeSpec> | null {
  if (!proposal) return null;
  if (proposal.runtime && typeof proposal.runtime === "object") {
    return normalizeCampaignRuntime(proposal.runtime) as Partial<Api.CampaignRuntimeSpec>;
  }
  if (proposal.yaml) {
    try {
      const parsed = parseSimpleYaml(proposal.yaml);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.runtime &&
        typeof parsed.runtime === "object" &&
        !Array.isArray(parsed.runtime)
      ) {
        return normalizeCampaignRuntime(parsed.runtime) as Partial<Api.CampaignRuntimeSpec>;
      }
    } catch {
      // Ignore malformed YAML during fallback extraction.
    }
  }
  return null;
}

export function campaignYamlToFallbackProposal(
  yaml: string | undefined,
  mode?: Api.RunDetail["mode"],
): Api.BootstrapProposal | undefined {
  const trimmed = typeof yaml === "string" ? yaml.trim() : "";
  if (!trimmed) return undefined;
  const m = parseCampaignYaml(trimmed).manifest;
  const cleanRuntime = m?.runtime
    ? (({ bootstrap: _b, guidance: _g, ...rest }) => (Object.keys(rest).length ? rest : undefined))(
        m.runtime as Record<string, unknown>,
      )
    : undefined;
  const baseProposal: Api.BootstrapProposal = {
    yaml: trimmed,
    summary: "",
    rationale: "",
    inspectedFiles: [],
    ...(m?.build ? { build: m.build } : {}),
    ...(m?.run ? { run: m.run } : {}),
    ...(m?.check ? { check: m.check } : {}),
    ...(m?.mode !== "goal" && mode !== "goal" && m?.score?.metric
      ? { metric: m.score.metric, direction: m.score.direction }
      : {}),
    ...(m?.goals?.length ? { goals: m.goals } : {}),
    ...(m?.secondaryMetrics?.length ? { secondaryMetrics: m.secondaryMetrics } : {}),
    ...(m?.tertiaryMetrics?.length ? { tertiaryMetrics: m.tertiaryMetrics } : {}),
    ...(m?.guards?.length ? { guards: m.guards } : {}),
    editablePaths: m?.editable_paths ?? parseEditablePathsFromYaml(trimmed),
    ...(m?.device ? { device: m.device } : {}),
    ...(cleanRuntime ? { runtime: cleanRuntime as Api.CampaignRuntimeSpec } : {}),
  };
  if (!m) return baseProposal;
  const effectiveMode = m.mode ?? mode ?? "hill_climb";
  const cleanDraft = proposalToDraft(
    { ...baseProposal, runtime: (cleanRuntime ?? {}) as Api.CampaignRuntimeSpec },
    effectiveMode,
  );
  return { ...baseProposal, yaml: applyProposalEditsToYaml(trimmed, cleanDraft, effectiveMode) };
}

export function proposalToDraft(
  p?: Api.BootstrapProposal,
  mode?: Api.RunDetail["mode"],
): ProposalEditDraft {
  const proposedPaths = extractProposalEditablePaths(p);
  const proposedRuntime = extractProposalRuntime(p);
  const runtimeDraft = runtimeSpecToDraft(proposedRuntime, { defaultBootstrap: false });
  runtimeDraft.bootstrap = false;
  return {
    build: p?.build ?? "",
    run: p?.run ?? "",
    check: p?.check ?? "",
    metric: p?.metric ?? (mode === "goal" ? "" : "time_ms"),
    direction: p?.direction ?? "min",
    goals: (p?.goals ?? []).map((g) => ({
      key: nextBootstrapRowKey("goal"),
      id: g.id,
      run: g.run,
      metric: g.metric ?? "",
      op: g.op ?? "",
      value: g.value !== undefined ? String(g.value) : "",
      review: Boolean(g.review),
    })),
    secondaryMetrics: (p?.secondaryMetrics ?? []).map((m) => ({
      key: nextBootstrapRowKey("sec"),
      metric: m.metric,
      direction: m.direction ?? "min",
      unit: m.unit ?? "",
      label: m.label ?? "",
    })),
    tertiaryMetrics: (p?.tertiaryMetrics ?? []).map((m) => ({
      key: nextBootstrapRowKey("ter"),
      metric: m.metric,
      direction: m.direction ?? "min",
      unit: m.unit ?? "",
      label: m.label ?? "",
    })),
    guards: (p?.guards ?? []).map((g) => ({
      key: nextBootstrapRowKey("grd"),
      metric: g.metric,
      op: g.op,
      value: String(g.value),
      label: g.label ?? "",
    })),
    editablePaths: isAllEditablePaths(proposedPaths) ? "" : proposedPaths.join(", "),
    runtime: runtimeDraft,
    chosenRuntimeMode: runtimeModeFromSpec(proposedRuntime),
  };
}

const MANAGED_TOP_KEYS = new Set([
  "runtime",
  "build",
  "run",
  "check",
  "score",
  "goals",
  "secondary_metrics",
  "secondaryMetrics",
  "tertiary_metrics",
  "tertiaryMetrics",
  "guards",
  "editable_paths",
  "editablePaths",
]);

export function applyProposalEditsToYaml(
  baseYaml: string,
  edits: ProposalEditDraft,
  mode: Api.RunDetail["mode"],
): string {
  const kept: string[] = [];
  let liveLine = "";
  let skippingBlock = false;

  for (const rawLine of baseYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;
    if (skippingBlock) {
      if (!trimmed || indent > 0) continue;
      skippingBlock = false;
    }
    if (indent === 0 && trimmed && !trimmed.startsWith("#")) {
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        const key = trimmed.slice(0, colon).trim();
        if (MANAGED_TOP_KEYS.has(key)) {
          skippingBlock = true;
          continue;
        }
        if (key === "live") {
          liveLine = rawLine;
          continue;
        }
      }
    }
    kept.push(rawLine);
  }

  while (kept.length > 0 && !kept[kept.length - 1]?.trim()) kept.pop();

  const out = [...kept];
  const modeReqs = Api.resolveModeRuntimeRequirements(mode);
  if (modeReqs.supportsRuntimeConfig) {
    out.push(...renderRuntimeYamlLines(edits.runtime, { allowBootstrap: false }));
  }
  if (edits.build.trim()) out.push(`build: ${yamlScalar(edits.build.trim())}`);
  if (edits.run.trim()) out.push(`run: ${yamlScalar(edits.run.trim())}`);
  if (edits.check.trim()) out.push(`check: ${yamlScalar(edits.check.trim())}`);

  if (mode !== "goal" || edits.metric.trim()) {
    const metric = edits.metric.trim() || "time_ms";
    out.push(`score: { metric: ${yamlScalar(metric, true)}, direction: ${edits.direction} }`);
  }

  const validGoals = edits.goals.filter((g) => g.id.trim() && g.run.trim());
  if (validGoals.length > 0) {
    out.push("goals:");
    for (const g of validGoals) {
      const parts = [
        `id: ${yamlScalar(g.id.trim(), true)}`,
        `run: ${yamlScalar(g.run.trim(), true)}`,
      ];
      if (g.metric.trim()) parts.push(`metric: ${yamlScalar(g.metric.trim(), true)}`);
      if (g.op) parts.push(`op: ${JSON.stringify(g.op)}`);
      const num = g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN;
      if (Number.isFinite(num)) parts.push(`value: ${num}`);
      if (g.review) parts.push("review: true");
      out.push(`  - { ${parts.join(", ")} }`);
    }
  }

  const emitMetricList = (key: string, items: readonly BootstrapMetricDraft[]) => {
    const valid = items.filter((m) => m.metric.trim());
    if (!valid.length) return;
    out.push(`${key}:`);
    for (const m of valid) {
      const parts = [`metric: ${yamlScalar(m.metric.trim(), true)}`, `direction: ${m.direction}`];
      if (m.unit.trim()) parts.push(`unit: ${yamlScalar(m.unit.trim(), true)}`);
      if (m.label.trim()) parts.push(`label: ${yamlScalar(m.label.trim(), true)}`);
      out.push(`  - { ${parts.join(", ")} }`);
    }
  };
  emitMetricList("secondary_metrics", edits.secondaryMetrics);
  emitMetricList("tertiary_metrics", edits.tertiaryMetrics);

  const validGuards = edits.guards
    .map((g) => ({ ...g, num: g.value.trim() !== "" ? Number(g.value.trim()) : Number.NaN }))
    .filter((g) => g.metric.trim() && Number.isFinite(g.num));
  if (validGuards.length > 0) {
    out.push("guards:");
    for (const g of validGuards) {
      const parts = [
        `metric: ${yamlScalar(g.metric.trim(), true)}`,
        `op: ${JSON.stringify(g.op)}`,
        `value: ${g.num}`,
      ];
      if (g.label.trim()) parts.push(`label: ${yamlScalar(g.label.trim(), true)}`);
      out.push(`  - { ${parts.join(", ")} }`);
    }
  }

  const paths = parseEditablePathsInput(edits.editablePaths);
  if (!isAllEditablePaths(paths)) {
    out.push(`editable_paths: [${paths.map((p) => yamlScalar(p, true)).join(", ")}]`);
  }

  if (liveLine) out.push(liveLine);
  return out.join("\n");
}

export function buildConfirmBootstrapPayload(
  opts: Readonly<{
    activeYaml: string;
    rawYamlMode: boolean;
    edits: ProposalEditDraft;
    mode: Api.RunDetail["mode"];
  }>,
): Omit<Api.ConfirmBootstrapInput, "runId"> {
  const modeReqs = Api.resolveModeRuntimeRequirements(opts.mode);
  const body: Omit<Api.ConfirmBootstrapInput, "runId"> = {
    ...(opts.activeYaml.trim() ? { yaml: opts.activeYaml } : {}),
  };
  if (!opts.rawYamlMode && modeReqs.supportsRuntimeConfig) {
    return {
      ...body,
      runtime: runtimeDraftToInput(opts.edits.runtime, { allowBootstrap: false }),
    };
  }
  return body;
}

export function isActiveRuntimePrepareStatus(status?: string | null): boolean {
  return status === "preparing" || status === "pulling" || status === "building";
}

export function runtimePrepareFailureKey(
  runId: string | undefined,
  prep: Pick<Api.RunRuntimePrepareState, "updatedAt"> | null | undefined,
): string {
  return `${runId ?? ""}:${prep?.updatedAt ?? ""}`;
}

export function runStartupKey(
  runId: string | undefined,
  startup: Pick<NonNullable<Api.RunDetail["startup"]>, "epoch"> | null | undefined,
  judgeEpoch?: number,
): string {
  return `${runId ?? ""}:${startup?.epoch ?? judgeEpoch ?? 1}`;
}

export function shouldShowRunInitializingScreen(
  run:
    | Readonly<{
        runId?: string;
        status?: Api.RunDetail["status"];
        startup?: Api.RunDetail["startup"] | null;
        runtimePrepare?: Api.RunRuntimePrepareState | Api.RunDetail["runtimePrepare"] | null;
        judgeEpoch?: number;
      }>
    | null
    | undefined,
  opts?: Readonly<{
    dismissedFailedPrepKey?: string;
    dismissedStartupKey?: string;
  }>,
): boolean {
  if (!run) return false;
  if (run.status !== "running" && run.status !== "paused") return false;
  const startup = run.startup ?? undefined;
  // Legacy runs (startup === undefined) treat startup.stage as "ready" and never flip mid-run.
  if (!startup || startup.stage === "ready") return false;

  const prep = run.runtimePrepare;
  const isPrepFailed = prep?.status === "failed";
  if (isPrepFailed) {
    if (
      opts?.dismissedFailedPrepKey &&
      opts.dismissedFailedPrepKey === runtimePrepareFailureKey(run.runId, prep)
    ) {
      return false;
    }
    return true;
  }

  if (run.status !== "running") return false;
  if (
    opts?.dismissedStartupKey &&
    opts.dismissedStartupKey === runStartupKey(run.runId, startup, run.judgeEpoch)
  ) {
    return false;
  }
  return true;
}

export function shouldShowRuntimePrepareScreen(
  run:
    | Readonly<{
        runId?: string;
        status?: Api.RunDetail["status"];
        startup?: Api.RunDetail["startup"] | null;
        runtimePrepare?: Api.RunRuntimePrepareState | Api.RunDetail["runtimePrepare"] | null;
        judgeEpoch?: number;
      }>
    | null
    | undefined,
  _attemptsCount: number,
  opts?: Readonly<{
    latestAttemptEpoch?: number;
    dismissedFailedPrepKey?: string;
    dismissedStartupKey?: string;
  }>,
): boolean {
  return shouldShowRunInitializingScreen(run, opts);
}

/**
 * Computes a namespaced dedup key for a bootstrap log entry so server-buffered IDs
 * (`srv:<id>` or `boot:<runId>:<seq>`) never collide with client `liveSeq` (`live:<id>`).
 */
export function bootstrapLogEntryKey(entry: Api.LiveMessage, origin: "server" | "live"): string {
  if (entry.entryId?.trim()) return entry.entryId.trim();
  return origin === "server" ? `srv:${entry.id}` : `live:${entry.id}`;
}

function bootstrapLogDedupKeys(entry: Api.LiveMessage, origin: "server" | "live"): string[] {
  const keys = [bootstrapLogEntryKey(entry, origin)];
  if (typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > 0) {
    keys.push(`seq:${entry.seq}`);
  }
  return keys;
}

/**
 * Merges incoming server-hydrated or live SSE bootstrap log entries without numeric ID
 * collisions or duplicate rows across SSE reconnects (MED-03).
 */
export function mergeBootstrapLogEntries(
  prev: readonly Api.LiveMessage[],
  incoming: readonly Api.LiveMessage[],
  origin: "server" | "live",
): Api.LiveMessage[] {
  if (incoming.length === 0) return [...prev];
  const normalize = (m: Api.LiveMessage, src: "server" | "live"): Api.LiveMessage => {
    const key = bootstrapLogEntryKey(m, src);
    return m.entryId === key ? m : { ...m, entryId: key };
  };

  if (origin === "server") {
    const seen = new Set<string>();
    const serverEntries: Api.LiveMessage[] = [];
    for (const raw of incoming) {
      const norm = normalize(raw, "server");
      const keys = bootstrapLogDedupKeys(norm, "server");
      if (keys.some((k) => seen.has(k))) continue;
      for (const k of keys) seen.add(k);
      serverEntries.push(norm);
    }
    const tail: Api.LiveMessage[] = [];
    for (const existing of prev) {
      const existingOrigin =
        existing.entryId &&
        (existing.entryId.startsWith("srv:") || existing.entryId.startsWith("boot:"))
          ? "server"
          : "live";
      const norm = normalize(existing, existingOrigin);
      const keys = bootstrapLogDedupKeys(norm, existingOrigin);
      if (keys.some((k) => seen.has(k))) continue;
      for (const k of keys) seen.add(k);
      tail.push(norm);
    }
    return [...serverEntries, ...tail];
  }

  const seen = new Set<string>();
  const out: Api.LiveMessage[] = [];
  for (const existing of prev) {
    const existingOrigin =
      existing.entryId &&
      (existing.entryId.startsWith("srv:") || existing.entryId.startsWith("boot:"))
        ? "server"
        : "live";
    const norm = normalize(existing, existingOrigin);
    for (const k of bootstrapLogDedupKeys(norm, existingOrigin)) seen.add(k);
    out.push(norm);
  }
  for (const raw of incoming) {
    const norm = normalize(raw, "live");
    const keys = bootstrapLogDedupKeys(norm, "live");
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    out.push(norm);
  }
  return out;
}
