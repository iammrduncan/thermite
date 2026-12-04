import type * as Api from "./api.ts";
import {
  isAllEditablePaths,
  parseEditablePathsFromYaml,
  parseEditablePathsInput,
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
};

export function extractProposalEditablePaths(proposal?: Api.BootstrapProposal): string[] {
  if (!proposal) return [];
  const direct = (proposal.editablePaths ?? []).map((s) => s.trim()).filter(Boolean);
  if (direct.length > 0) return direct;
  if (proposal.yaml) return parseEditablePathsFromYaml(proposal.yaml);
  return [];
}

export function proposalToDraft(
  p?: Api.BootstrapProposal,
  mode?: Api.RunDetail["mode"],
): ProposalEditDraft {
  const proposedPaths = extractProposalEditablePaths(p);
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
  };
}

const MANAGED_TOP_KEYS = new Set([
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
