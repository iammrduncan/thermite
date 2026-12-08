import type { MockControlController, MockRouteOverride } from "./mock-control.ts";
import type { MockupScenarioId } from "./scenarios.ts";

export type MockupPhaseStatus = "active" | "completed";

export interface MockupPhaseTab {
  readonly id: string;
  readonly label: string;
  readonly hash: string;
  readonly wave?: string;
}

export interface MockupPhaseToggleOption {
  readonly value: string;
  readonly label: string;
}

export interface MockupPhaseToggle {
  readonly id: string;
  readonly label: string;
  readonly options: readonly MockupPhaseToggleOption[];
  readonly defaultValue: string;
}

export interface MockupPhaseNoteRule {
  readonly tabId?: string;
  readonly tabIds?: readonly string[];
  readonly paths?: readonly string[];
  readonly pathPrefix?: string;
  /** Optional state conditions (toggle IDs or `scenario`) that narrow when this note applies. */
  readonly when?: Readonly<Record<string, string>>;
  readonly title: string;
  readonly wave?: string;
  readonly req?: string;
  readonly surface: string;
  readonly slots: readonly string[];
  readonly whatChanges: string;
  readonly why: string;
  readonly checks: readonly string[];
  readonly openQuestion?: string;
}

export interface MockupPhaseManifest {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly phaseDoc: string;
  readonly baseCommit: string;
  readonly status?: MockupPhaseStatus;
  readonly archivedAt?: string;
  readonly defaultScenario?: MockupScenarioId;
  readonly tabs: readonly MockupPhaseTab[];
  readonly toggles?: readonly MockupPhaseToggle[];
  readonly notes: readonly MockupPhaseNoteRule[];
}

export interface MockupPhaseCatalogEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly phaseDoc: string;
  readonly baseCommit: string;
  readonly status: MockupPhaseStatus;
  readonly archivedAt?: string;
  readonly hasPatch: boolean;
}

export interface MockupPhaseCatalogResponse {
  readonly active: readonly MockupPhaseCatalogEntry[];
  readonly archived: readonly MockupPhaseCatalogEntry[];
  readonly defaultPhaseId: string;
}

export interface ResolvedPhaseNote {
  readonly title: string;
  readonly wave?: string;
  readonly req?: string;
  readonly surface: string;
  readonly slots: readonly string[];
  readonly whatChanges: string;
  readonly why: string;
  readonly checks: readonly string[];
  readonly openQuestion?: string;
  readonly unchanged?: boolean;
}

export interface MockupPhaseRuntimeContext {
  readonly toggles: Readonly<Record<string, string>>;
  readonly scenario: MockupScenarioId;
  readonly controller: MockControlController;
  readonly resetSeq?: number;
}

export interface MockupPhaseMockModule {
  readonly createRouteOverrides?: (
    toggles: Readonly<Record<string, string>>,
  ) => readonly MockRouteOverride[];
  readonly installRuntime?: (ctx: MockupPhaseRuntimeContext) => (() => void) | undefined;
  readonly resetRuntime?: (ctx: MockupPhaseRuntimeContext) => void;
}

export const BASELINE_PHASE_ID = "baseline" as const;

export const BASELINE_TABS: readonly MockupPhaseTab[] = [
  { id: "home", label: "Home", hash: "#/" },
  { id: "campaigns", label: "Campaigns", hash: "#/campaigns" },
  { id: "run", label: "Run", hash: "#/runs/run_goal_cuda" },
  { id: "compute", label: "Compute", hash: "#/compute" },
  { id: "knowledge", label: "Knowledge", hash: "#/knowledge" },
  { id: "explorer", label: "Explorer", hash: "#/explorer" },
  { id: "setup", label: "Setup", hash: "#/setup" },
];

export function parseMockupHashPath(rawHash: string): {
  readonly path: string;
  readonly query: URLSearchParams;
} {
  const stripped = (rawHash || "#/").replace(/^#\/?/, "");
  const hashCut = stripped.split("#", 1)[0] ?? "";
  const qIdx = hashCut.indexOf("?");
  const path = (qIdx >= 0 ? hashCut.slice(0, qIdx) : hashCut).replace(/\/+$/, "");
  const queryStr = qIdx >= 0 ? hashCut.slice(qIdx + 1) : "";
  return { path, query: new URLSearchParams(queryStr) };
}

export function resolveBaselineTabId(routeHash: string): string {
  const { path } = parseMockupHashPath(routeHash);
  if (path === "campaigns" || path === "campaigns/new") return "campaigns";
  if (path.startsWith("runs/")) return "run";
  if (path === "compute" || path.startsWith("compute/")) return "compute";
  if (path === "knowledge") return "knowledge";
  if (path === "explorer") return "explorer";
  if (path === "setup" || path.startsWith("setup/") || path === "profile") return "setup";
  return "home";
}

export function resolvePhaseTabId(
  manifest: Pick<MockupPhaseManifest, "tabs"> | null | undefined,
  routeHash: string,
): string | null {
  if (!manifest) return resolveBaselineTabId(routeHash);
  const currentPath = parseMockupHashPath(routeHash).path;
  // Exact hash match (including query) wins first, then exact path match, then longest path prefix.
  for (const tab of manifest.tabs) {
    if (tab.hash === routeHash) return tab.id;
  }
  for (const tab of manifest.tabs) {
    if (parseMockupHashPath(tab.hash).path === currentPath) return tab.id;
  }
  let best: { id: string; len: number } | null = null;
  for (const tab of manifest.tabs) {
    const tabPath = parseMockupHashPath(tab.hash).path;
    if (
      tabPath &&
      (currentPath === tabPath || currentPath.startsWith(`${tabPath}/`)) &&
      (!best || tabPath.length > best.len)
    ) {
      best = { id: tab.id, len: tabPath.length };
    }
  }
  return best?.id ?? null;
}

export function defaultToggleValues(
  manifest: Pick<MockupPhaseManifest, "toggles"> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!manifest?.toggles) return out;
  for (const toggle of manifest.toggles) {
    out[toggle.id] = toggle.defaultValue;
  }
  return out;
}

export function parseToggleValues(
  manifest: Pick<MockupPhaseManifest, "toggles"> | null | undefined,
  raw: string | null | undefined,
): Record<string, string> {
  const defaults = defaultToggleValues(manifest);
  if (!manifest?.toggles || !raw) return defaults;
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    const def = manifest.toggles.find((t) => t.id === key);
    if (def?.options.some((o) => o.value === val)) {
      defaults[key] = val;
    }
  }
  return defaults;
}

export function serializeToggleValues(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

function noteRuleMatches(
  rule: MockupPhaseNoteRule,
  ctx: {
    readonly path: string;
    readonly activeTabId: string | null;
    readonly scenario: MockupScenarioId;
    readonly toggles: Readonly<Record<string, string>>;
  },
): number {
  let score = 0;

  if (rule.tabId !== undefined) {
    if (ctx.activeTabId !== rule.tabId) return -1;
    score += 10;
  }
  if (rule.tabIds && rule.tabIds.length > 0) {
    if (!ctx.activeTabId || !rule.tabIds.includes(ctx.activeTabId)) return -1;
    score += 8;
  }
  if (rule.paths && rule.paths.length > 0) {
    const normalized = rule.paths.map((p) => parseMockupHashPath(p).path);
    if (!normalized.includes(ctx.path)) return -1;
    score += 12;
  }
  if (rule.pathPrefix !== undefined) {
    const pref = parseMockupHashPath(rule.pathPrefix).path;
    if (ctx.path !== pref && !ctx.path.startsWith(`${pref}/`)) return -1;
    score += 6 + pref.length;
  }

  if (rule.when) {
    for (const [k, expected] of Object.entries(rule.when)) {
      const actual = k === "scenario" ? ctx.scenario : ctx.toggles[k];
      if (actual !== expected) return -1;
      score += 20;
    }
  }

  return score > 0 ? score : -1;
}

export function resolveManifestNote(
  manifest: MockupPhaseManifest,
  ctx: {
    readonly routeHash: string;
    readonly activeTabId: string | null;
    readonly scenario: MockupScenarioId;
    readonly toggles: Readonly<Record<string, string>>;
  },
): ResolvedPhaseNote {
  const { path } = parseMockupHashPath(ctx.routeHash);
  let bestRule: MockupPhaseNoteRule | null = null;
  let bestScore = -1;

  for (const rule of manifest.notes) {
    const score = noteRuleMatches(rule, { ...ctx, path });
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule) {
    return {
      title: bestRule.title,
      ...(bestRule.wave ? { wave: bestRule.wave } : {}),
      ...(bestRule.req ? { req: bestRule.req } : {}),
      surface: bestRule.surface,
      slots: bestRule.slots,
      whatChanges: bestRule.whatChanges,
      why: bestRule.why,
      checks: bestRule.checks,
      ...(bestRule.openQuestion ? { openQuestion: bestRule.openQuestion } : {}),
    };
  }

  return {
    title: `Unchanged Screen (${manifest.title})`,
    surface: `packages/ui/src/App.tsx · ${ctx.routeHash || "#/"}`,
    slots: [],
    unchanged: true,
    whatChanges: `This route is not modified by "${manifest.title}". Select one of the numbered phase tabs in the Mockup Bar to inspect this phase's patched screens.`,
    why: "Phase notes are scoped strictly to the screens and slots changed by the selected phase rather than repeating generic app descriptions.",
    checks: [
      "Click a numbered phase tab in the Mockup Bar to inspect the patched screens for this phase.",
      "Or use the Phase dropdown to compare against Live v1 (no patch) or an archived phase.",
    ],
  };
}
