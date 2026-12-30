import { randomUUID } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import type { Capability, PolicyGrant } from "@thermite/core/policy";
import type { ThermyDoorBridge } from "./door-bridge.ts";
import {
  listThermySkillPluginItems,
  parseThermySkillPluginId,
  toThermySkillPluginId,
} from "./skills.ts";

export type ThermyPermissionMode = "ask" | "auto" | "yolo";
export type ThermyPermissionAnswer = "once" | "always" | "deny" | "dismiss";
export type ThermyScopeKind = "general" | "campaign" | "inbox" | "page";
export type ThermyBriefingStatus =
  "none" | "queued" | "investigating" | "ready" | "failed" | "skipped";
export type ThermyBriefingEffort = "default" | "low" | "medium" | "high";
export type ThermyHomeBriefingSource = "thermy" | "deterministic";
export type ThermyHomeBriefingStatus = "ready" | "updating" | "fallback" | "failed";

export type ThermyInvestigationStep = Readonly<{
  tool: string;
  summary: string;
  ok: boolean;
  durationMs?: number;
}>;

export type ThermyAutonomousInboxTurnInput = Readonly<{
  ownerPrincipalId: string;
  itemId: string;
  runId: string;
  sessionTitle: string;
  existingSessionId?: string;
  promptText: string;
  shownText?: string;
  effort?: string;
  readOnlyGrant: PolicyGrant;
  signal: AbortSignal;
  onSessionReady?: (sessionId: string, messageId: string) => void | Promise<void>;
}>;

export type ThermyAutonomousInboxTurnResult = Readonly<{
  sessionId: string;
  turnId: string;
  reply: string;
  steps: readonly ThermyInvestigationStep[];
  toolStepsCount: number;
  cancelled?: boolean;
  error?: string;
  model?: string;
}>;

export type ThermyHomeSummaryAskInput = Readonly<{
  ownerPrincipalId: string;
  instructions: string;
  text: string;
  effort?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export type ThermyHomeSummaryAskResult = Readonly<{
  text: string;
  model?: string;
}>;

export function isIsolatedOverlayScope(scopeKind?: ThermyScopeKind | null): boolean {
  return scopeKind === "campaign" || scopeKind === "inbox" || scopeKind === "page";
}
export type ThermySoulSource = "default" | "override" | "external_plugin";

/**
 * Locked first-class fxbot plugin allowlist (`docs/plan/v1/phases/_completed/thermy.md` §1.2).
 * Explicitly excludes `web-pairing`, `computer`, `herdr`, `chat-rooms`, `messages`, `web`,
 * and all non-allowlisted / arbitrary Git repositories.
 */
export const THERMY_ALLOWED_BOT_PLUGINS: ReadonlySet<string> = new Set([
  "permissions",
  "thermite-bridge",
  "thermite-web",
  "routines",
  "pages",
  "mermaid",
  "soul",
  "vault",
  "dreams",
  "subagents",
]);

export const DEFAULT_THERMY_INSTRUCTIONS =
  "You are Thermy, Thermite's embedded AI research copilot. You run directly inside Thermite Control with in-process tools (`thermite_*`) to inspect and steer campaigns, runs, attempts, diffs, logs, metrics, needs, compute machines, knowledge collections, dashboards, and notebooks; web research tools (`thermite_web_search`, `thermite_web_fetch`, `thermite_web_research`) powered by the user's configured Thermite Setup › Web providers; and `thermite_screen_read` to read the exact Thermite screen you and the user are viewing together. When a message comes from the overlay on a Thermite campaign or run page, treat contextual questions as referring to that page/campaign and inspect live data with your tools before answering.";

export const THERMY_DEFAULT_ENABLED_BOT_PLUGINS: readonly string[] = [
  "routines",
  "pages",
  "mermaid",
] as const;

export const THERMY_BLOCKED_BOT_PLUGINS: ReadonlySet<string> = new Set([
  "web-pairing",
  "computer",
  "herdr",
  "chat-rooms",
  "messages",
  "web",
]);

export function isAllowedBotPlugin(
  slug: string,
  source?: { repo?: string; path?: string; local?: string },
): boolean {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return false;
  if (THERMY_BLOCKED_BOT_PLUGINS.has(normalized)) return false;
  if (!THERMY_ALLOWED_BOT_PLUGINS.has(normalized)) return false;
  if (source?.repo) {
    const repo = source.repo
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/github\.com\//, "")
      .replace(/\.git$/, "");
    if (repo !== "iammrduncan/fxbot") return false;
  }
  return true;
}

export type ThermySurface = "corner" | "workbench" | "home" | "inbox" | "campaign_setup";

export type ThermyCampaignSetupMeta = Readonly<{
  entry?: "guided" | "template_guided";
  templateId?: string;
  blankMode?: "hill_climb" | "goal" | "research";
  draftName?: string;
  draftMode?: "hill_climb" | "goal" | "research";
  draftDevice?: string;
  draftRepoUrl?: string;
  draftYaml?: string;
  dryRunSummary?: string;
}>;

export type ThermyRouteContext = Readonly<{
  path: string;
  label?: string;
  surface?: ThermySurface;
  runId?: string;
  campaignId?: string;
  campaignName?: string;
  machineId?: string;
  activeTab?: string;
  screenSummary?: string;
  clientId?: string;
  view?: Readonly<Record<string, unknown>>;
  campaignSetup?: ThermyCampaignSetupMeta;
}>;

export type ThermyChatStep =
  | Readonly<{
      type: "reasoning";
      id?: string;
      text: string;
    }>
  | Readonly<{
      type: "tool";
      id: string;
      name: string;
      done: boolean;
      error?: boolean;
      input?: unknown;
      inputPreview?: string;
      output?: string;
      durationMs?: number;
    }>;

export type ThermyChatPart =
  | ThermyChatStep
  | Readonly<{
      type: "text";
      id?: string;
      text: string;
    }>;

export type ThermyChatTurn = Readonly<{
  id: string;
  userText?: string;
  files?: readonly string[];
  steps?: readonly ThermyChatStep[];
  parts?: readonly ThermyChatPart[];
  reply?: string;
  done: boolean;
  error?: string;
  createdAt?: string;
}>;

export type ThermySessionSummary = Readonly<{
  id: string;
  title: string;
  updatedAt: string;
  current: boolean;
  inboxItemId?: string;
  scopeKind?: ThermyScopeKind;
  scopeId?: string;
  campaignName?: string;
  runId?: string;
  compactedFrom?: string;
  turnCount: number;
  lastPreview?: string;
}>;

export type ThermyGetSessionOptions = Readonly<{
  limit?: number;
  beforeTurnId?: string;
}>;

export function paginateThermyTurns(
  turns: readonly ThermyChatTurn[],
  opts?: ThermyGetSessionOptions,
): Readonly<{ turns: ThermyChatTurn[]; hasMore?: boolean }> {
  const hasLimit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0;
  const beforeId = opts?.beforeTurnId?.trim() || "";
  if (!hasLimit && !beforeId) {
    return { turns: [...turns] };
  }
  const end = beforeId
    ? (() => {
        const idx = turns.findIndex((t) => t.id === beforeId);
        return Math.max(idx, 0);
      })()
    : turns.length;
  const lim = hasLimit ? Math.max(1, Math.min(200, Math.floor(opts.limit as number))) : end;
  const start = Math.max(0, end - lim);
  return {
    turns: turns.slice(start, end),
    hasMore: start > 0,
  };
}

export type ThermySessionDetail = Readonly<{
  id: string;
  title: string;
  updatedAt: string;
  current: boolean;
  inboxItemId?: string;
  scopeKind?: ThermyScopeKind;
  scopeId?: string;
  campaignName?: string;
  runId?: string;
  compactedFrom?: string;
  turns: readonly ThermyChatTurn[];
  hasMore?: boolean;
}>;

export type ThermyPermissionAsk = Readonly<{
  id: string;
  sessionId: string;
  tool: string;
  reason?: string;
  input: Readonly<Record<string, unknown>>;
  state: "open" | "expired" | "allowed" | "always" | "denied";
  mandatoryHold?: boolean;
  createdAt?: string;
}>;

export type ThermyPermissionRule = Readonly<{
  id: string;
  tool: string;
  input?: string;
  addedAt: string;
}>;

export type ThermyPermissionsSnapshot = Readonly<{
  mode: ThermyPermissionMode;
  reviewerProvider?: string;
  reviewerModel?: string;
  reviewerEffort?: string;
  asks: readonly ThermyPermissionAsk[];
  rules: readonly ThermyPermissionRule[];
}>;

export type ThermyConfig = Readonly<{
  providerId?: string;
  model?: string;
  effort?: string;
  instructions?: string;
  dailySpendCapUsd?: number | null;
  soulOverride?: string | null;
  idleCompactMinutes?: number;
  idleCompactTokens?: number;
  compactProvider?: string | null;
  compactModel?: string | null;
  autoBriefInbox?: boolean;
  autoBriefHome?: boolean;
  autoBriefEffort?: ThermyBriefingEffort;
  autoBriefKinds?: readonly string[];
}>;

export type ThermyMemoryItem = Readonly<{
  id: string;
  text: string;
  updatedAt: string;
  by: "Thermy" | "You";
}>;

export type ThermyLibraryItem = Readonly<{
  id: string;
  name: string;
  type: string;
  sizeBytes: number;
  updatedAt: string;
  previewText?: string;
}>;

export type ThermyLibraryFile = Readonly<{
  id: string;
  name: string;
  type: string;
  sha256: string;
  data: Uint8Array;
}>;

export type ThermyPageVersionSummary = Readonly<{
  n: number;
  title: string;
  at: string;
}>;

export type ThermyPageDetail = Readonly<{
  id: string;
  title: string;
  type: string;
  text: string;
  n: number;
  at: string;
  versions: readonly ThermyPageVersionSummary[];
  source: "pages" | "library";
  name?: string;
}>;

export type ThermyPageHtmlAsset = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;

export type ThermyPageDataSnapshot = Readonly<{
  data: unknown;
  at: string | null;
  waiting: boolean;
}>;

export type ThermyPageSavedOpInput = Readonly<{
  op: "get" | "set" | "del" | "list";
  key: string;
  value?: string;
}>;

const MAX_LIBRARY_PAGE_FALLBACK_BYTES = 512 * 1024;
const LIBRARY_TEXT_EXT_RE = /\.(md|markdown|txt|json|csv|ya?ml|log|html?|xml|sql|toml|ini|conf)$/i;
const LIBRARY_MARKDOWN_EXT_RE = /\.(md|markdown)$/i;

export const PAGE_SHELL_DEFAULT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
export const PAGE_FRAME_DEFAULT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

export function libraryFileToPageDetail(
  file: ThermyLibraryFile,
  updatedAt: string,
): ThermyPageDetail | null {
  if (file.data.byteLength > MAX_LIBRARY_PAGE_FALLBACK_BYTES) return null;
  const mime = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const isTextMime =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/x-yaml" ||
    mime === "application/yaml";
  const isTextExt = LIBRARY_TEXT_EXT_RE.test(file.name);
  if (!isTextMime && !isTextExt) return null;

  const isMarkdown = mime === "text/markdown" || LIBRARY_MARKDOWN_EXT_RE.test(file.name);
  const title = isMarkdown
    ? file.name.replace(LIBRARY_MARKDOWN_EXT_RE, "") || file.name
    : file.name;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(file.data);
  // Plain uploaded HTML files are never executed as HTML pages; render them safely as text.
  const safeType = isMarkdown ? "text/markdown" : "text/plain";
  return {
    id: file.id,
    title,
    name: file.name,
    type: safeType,
    text,
    n: 1,
    at: updatedAt,
    versions: [{ n: 1, title, at: updatedAt }],
    source: "library",
  };
}

export type ThermyBotPluginItem = Readonly<{
  id: string;
  name: string;
  kind: "code" | "mcp" | "skill";
  summary: string;
  enabled: boolean;
  core: boolean;
  installed: boolean;
  allowed: boolean;
  status: string;
}>;

export type ThermyStreamEvent = Readonly<{
  event:
    | "ready"
    | "turn"
    | "delta"
    | "step"
    | "permission"
    | "status"
    | "done"
    | "error"
    | "ping"
    | "session_moved"
    | "ui_command"
    | "inbox"
    | "briefing";
  data: Readonly<Record<string, unknown>>;
}>;

export type ThermySendInput = Readonly<{
  ownerPrincipalId: string;
  callerGrant: PolicyGrant;
  text: string;
  shown?: string;
  sessionId?: string;
  scopeKind?: ThermyScopeKind;
  scopeId?: string;
  runId?: string;
  clientId?: string;
  files?: readonly { id?: string; name: string; type?: string }[];
  routeContext?: ThermyRouteContext;
}>;

export type ThermySlashCommandDef = Readonly<{
  name: string;
  description: string;
}>;

export type ThermyBackendStatus = Readonly<{
  backend: "fxbot" | "stub";
  ready: boolean;
  degradedReason?: string;
  activeSessionId?: string;
  commands?: readonly ThermySlashCommandDef[];
}>;

export type ThermyBackend = Readonly<{
  readonly kind: "fxbot" | "stub";
  status(ownerPrincipalId: string): Promise<ThermyBackendStatus>;
  listSessions(
    ownerPrincipalId: string,
    opts?: {
      limit?: number;
      before?: string;
      scopeKind?: ThermyScopeKind;
      scopeId?: string;
      includeSuperseded?: boolean;
    },
  ): Promise<{ sessions: ThermySessionSummary[]; next: string | null }>;
  getSession(
    ownerPrincipalId: string,
    sessionId: string,
    opts?: ThermyGetSessionOptions,
  ): Promise<ThermySessionDetail>;
  newSession(
    ownerPrincipalId: string,
    opts?: {
      title?: string;
      inboxItemId?: string;
      scopeKind?: ThermyScopeKind;
      scopeId?: string;
      runId?: string;
      handoff?: string;
    },
  ): Promise<{ sessionId: string; title: string }>;
  send(input: ThermySendInput): Promise<{
    sessionId: string;
    messageId: string;
    handled?: boolean;
    movedFromSessionId?: string;
  }>;
  stop(
    ownerPrincipalId: string,
    sessionId?: string,
  ): Promise<{ stopped: true; sessionId?: string }>;
  getPermissions(ownerPrincipalId: string): Promise<ThermyPermissionsSnapshot>;
  resolvePermission(input: {
    ownerPrincipalId: string;
    callerGrant: PolicyGrant;
    askId: string;
    answer: ThermyPermissionAnswer;
    note?: string;
  }): Promise<{ ok: true; askId: string; answer: ThermyPermissionAnswer; savedRule?: boolean }>;
  setPermissionMode(input: {
    ownerPrincipalId: string;
    mode?: ThermyPermissionMode;
    reviewerProvider?: string;
    reviewerModel?: string;
    reviewerEffort?: string;
  }): Promise<{
    mode: ThermyPermissionMode;
    reviewerProvider?: string;
    reviewerModel?: string;
    reviewerEffort?: string;
  }>;
  deletePermissionRule(
    ownerPrincipalId: string,
    ruleId: string,
  ): Promise<{ deleted: true; ruleId: string }>;
  syncConfig(ownerPrincipalId: string, config: ThermyConfig): Promise<void>;
  listMemories(
    ownerPrincipalId: string,
    opts?: { query?: string; limit?: number },
  ): Promise<ThermyMemoryItem[]>;
  addMemory(ownerPrincipalId: string, text: string): Promise<ThermyMemoryItem>;
  deleteMemory(
    ownerPrincipalId: string,
    memoryId: string,
  ): Promise<{ deleted: true; memoryId: string }>;
  listLibrary(
    ownerPrincipalId: string,
    opts?: { query?: string; limit?: number },
  ): Promise<ThermyLibraryItem[]>;
  uploadLibrary(
    ownerPrincipalId: string,
    input: { name: string; contentType: string; data: Uint8Array },
  ): Promise<ThermyLibraryItem>;
  getLibraryFile(ownerPrincipalId: string, id: string): Promise<ThermyLibraryFile>;
  deleteLibrary(
    ownerPrincipalId: string,
    itemId: string,
  ): Promise<{ deleted: true; itemId: string }>;
  getPage(
    ownerPrincipalId: string,
    pageId: string,
    opts?: { version?: number },
  ): Promise<ThermyPageDetail>;
  getPageHtmlAsset(
    ownerPrincipalId: string,
    pageId: string,
    version: number,
    part: "shell" | "frame",
  ): Promise<ThermyPageHtmlAsset>;
  getPageData(
    ownerPrincipalId: string,
    pageId: string,
    version: number,
  ): Promise<ThermyPageDataSnapshot>;
  allowPageData(ownerPrincipalId: string, pageId: string, version: number): Promise<{ ok: true }>;
  tickPageTask(
    ownerPrincipalId: string,
    pageId: string,
    input: { n: number; line: number; done: boolean },
  ): Promise<{ n: number }>;
  restorePageVersion(
    ownerPrincipalId: string,
    pageId: string,
    version: number,
  ): Promise<{ ok: true }>;
  savedPageOp(
    ownerPrincipalId: string,
    pageId: string,
    input: ThermyPageSavedOpInput,
  ): Promise<{ value: unknown }>;
  sayFromPage(
    ownerPrincipalId: string,
    pageId: string,
    text: string,
    callerGrant?: PolicyGrant,
  ): Promise<{ ok: true }>;
  listBotPlugins(ownerPrincipalId?: string): Promise<ThermyBotPluginItem[]>;
  setBotPluginEnabled(
    pluginId: string,
    enabled: boolean,
    ownerPrincipalId?: string,
  ): Promise<{ pluginId: string; enabled: boolean; status: string }>;
  isExternalSoulEnabled?(): Promise<boolean>;
  emitUiCommand?(
    ownerPrincipalId: string,
    clientId: string,
    commandId: string,
    command: Readonly<Record<string, unknown>>,
  ): boolean;
  runAutonomousInboxBriefing?(
    input: ThermyAutonomousInboxTurnInput,
  ): Promise<ThermyAutonomousInboxTurnResult>;
  askAutonomousHomeSummary?(input: ThermyHomeSummaryAskInput): Promise<ThermyHomeSummaryAskResult>;
  cancelInboxSessionTurn?(ownerPrincipalId: string, sessionId: string): Promise<void>;
  subscribe(
    ownerPrincipalId: string,
    sessionId: string | undefined,
    listener: (ev: ThermyStreamEvent) => void,
    signal: AbortSignal,
    clientId?: string,
  ): () => void;
  close(opts?: { timeoutMs?: number }): Promise<void>;
}>;

export const DEFAULT_ALLOWLISTED_PLUGIN_CATALOG: readonly Omit<
  ThermyBotPluginItem,
  "enabled" | "installed" | "status"
>[] = [
  {
    id: "permissions",
    name: "Permissions",
    kind: "code",
    summary: "Ask / Auto / Yolo tool approval gate for Thermy mutations.",
    core: true,
    allowed: true,
  },
  {
    id: "thermite-bridge",
    name: "Thermite Bridge",
    kind: "code",
    summary:
      "In-process Door tool bridge for runs, campaigns, needs, compute, and live screen context.",
    core: true,
    allowed: true,
  },
  {
    id: "thermite-web",
    name: "Web (Thermite)",
    kind: "code",
    summary:
      "Web search, page fetch, and cited research backed by the providers configured in Setup › Web.",
    core: true,
    allowed: true,
  },
  {
    id: "routines",
    name: "Routines",
    kind: "code",
    summary: "Scheduled check-ins and morning brief follow-ups.",
    core: false,
    allowed: true,
  },
  {
    id: "pages",
    name: "Pages",
    kind: "code",
    summary: "Structured notes and run summaries authored by Thermy.",
    core: false,
    allowed: true,
  },
  {
    id: "mermaid",
    name: "Mermaid",
    kind: "code",
    summary: "Inline diagram rendering in Thermy responses.",
    core: false,
    allowed: true,
  },
  {
    id: "soul",
    name: "Soul",
    kind: "code",
    summary: "Persistent persona and lab-style guidelines.",
    core: false,
    allowed: true,
  },
  {
    id: "vault",
    name: "Vault",
    kind: "code",
    summary:
      "Logins, cards, contact details, and keys Thermy can use by name without seeing raw values.",
    core: false,
    allowed: true,
  },
  {
    id: "dreams",
    name: "Dreams",
    kind: "code",
    summary: "Background memory consolidation across past sessions.",
    core: false,
    allowed: true,
  },
  {
    id: "subagents",
    name: "Subagents",
    kind: "code",
    summary: "Delegate focused read-only investigation subtasks.",
    core: false,
    allowed: true,
  },
];

export type StubThermyInitialPage = Readonly<{
  id: string;
  ownerPrincipalId?: string;
  title: string;
  type?: "text/markdown" | "text/html";
  text: string;
  versions?: readonly { n: number; title: string; type?: string; text: string; at?: string }[];
  data?: unknown;
  pendingData?: unknown;
  granted?: boolean;
}>;

export type StubThermyBackendOptions = Readonly<{
  now?: () => number;
  degradedReason?: string;
  doorBridge?: ThermyDoorBridge;
  initialPages?: readonly StubThermyInitialPage[];
  initialAsks?: readonly (ThermyPermissionAsk & { ownerPrincipalId?: string })[];
  onAutonomousInboxBriefing?: (
    input: ThermyAutonomousInboxTurnInput,
  ) => Promise<Partial<ThermyAutonomousInboxTurnResult> & { reply: string }>;
  onAutonomousHomeSummary?: (
    input: ThermyHomeSummaryAskInput,
  ) => Promise<ThermyHomeSummaryAskResult>;
}>;

/**
 * Deterministic in-memory ThermyBackend for unit tests, PGlite `dev:portal`, and local dev
 * without a dedicated PostgreSQL `thermy_fxbot` database.
 * Uses ZERO background timers and ZERO Postgres pools.
 */
export function createStubThermyBackend(opts?: StubThermyBackendOptions): ThermyBackend {
  const now = opts?.now ?? (() => Date.now());
  const iso = () => new Date(now()).toISOString();

  type StoredSession = {
    id: string;
    ownerPrincipalId: string;
    title: string;
    updatedAt: string;
    inboxItemId?: string;
    scopeKind: ThermyScopeKind;
    scopeId: string;
    runId?: string;
    compactedFrom?: string;
    supersededAt?: string;
    turns: ThermyChatTurn[];
  };
  type StoredLibrary = ThermyLibraryItem & {
    ownerPrincipalId: string;
    sha256: string;
    data: Uint8Array;
  };
  type StoredPageVersion = {
    n: number;
    title: string;
    type: string;
    text: string;
    at: string;
  };
  type StoredPage = {
    id: string;
    ownerPrincipalId: string;
    versions: StoredPageVersion[];
    saved: Map<string, unknown>;
    data: unknown;
    dataAt: string | null;
    pendingData: unknown;
    grantedVersion: number | null;
  };

  const sessions = new Map<string, StoredSession>();
  const activeByOwner = new Map<string, string>();
  const asks = new Map<string, ThermyPermissionAsk & { ownerPrincipalId: string }>();
  for (const seedAsk of opts?.initialAsks ?? []) {
    asks.set(seedAsk.id, {
      ...seedAsk,
      ownerPrincipalId: seedAsk.ownerPrincipalId ?? "owner",
    });
  }
  const rules = new Map<string, ThermyPermissionRule & { ownerPrincipalId: string }>();
  const memories = new Map<string, ThermyMemoryItem & { ownerPrincipalId: string }>();
  const library = new Map<string, StoredLibrary>();
  const pages = new Map<string, StoredPage>();
  for (const seed of opts?.initialPages ?? []) {
    const owner = seed.ownerPrincipalId ?? "owner";
    const versions: StoredPageVersion[] = seed.versions?.length
      ? seed.versions.map((v) => ({
          n: v.n,
          title: v.title,
          type: v.type ?? seed.type ?? "text/markdown",
          text: v.text,
          at: v.at ?? iso(),
        }))
      : [
          {
            n: 1,
            title: seed.title,
            type: seed.type ?? "text/markdown",
            text: seed.text,
            at: iso(),
          },
        ];
    versions.sort((a, b) => b.n - a.n);
    const newest = versions[0];
    pages.set(seed.id, {
      id: seed.id,
      ownerPrincipalId: owner,
      versions,
      saved: new Map(),
      data: seed.data ?? null,
      dataAt: seed.data !== undefined ? iso() : null,
      pendingData: seed.pendingData ?? null,
      grantedVersion: seed.granted && newest ? newest.n : null,
    });
  }
  const disabledSkillsByOwner = new Map<string, Set<string>>();
  const pluginInstalled = new Set<string>([
    "permissions",
    "thermite-bridge",
    "thermite-web",
    ...THERMY_DEFAULT_ENABLED_BOT_PLUGINS,
  ]);
  const pluginEnabled = new Map<string, boolean>([
    ["permissions", true],
    ["thermite-bridge", true],
    ["thermite-web", true],
    ...THERMY_DEFAULT_ENABLED_BOT_PLUGINS.map((slug): [string, boolean] => [slug, true]),
  ]);
  const listeners = new Set<{
    ownerPrincipalId: string;
    sessionId?: string;
    clientId?: string;
    fn: (ev: ThermyStreamEvent) => void;
  }>();

  let permissionMode: ThermyPermissionMode = "ask";
  let reviewerProvider: string | undefined;
  let reviewerModel: string | undefined;
  let reviewerEffort: string | undefined;

  const emit = (ownerPrincipalId: string, sessionId: string | undefined, ev: ThermyStreamEvent) => {
    for (const sub of listeners) {
      if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
      if (sub.sessionId && sessionId && sub.sessionId !== sessionId) continue;
      try {
        sub.fn(ev);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const findActiveScopedSession = (
    ownerPrincipalId: string,
    scopeKind: ThermyScopeKind,
    scopeId: string,
  ): StoredSession | undefined => {
    for (const s of sessions.values()) {
      if (
        s.ownerPrincipalId === ownerPrincipalId &&
        s.scopeKind === scopeKind &&
        s.scopeId === scopeId &&
        !s.supersededAt
      ) {
        return s;
      }
    }
    return undefined;
  };

  const supersedeScope = (
    ownerPrincipalId: string,
    scopeKind: ThermyScopeKind,
    scopeId: string,
  ): StoredSession | undefined => {
    const active = findActiveScopedSession(ownerPrincipalId, scopeKind, scopeId);
    if (active) {
      active.supersededAt = iso();
    }
    return active;
  };

  const ensureSession = (
    ownerPrincipalId: string,
    sessionId?: string,
    scope?: { scopeKind?: ThermyScopeKind; scopeId?: string; runId?: string; title?: string },
  ): StoredSession => {
    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      return existing;
    }
    const scopeKind = scope?.scopeKind ?? "general";
    const scopeId = scope?.scopeId ?? "";
    if (isIsolatedOverlayScope(scopeKind)) {
      const existingScoped = findActiveScopedSession(ownerPrincipalId, scopeKind, scopeId);
      if (existingScoped) return existingScoped;
      const id = `sess_${randomUUID().slice(0, 12)}`;
      const fallbackTitle =
        scopeKind === "campaign"
          ? `Campaign: ${scopeId}`
          : scopeKind === "inbox"
            ? "Inbox thread"
            : scopeId
              ? scopeId.replace(/^(?:machine|plugin):/, "")
              : "Page thread";
      const created: StoredSession = {
        id,
        ownerPrincipalId,
        title: scope?.title || fallbackTitle,
        updatedAt: iso(),
        scopeKind,
        scopeId,
        ...(scopeKind === "inbox" && scopeId ? { inboxItemId: scopeId } : {}),
        ...(scope?.runId ? { runId: scope.runId } : {}),
        turns: [],
      };
      sessions.set(id, created);
      return created;
    }
    const currentId = activeByOwner.get(ownerPrincipalId);
    if (currentId) {
      const current = sessions.get(currentId);
      if (current && !current.supersededAt) return current;
    }
    const id = `sess_${randomUUID().slice(0, 12)}`;
    const created: StoredSession = {
      id,
      ownerPrincipalId,
      title: "New conversation",
      updatedAt: iso(),
      scopeKind: "general",
      scopeId: "",
      turns: [],
    };
    sessions.set(id, created);
    activeByOwner.set(ownerPrincipalId, id);
    return created;
  };

  return {
    kind: "stub",

    async status(ownerPrincipalId) {
      const activeSessionId = activeByOwner.get(ownerPrincipalId);
      return {
        backend: "stub",
        ready: !opts?.degradedReason,
        ...(opts?.degradedReason ? { degradedReason: opts.degradedReason } : {}),
        ...(activeSessionId ? { activeSessionId } : {}),
      };
    },

    async listSessions(ownerPrincipalId, q) {
      const limit = Math.max(1, Math.min(100, q?.limit ?? 30));
      const activeId = activeByOwner.get(ownerPrincipalId);
      const owned = [...sessions.values()]
        .filter((s) => s.ownerPrincipalId === ownerPrincipalId)
        .filter((s) => (q?.includeSuperseded ? true : !s.supersededAt))
        .filter((s) => (q?.scopeKind ? s.scopeKind === q.scopeKind : true))
        .filter((s) => (q?.scopeId !== undefined ? s.scopeId === q.scopeId : true))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      return {
        sessions: owned.map((s) => {
          const last = s.turns.at(-1);
          const preview = last?.reply ?? last?.userText;
          return {
            id: s.id,
            title: s.title,
            updatedAt: s.updatedAt,
            current: s.scopeKind === "general" ? s.id === activeId : !s.supersededAt,
            ...(s.inboxItemId ? { inboxItemId: s.inboxItemId } : {}),
            scopeKind: s.scopeKind,
            ...(s.scopeId ? { scopeId: s.scopeId } : {}),
            ...(s.runId ? { runId: s.runId } : {}),
            ...(s.compactedFrom ? { compactedFrom: s.compactedFrom } : {}),
            turnCount: s.turns.length,
            ...(preview ? { lastPreview: preview.slice(0, 140) } : {}),
          };
        }),
        next: null,
      };
    },

    async getSession(ownerPrincipalId, sessionId, q) {
      const s = sessions.get(sessionId);
      if (!s || s.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      const paged = paginateThermyTurns(s.turns, q);
      return {
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        current:
          s.scopeKind === "general"
            ? activeByOwner.get(ownerPrincipalId) === s.id
            : !s.supersededAt,
        ...(s.inboxItemId ? { inboxItemId: s.inboxItemId } : {}),
        scopeKind: s.scopeKind,
        ...(s.scopeId ? { scopeId: s.scopeId } : {}),
        ...(s.runId ? { runId: s.runId } : {}),
        ...(s.compactedFrom ? { compactedFrom: s.compactedFrom } : {}),
        turns: paged.turns,
        ...(paged.hasMore !== undefined ? { hasMore: paged.hasMore } : {}),
      };
    },

    async newSession(ownerPrincipalId, input) {
      const id = `sess_${randomUUID().slice(0, 12)}`;
      const scopeKind: ThermyScopeKind =
        input?.scopeKind ?? (input?.inboxItemId ? "inbox" : "general");
      const scopeId = input?.scopeId ?? input?.inboxItemId ?? "";
      const title = input?.title?.trim() || "New conversation";
      let prevSessionId: string | undefined;
      if (isIsolatedOverlayScope(scopeKind)) {
        const prev = supersedeScope(ownerPrincipalId, scopeKind, scopeId);
        if (prev) prevSessionId = prev.id;
      }
      const created: StoredSession = {
        id,
        ownerPrincipalId,
        title,
        updatedAt: iso(),
        ...(input?.inboxItemId ? { inboxItemId: input.inboxItemId } : {}),
        scopeKind,
        scopeId,
        ...(input?.runId ? { runId: input.runId } : {}),
        turns: [],
      };
      sessions.set(id, created);
      if (scopeKind === "general") {
        const prevGeneral = activeByOwner.get(ownerPrincipalId);
        activeByOwner.set(ownerPrincipalId, id);
        if (prevGeneral && prevGeneral !== id) {
          emit(ownerPrincipalId, prevGeneral, {
            event: "session_moved",
            data: {
              fromSessionId: prevGeneral,
              toSessionId: id,
              scopeKind: "general",
              reason: "fresh",
            },
          });
        }
      } else if (prevSessionId) {
        emit(ownerPrincipalId, prevSessionId, {
          event: "session_moved",
          data: {
            fromSessionId: prevSessionId,
            toSessionId: id,
            scopeKind,
            ...(scopeId ? { scopeId } : {}),
            reason: "fresh",
          },
        });
      }
      return { sessionId: id, title };
    },

    async send(input) {
      const rawText = input.text.trim();
      const compactMatch = /^\/compact(?:\s+([\s\S]*))?$/i.exec(rawText);
      const freshMatch = /^\/fresh(?:\s+([\s\S]*))?$/i.exec(rawText);
      const clearMatch = /^\/(?:clear|new)(?:\s+([\s\S]*))?$/i.exec(rawText);
      const stopMatch = /^\/stop(?:\s+[\s\S]*)?$/i.exec(rawText);
      const scopeKind: ThermyScopeKind = input.scopeKind ?? "general";
      const scopeId = input.scopeId ?? "";

      if (stopMatch) {
        const stopped = await this.stop(input.ownerPrincipalId, input.sessionId);
        const sid =
          stopped.sessionId ??
          input.sessionId ??
          activeByOwner.get(input.ownerPrincipalId) ??
          `sess_${randomUUID().slice(0, 12)}`;
        return {
          sessionId: sid,
          messageId: `msg_${randomUUID().slice(0, 12)}`,
          handled: true,
        };
      }

      if (compactMatch || freshMatch || clearMatch) {
        const existing = ensureSession(input.ownerPrincipalId, input.sessionId, {
          scopeKind,
          scopeId,
          ...(input.runId ? { runId: input.runId } : {}),
        });
        if (compactMatch && existing.turns.length === 0) {
          throw new ThermiteError("VALIDATION_ERROR", "There's nothing to compact yet.");
        }
        const messageId = `msg_${randomUUID().slice(0, 12)}`;
        const nextId = `sess_${randomUUID().slice(0, 12)}`;
        existing.supersededAt = iso();
        const isCompaction = Boolean(compactMatch);
        const reason = compactMatch ? "manual_compact" : clearMatch ? "clear" : "fresh";
        const created: StoredSession = {
          id: nextId,
          ownerPrincipalId: input.ownerPrincipalId,
          title:
            isCompaction || existing.scopeKind !== "general" ? existing.title : "New conversation",
          updatedAt: iso(),
          ...(existing.inboxItemId ? { inboxItemId: existing.inboxItemId } : {}),
          scopeKind: existing.scopeKind,
          scopeId: existing.scopeId,
          ...(existing.runId ? { runId: existing.runId } : {}),
          ...(isCompaction ? { compactedFrom: existing.id } : {}),
          turns: [],
        };
        sessions.set(nextId, created);
        if (existing.scopeKind === "general") {
          activeByOwner.set(input.ownerPrincipalId, nextId);
        }
        emit(input.ownerPrincipalId, existing.id, {
          event: "session_moved",
          data: {
            fromSessionId: existing.id,
            toSessionId: nextId,
            scopeKind: existing.scopeKind,
            ...(existing.scopeId ? { scopeId: existing.scopeId } : {}),
            reason,
          },
        });
        const nextPrompt = (freshMatch?.[1] ?? clearMatch?.[1] ?? "").trim();
        if (nextPrompt) {
          const followRes = await this.send({
            ...input,
            sessionId: nextId,
            text: nextPrompt,
            shown: nextPrompt,
          });
          return { ...followRes, movedFromSessionId: existing.id };
        }
        return {
          sessionId: nextId,
          messageId,
          handled: true,
          movedFromSessionId: existing.id,
        };
      }

      const s = ensureSession(input.ownerPrincipalId, input.sessionId, {
        scopeKind,
        scopeId,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.routeContext?.campaignName
          ? { title: input.routeContext.campaignName }
          : scopeKind === "page" && input.routeContext?.label
            ? {
                title: input.routeContext.label.split(" · ")[0]?.trim() || input.routeContext.label,
              }
            : {}),
      });
      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      const shown = (input.shown ?? input.text).trim();
      const isPlaceholder =
        s.title === "New conversation" ||
        s.title === "Current conversation" ||
        s.title === "Conversation" ||
        s.title.trim() === "";
      if (s.turns.length === 0 && isPlaceholder && shown) {
        s.title = shown.length > 64 ? `${shown.slice(0, 63).trimEnd()}…` : shown;
      }
      const reply = opts?.degradedReason
        ? `Thermy is running in local preview mode (${opts.degradedReason}).`
        : `Thermy received: ${shown}`;
      const turn: ThermyChatTurn = {
        id: messageId,
        userText: shown,
        ...(input.files?.length ? { files: input.files.map((f) => f.name) } : {}),
        reply,
        done: true,
        createdAt: iso(),
      };
      s.turns.push(turn);
      s.updatedAt = iso();
      if (s.scopeKind === "general") {
        activeByOwner.set(input.ownerPrincipalId, s.id);
      }
      emit(input.ownerPrincipalId, s.id, {
        event: "turn",
        data: { sessionId: s.id, turn },
      });
      return { sessionId: s.id, messageId };
    },

    async stop(ownerPrincipalId, sessionId) {
      const target = sessionId ?? activeByOwner.get(ownerPrincipalId);
      return { stopped: true, ...(target ? { sessionId: target } : {}) };
    },

    async getPermissions(ownerPrincipalId) {
      return {
        mode: permissionMode,
        ...(reviewerProvider ? { reviewerProvider } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
        ...(reviewerEffort ? { reviewerEffort } : {}),
        asks: [...asks.values()]
          .filter(
            (a) =>
              a.ownerPrincipalId === ownerPrincipalId &&
              (a.state === "open" || a.state === "expired"),
          )
          .map(({ ownerPrincipalId: _o, ...rest }) => rest),
        rules: [...rules.values()]
          .filter((r) => r.ownerPrincipalId === ownerPrincipalId)
          .map(({ ownerPrincipalId: _o, ...rest }) => rest),
      };
    },

    async resolvePermission({ ownerPrincipalId, callerGrant, askId, answer }) {
      const existing = asks.get(askId);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Permission ask "${askId}" not found.`);
      }
      let isMandatoryHold = Boolean(existing.mandatoryHold);
      let requiredCapability: Capability | undefined;
      if ((answer === "once" || answer === "always") && opts?.doorBridge) {
        const policy = await opts.doorBridge.resolveAskApprovalPolicy({
          tool: existing.tool,
          input: existing.input,
          callerGrant,
          nowMs: now(),
          ...(existing.mandatoryHold !== undefined
            ? { cachedMandatoryHold: existing.mandatoryHold }
            : {}),
        });
        isMandatoryHold = isMandatoryHold || policy.mandatoryHold;
        requiredCapability = policy.requiredCapability;
        opts.doorBridge.assertCanApproveTool(
          existing.tool,
          callerGrant,
          now(),
          requiredCapability ? { requiredCapability } : undefined,
        );
      }
      const effectiveAnswer: ThermyPermissionAnswer =
        isMandatoryHold && answer === "always" ? "once" : answer;
      const nextState =
        effectiveAnswer === "deny"
          ? "denied"
          : effectiveAnswer === "always"
            ? "always"
            : effectiveAnswer === "once"
              ? "allowed"
              : "denied";
      asks.set(askId, {
        ...existing,
        ...(isMandatoryHold ? { mandatoryHold: true } : {}),
        state: nextState,
      });
      let savedRule = false;
      if (effectiveAnswer === "always") {
        const ruleId = `rule_${randomUUID().slice(0, 10)}`;
        rules.set(ruleId, {
          id: ruleId,
          ownerPrincipalId,
          tool: existing.tool,
          addedAt: iso(),
        });
        savedRule = true;
      }
      emit(ownerPrincipalId, existing.sessionId, {
        event: "permission",
        data: {
          ask: {
            ...existing,
            ...(isMandatoryHold ? { mandatoryHold: true } : {}),
            state: nextState,
          },
          sessionId: existing.sessionId,
          askId,
          answer: effectiveAnswer,
          state: nextState,
        },
      });
      return { ok: true, askId, answer: effectiveAnswer, savedRule };
    },

    async setPermissionMode(input) {
      if (input.mode) permissionMode = input.mode;
      if (input.reviewerProvider !== undefined)
        reviewerProvider = input.reviewerProvider || undefined;
      if (input.reviewerModel !== undefined) reviewerModel = input.reviewerModel || undefined;
      if (input.reviewerEffort !== undefined) reviewerEffort = input.reviewerEffort || undefined;
      emit(input.ownerPrincipalId, undefined, {
        event: "status",
        data: { permissionMode },
      });
      return {
        mode: permissionMode,
        ...(reviewerProvider ? { reviewerProvider } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
        ...(reviewerEffort ? { reviewerEffort } : {}),
      };
    },

    async deletePermissionRule(ownerPrincipalId, ruleId) {
      const existing = rules.get(ruleId);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Permission rule "${ruleId}" not found.`);
      }
      rules.delete(ruleId);
      return { deleted: true, ruleId };
    },

    async syncConfig() {
      // Stub persists config in plugin_thermy.config via ThermyStore.
    },

    async listMemories(ownerPrincipalId, q) {
      const needle = q?.query?.trim().toLowerCase() ?? "";
      const limit = Math.max(1, Math.min(200, q?.limit ?? 50));
      return [...memories.values()]
        .filter((m) => m.ownerPrincipalId === ownerPrincipalId)
        .filter((m) => !needle || m.text.toLowerCase().includes(needle))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map(({ ownerPrincipalId: _o, ...rest }) => rest);
    },

    async addMemory(ownerPrincipalId, text) {
      const trimmed = text.trim();
      if (!trimmed) throw new ThermiteError("VALIDATION_ERROR", "Memory text must not be empty.");
      const id = `mem_${randomUUID().slice(0, 10)}`;
      const item: ThermyMemoryItem = { id, text: trimmed, updatedAt: iso(), by: "You" };
      memories.set(id, { ...item, ownerPrincipalId });
      return item;
    },

    async deleteMemory(ownerPrincipalId, memoryId) {
      const existing = memories.get(memoryId);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Memory "${memoryId}" not found.`);
      }
      memories.delete(memoryId);
      return { deleted: true, memoryId };
    },

    async listLibrary(ownerPrincipalId, q) {
      const needle = q?.query?.trim().toLowerCase() ?? "";
      const limit = Math.max(1, Math.min(200, q?.limit ?? 50));
      return [...library.values()]
        .filter((item) => item.ownerPrincipalId === ownerPrincipalId)
        .filter((item) => !needle || item.name.toLowerCase().includes(needle))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map(({ ownerPrincipalId: _o, sha256: _s, data: _d, ...rest }) => rest);
    },

    async uploadLibrary(ownerPrincipalId, input) {
      const id = `lib_${randomUUID().slice(0, 10)}`;
      const previewText =
        input.contentType.startsWith("text/") || input.contentType === "application/json"
          ? new TextDecoder("utf-8", { fatal: false }).decode(input.data.slice(0, 400))
          : undefined;
      const item: ThermyLibraryItem = {
        id,
        name: input.name,
        type: input.contentType,
        sizeBytes: input.data.byteLength,
        updatedAt: iso(),
        ...(previewText ? { previewText } : {}),
      };
      library.set(id, {
        ...item,
        ownerPrincipalId,
        sha256: id,
        data: new Uint8Array(input.data),
      });
      return item;
    },

    async getLibraryFile(ownerPrincipalId, id) {
      const existing = library.get(id);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Library file "${id}" not found.`);
      }
      return {
        id: existing.id,
        name: existing.name,
        type: existing.type,
        sha256: existing.sha256,
        data: existing.data,
      };
    },

    async deleteLibrary(ownerPrincipalId, itemId) {
      const existing = library.get(itemId);
      if (!existing || existing.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Library item "${itemId}" not found.`);
      }
      library.delete(itemId);
      pages.delete(itemId);
      return { deleted: true, itemId };
    },

    async getPage(ownerPrincipalId, pageId, q) {
      const page = pages.get(pageId);
      if (page) {
        if (page.ownerPrincipalId !== ownerPrincipalId) {
          throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
        }
        const target =
          q?.version !== undefined
            ? page.versions.find((v) => v.n === q.version)
            : page.versions[0];
        if (!target) {
          throw new ThermiteError("NOT_FOUND", `Page "${pageId}" version not found.`);
        }
        return {
          id: page.id,
          title: target.title,
          type: target.type,
          text: target.text,
          n: target.n,
          at: target.at,
          versions: page.versions.map((v) => ({ n: v.n, title: v.title, at: v.at })),
          source: "pages",
        };
      }
      if (q?.version !== undefined) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const lib = library.get(pageId);
      if (!lib || lib.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const fallback = libraryFileToPageDetail(
        { id: lib.id, name: lib.name, type: lib.type, sha256: lib.sha256, data: lib.data },
        lib.updatedAt,
      );
      if (!fallback) {
        throw new ThermiteError("NOT_FOUND", `Library file "${pageId}" is not a text page.`);
      }
      return fallback;
    },

    async getPageHtmlAsset(ownerPrincipalId, pageId, version, part) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const target = page.versions.find((v) => v.n === version);
      if (target?.type !== "text/html") {
        throw new ThermiteError("NOT_FOUND", `HTML page "${pageId}" version ${version} not found.`);
      }
      if (part === "shell") {
        return {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_SHELL_DEFAULT_CSP,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
          body: '<!doctype html><meta charset="utf-8"><title>Page</title><style>html,body,iframe{border:0;display:block;height:100%;margin:0;width:100%}</style><iframe sandbox="allow-scripts" src="frame"></iframe>',
        };
      }
      return {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": PAGE_FRAME_DEFAULT_CSP,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
        body: target.text,
      };
    },

    async getPageData(ownerPrincipalId, pageId, version) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const target = page.versions.find((v) => v.n === version);
      if (!target) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" version ${version} not found.`);
      }
      const allowed = page.grantedVersion === target.n;
      return {
        data: allowed ? page.data : null,
        at: allowed ? page.dataAt : null,
        waiting: !allowed && (page.pendingData !== null || page.data !== null),
      };
    },

    async allowPageData(ownerPrincipalId, pageId, version) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const target = page.versions.find((v) => v.n === version);
      if (!target) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" version ${version} not found.`);
      }
      page.grantedVersion = target.n;
      if (page.pendingData !== null) {
        page.data = page.pendingData;
        page.dataAt = iso();
        page.pendingData = null;
      }
      return { ok: true };
    },

    async tickPageTask(ownerPrincipalId, pageId, input) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const newest = page.versions[0];
      const taskRe = /^(\s*(?:[-*+]|\d+[.)])\s+\[)[ xX](\])/;
      const lines = newest ? newest.text.split("\n") : [];
      if (
        !newest ||
        newest.n !== input.n ||
        newest.type !== "text/markdown" ||
        !Number.isInteger(input.line) ||
        !taskRe.test(lines[input.line] ?? "")
      ) {
        throw new ThermiteError("CONFLICT", "This page changed.");
      }
      lines[input.line] = (lines[input.line] ?? "").replace(
        taskRe,
        `$1${input.done ? "x" : " "}$2`,
      );
      const nextN = newest.n + 1;
      page.versions.unshift({
        n: nextN,
        title: newest.title,
        type: newest.type,
        text: lines.join("\n"),
        at: iso(),
      });
      return { n: nextN };
    },

    async restorePageVersion(ownerPrincipalId, pageId, version) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      const target = page.versions.find((v) => v.n === version);
      const newest = page.versions[0];
      if (!target || !newest) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" version ${version} not found.`);
      }
      if (
        target.title === newest.title &&
        target.type === newest.type &&
        target.text === newest.text
      ) {
        return { ok: true };
      }
      page.versions.unshift({
        n: newest.n + 1,
        title: target.title,
        type: target.type,
        text: target.text,
        at: iso(),
      });
      return { ok: true };
    },

    async savedPageOp(ownerPrincipalId, pageId, input) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      if (input.op === "list") {
        const prefix = input.key ?? "";
        return {
          value: [...page.saved.keys()].filter((k) => k.startsWith(prefix)).sort(),
        };
      }
      if (!/^[\w./:-]{1,128}$/.test(input.key)) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "A key is 1 to 128 letters, digits, and . / : _ -",
        );
      }
      if (input.op === "get") {
        return { value: page.saved.has(input.key) ? (page.saved.get(input.key) ?? null) : null };
      }
      if (input.op === "del") {
        page.saved.delete(input.key);
        return { value: null };
      }
      if (input.op === "set") {
        if (typeof input.value !== "string") {
          throw new ThermiteError("VALIDATION_ERROR", "A value must be JSON.");
        }
        try {
          page.saved.set(input.key, JSON.parse(input.value));
          return { value: null };
        } catch {
          throw new ThermiteError("VALIDATION_ERROR", "A value must be JSON.");
        }
      }
      throw new ThermiteError("VALIDATION_ERROR", "A page can't do that.");
    },

    async sayFromPage(ownerPrincipalId, pageId, text) {
      const page = pages.get(pageId);
      if (!page || page.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Page "${pageId}" not found.`);
      }
      if (!text.trim() || text.length > 4000 || text.trimStart().startsWith("/")) {
        throw new ThermiteError("VALIDATION_ERROR", "A page can't say that.");
      }
      return { ok: true };
    },

    async listBotPlugins(ownerPrincipalId = "owner") {
      const disabled = disabledSkillsByOwner.get(ownerPrincipalId);
      const base = DEFAULT_ALLOWLISTED_PLUGIN_CATALOG.map((p) => {
        const installed = p.core || pluginInstalled.has(p.id);
        const enabled = p.core ? true : Boolean(pluginEnabled.get(p.id));
        return {
          ...p,
          enabled,
          installed,
          status: enabled ? "running" : installed ? "disabled" : "available",
        };
      });
      return [...base, ...listThermySkillPluginItems(disabled)];
    },

    async setBotPluginEnabled(pluginId, enabled, ownerPrincipalId = "owner") {
      const skillSlug = parseThermySkillPluginId(pluginId);
      if (skillSlug) {
        let disabled = disabledSkillsByOwner.get(ownerPrincipalId);
        if (!disabled) {
          disabled = new Set();
          disabledSkillsByOwner.set(ownerPrincipalId, disabled);
        }
        if (enabled) disabled.delete(skillSlug);
        else disabled.add(skillSlug);
        return {
          pluginId: toThermySkillPluginId(skillSlug),
          enabled,
          status: enabled ? "running" : "disabled",
        };
      }
      const normalized = pluginId.trim().toLowerCase();
      if (!isAllowedBotPlugin(normalized)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Bot plugin "${pluginId}" is not on Thermy's first-class plugin allowlist.`,
        );
      }
      if ((normalized === "permissions" || normalized === "thermite-bridge") && !enabled) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Core Thermy bot plugin "${normalized}" cannot be disabled.`,
        );
      }
      if (enabled) {
        pluginInstalled.add(normalized);
      }
      pluginEnabled.set(normalized, enabled);
      return { pluginId: normalized, enabled, status: enabled ? "running" : "disabled" };
    },

    async isExternalSoulEnabled() {
      return Boolean(pluginEnabled.get("soul"));
    },

    emitUiCommand(ownerPrincipalId, clientId, commandId, command) {
      let delivered = false;
      for (const sub of listeners) {
        if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
        if (sub.clientId !== clientId) continue;
        try {
          sub.fn({
            event: "ui_command",
            data: { commandId, clientId, command },
          });
          delivered = true;
        } catch {
          // Isolate subscriber errors.
        }
      }
      return delivered;
    },

    async runAutonomousInboxBriefing(input) {
      const session = ensureSession(input.ownerPrincipalId, input.existingSessionId, {
        scopeKind: "inbox",
        scopeId: input.itemId,
        runId: input.runId,
        title: input.sessionTitle,
      });
      const turnId = `msg_${randomUUID().slice(0, 12)}`;
      if (opts?.doorBridge) {
        opts.doorBridge.bindAutonomousTurnGrant(turnId, input.readOnlyGrant);
      }
      try {
        await input.onSessionReady?.(session.id, turnId);
        if (input.signal.aborted) {
          return {
            sessionId: session.id,
            turnId,
            reply: "",
            steps: [],
            toolStepsCount: 0,
            cancelled: true,
          };
        }
        const custom = opts?.onAutonomousInboxBriefing
          ? await opts.onAutonomousInboxBriefing(input)
          : null;
        if (input.signal.aborted || custom?.cancelled) {
          return {
            sessionId: custom?.sessionId ?? session.id,
            turnId: custom?.turnId ?? turnId,
            reply: custom?.reply ?? "",
            steps: custom?.steps ?? [],
            toolStepsCount: custom?.toolStepsCount ?? custom?.steps?.length ?? 0,
            cancelled: true,
          };
        }
        const reply =
          custom?.reply ??
          [
            `# ${input.sessionTitle}`,
            "",
            "Control paused this item and requested an operator decision. Review the summary below before choosing an action.",
            "",
            "### What is wrong",
            "",
            `- Control opened item \`${input.itemId}\` on run \`${input.runId}\`.`,
            "",
            "### What each button does",
            "",
            "- Use the action buttons below to resolve or dismiss this item.",
            "",
            "### Recommendation",
            "",
            "Review the original technical alert and pick the matching action button.",
          ].join("\n");
        const steps: readonly ThermyInvestigationStep[] = custom?.steps ?? [
          {
            tool: "runs_get",
            summary: `Checked run ${input.runId}`,
            ok: true,
            durationMs: 12,
          },
          {
            tool: "needs_list",
            summary: `Checked open needs for ${input.runId}`,
            ok: true,
            durationMs: 9,
          },
        ];
        const finalTurnId = custom?.turnId ?? turnId;
        const turn: ThermyChatTurn = {
          id: finalTurnId,
          userText: input.shownText ?? "Autonomous STE briefing",
          steps: steps.map((st, idx) => ({
            type: "tool",
            id: `stub_step_${idx}`,
            name: st.tool,
            done: true,
            ...(st.ok ? {} : { error: true }),
            output: st.summary,
            ...(st.durationMs !== undefined ? { durationMs: st.durationMs } : {}),
          })),
          reply,
          done: true,
          ...(custom?.error ? { error: custom.error } : {}),
          createdAt: iso(),
        };
        session.turns.push(turn);
        session.updatedAt = iso();
        emit(input.ownerPrincipalId, session.id, {
          event: "turn",
          data: { sessionId: session.id, turn },
        });
        return {
          sessionId: custom?.sessionId ?? session.id,
          turnId: finalTurnId,
          reply,
          steps,
          toolStepsCount: custom?.toolStepsCount ?? steps.length,
          ...(custom?.error ? { error: custom.error } : {}),
          ...(custom?.model ? { model: custom.model } : { model: "stub-model" }),
        };
      } finally {
        opts?.doorBridge?.clearTurnGrant({ messageId: turnId, sessionId: session.id });
      }
    },

    async askAutonomousHomeSummary(input) {
      if (opts?.onAutonomousHomeSummary) {
        return opts.onAutonomousHomeSummary(input);
      }
      return {
        text: JSON.stringify({
          headline: "Active lab summary ready",
          narrative:
            "Active campaigns are running steadily. Check Inbox on the right if any holds need your decision.",
        }),
        model: "stub-model",
      };
    },

    async cancelInboxSessionTurn() {
      // Deterministic stub runs synchronously without pending async turns.
    },

    subscribe(ownerPrincipalId, sessionId, listener, signal, clientId) {
      const entry = {
        ownerPrincipalId,
        ...(sessionId ? { sessionId } : {}),
        ...(clientId ? { clientId } : {}),
        fn: listener,
      };
      listeners.add(entry);
      const cleanup = () => {
        listeners.delete(entry);
      };
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener("abort", cleanup, { once: true });
      }
      return cleanup;
    },

    async close() {
      listeners.clear();
    },
  };
}
