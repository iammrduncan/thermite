export type NeedResolution = "approve" | "decline" | "override" | "resume" | "dismiss";

export interface ThermyAttachment {
  id?: string;
  name: string;
  type?: string;
}

export interface ThermyInboxAction {
  resolution: NeedResolution;
  label: string;
  primary: boolean;
}

export interface ThermyToolLabelSpec {
  doing: string;
  done: string;
  failed: string;
  gist?: (input?: Record<string, unknown>) => unknown;
}

export type ThermyTraceStep =
  | { type: "reasoning"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      done: boolean;
      error?: boolean;
      input?: unknown;
      inputPreview?: string;
      output?: string;
      durationMs?: number;
    };

export interface ThermyOverlayScope {
  scopeKind: "general" | "campaign" | "page";
  scopeId: string;
  scopeKey: string;
  runId?: string;
  label: string;
}

export interface ThermyApiClient {
  status(): Promise<unknown>;
  briefingGet(): Promise<unknown>;
  sessionsList(params?: Record<string, unknown>): Promise<unknown>;
  sessionGet(
    sessionId: string,
    params?: { limit?: number; beforeTurnId?: string },
  ): Promise<unknown>;
  send(input: Record<string, unknown>): Promise<unknown>;
  stop(input?: Record<string, unknown>): Promise<unknown>;
  newSession(input?: Record<string, unknown>): Promise<unknown>;
  permissionsGet(): Promise<unknown>;
  permissionsResolve(askId: string, answer: string, note?: string): Promise<unknown>;
  permissionsSetMode(input: Record<string, unknown>): Promise<unknown>;
  permissionsRuleDelete(ruleId: string): Promise<unknown>;
  configGet(): Promise<unknown>;
  configUpdate(input: Record<string, unknown>): Promise<unknown>;
  inboxList(params?: Record<string, unknown>): Promise<unknown>;
  inboxUpdate(input: Record<string, unknown>): Promise<unknown>;
  inboxReply(itemId: string, text: string, files?: ThermyAttachment[]): Promise<unknown>;
  memoriesList(params?: Record<string, unknown>): Promise<unknown>;
  memoriesAdd(text: string): Promise<unknown>;
  memoriesDelete(memoryId: string): Promise<unknown>;
  libraryList(params?: Record<string, unknown>): Promise<unknown>;
  libraryDelete(itemId: string): Promise<unknown>;
  libraryUpload(input: Record<string, unknown>): Promise<unknown>;
  pageGet(pageId: string, opts?: { version?: number }): Promise<unknown>;
  pageData(pageId: string, n: number): Promise<unknown>;
  pageAllow(pageId: string, n: number): Promise<unknown>;
  pageTick(pageId: string, input: { n: number; line: number; done: boolean }): Promise<unknown>;
  pageRestore(pageId: string, n: number): Promise<unknown>;
  pageSaved(pageId: string, input: Record<string, unknown>): Promise<unknown>;
  pageSay(pageId: string, text: string): Promise<unknown>;
  botPluginsList(): Promise<unknown>;
  botPluginsSetEnabled(pluginId: string, enabled: boolean): Promise<unknown>;
  uiContextPush(input: Record<string, unknown>): Promise<unknown>;
  uiCommandResult(input: Record<string, unknown>): Promise<unknown>;
  listProviders(): Promise<unknown[]>;
  listProviderModels(providerId: string): Promise<string[]>;
  resolveNeed(
    needIdOrInput: string | { needId: string; runId?: string; resolution: string; note?: string },
    resolutionArg?: string,
    opts?: { runId?: string; note?: string },
  ): Promise<unknown>;
}

export interface ThermyStore {
  api: ThermyApiClient;
  clientId: string;
  getState(): Record<string, unknown>;
  subscribe(listener: () => void): () => void;
  update(patch: unknown): void;
  bootLight(): Promise<void>;
  ensureActive(opts?: { sessionId?: string }): Promise<void>;
  ensureSurface(
    surface: "home" | "inbox" | "workbench" | "corner" | "setup" | "guided" | string,
  ): Promise<void>;
  bootstrap(): Promise<void>;
  refreshStatus(): Promise<unknown>;
  refreshBriefing(): Promise<unknown>;
  refreshSessions(): Promise<unknown[]>;
  loadSession(
    sessionId: string,
    opts?: { limit?: number; beforeTurnId?: string },
  ): Promise<unknown>;
  refreshPermissions(): Promise<void>;
  loadProviderModels(providerId: string, opts?: { force?: boolean }): Promise<string[]>;
  refreshConfig(opts?: { loadModels?: boolean }): Promise<void>;
  refreshInbox(params?: Record<string, unknown>): Promise<unknown[]>;
  refreshMemories(query?: string): Promise<void>;
  refreshLibrary(): Promise<void>;
  refreshBotPlugins(): Promise<void>;
  connectStream(sessionId?: string): void;
  selectSession(sessionId: string): Promise<void>;
  syncOverlayScope(
    scopeInput: unknown,
    opts?: { force?: boolean },
  ): Promise<{ pinned: boolean; sessionId: string }>;
  applyPendingOverlayScope(): Promise<{ pinned: boolean; sessionId: string } | null>;
  pushUiContextNow(opts?: { force?: boolean }): Promise<boolean>;
  scheduleUiContextPush(delayMs?: number): void;
  cancelUiContextPush(): void;
  setGuidedDraftHandler(handler: ((patch: Record<string, unknown>) => void) | null): void;
  setCornerCloser(closer: (() => void) | null): void;
  resetGuidedSession(): void;
  hydrateGuidedSession(sessionId?: string, scopeId?: string): Promise<string>;
  startFreshThread(opts?: Record<string, unknown>): Promise<string | null>;
  sendMessage(rawText: string, opts?: Record<string, unknown>): Promise<unknown>;
  stopTurn(sessionId?: string): Promise<void>;
  resolveAsk(askId: string, answer: string, note?: string): Promise<void>;
  setPermissionMode(patch: Record<string, unknown>): Promise<boolean>;
  deletePermissionRule(ruleId: string): Promise<boolean>;
  updateConfig(patch: Record<string, unknown>): Promise<boolean>;
  updateInboxItems(ids: Iterable<string>, patch: Record<string, unknown>): Promise<void>;
  replyInbox(itemId: string, rawText: string, rawFiles?: unknown[]): Promise<unknown>;
  resolveInboxNeed(
    item: { needId: string; runId?: string },
    resolution: string,
    note?: string,
  ): Promise<boolean>;
  addMemory(text: string): Promise<boolean>;
  deleteMemory(memoryId: string): Promise<boolean>;
  uploadFile(
    file: File,
    opts?: { source?: string; nowMs?: number; existingNames?: Iterable<string> },
  ): Promise<ThermyAttachment>;
  deleteLibraryItem(itemId: string): Promise<boolean>;
  toggleBotPlugin(pluginId: string, enabled: boolean): Promise<boolean>;
  openPage(pageId: string, version?: number): Promise<unknown>;
  closePage(): void;
  tickPageTask(pageId: string, input: { n: number; line: number; done: boolean }): Promise<boolean>;
  restorePageVersion(pageId: string, version: number): Promise<boolean>;
  allowPageData(pageId: string, version: number): Promise<unknown>;
  sayFromPage(pageId: string, text: string): Promise<boolean>;
  dispose(): void;
}

export declare function isApplePlatform(nav?: {
  userAgentData?: { platform?: string };
  platform?: string;
  userAgent?: string;
}): boolean;
export declare function formatModShortcut(key: string, apple?: boolean): string;
export declare function parseInboxItemQuery(query?: string): string;
export declare function buildInboxItemHash(itemId?: string): string;
export declare function buildInboxItemUrl(
  itemId?: string,
  loc?: { origin?: string; pathname?: string; search?: string } | null,
): string;
export declare const THERMY_TOOL_LABELS: Readonly<Record<string, ThermyToolLabelSpec>>;
export declare function normalizeNeedResolution(raw: unknown): NeedResolution;
export declare function normalizeInboxActions(actions: unknown): ThermyInboxAction[];
export declare function normalizeAttachment(file: unknown): ThermyAttachment | null;
export declare function attachmentDisplayName(file: unknown): string;
export declare function isImageAttachment(file: unknown): boolean;
export declare function normalizeUploadFile(
  file: { name?: string; type?: string } | null | undefined,
  opts?: { source?: string; nowMs?: number; existingNames?: Iterable<string> },
): { name: string; contentType: string };
export declare function extractClipboardFiles(clipboardData: unknown): {
  files: File[];
  shouldPreventDefault: boolean;
};
export declare function extractProviderModelIds(provider: unknown): string[];
export declare function computeIsNoModel(
  status: { ready?: boolean; model?: string; degradedReason?: string } | null | undefined,
  opts?: {
    enabledProviders?: number;
    homeLoading?: boolean;
    homeError?: boolean;
    providersError?: boolean;
  },
): boolean;
export declare function lookupThermyToolLabel(name: unknown): ThermyToolLabelSpec | undefined;
export type ThermyReplyBlock =
  { kind: "steps"; steps: ThermyTraceStep[] } | { kind: "text"; text: string };

export declare function normalizeTraceStep(step: unknown, idx?: number): ThermyTraceStep | null;
export declare function buildThermyReplyBlocks(turn: unknown): ThermyReplyBlock[];
export declare function parseThermyInternalLink(
  href: unknown,
  origin?: string,
): { kind: "page"; id: string; version?: number } | { kind: "route"; hash: string } | null;
export declare function normalizeThermyMarkdownLinks(text: unknown, origin?: string): string;
export declare function extractSavedPagesFromSteps(
  steps: unknown,
): Array<{ id: string; title: string; version: number; isHtml: boolean }>;
export declare function isLikelyPageLibraryItem(item: unknown): boolean;
export declare function findMarkdownTaskLines(text: unknown): number[];
export declare function captureActiveScreenSnapshot(): {
  activeTab: string | undefined;
  screenSummary: string | undefined;
};
export declare function generateThermyClientId(): string;
export declare function resolveOverlayScope(
  routeContext?: Record<string, unknown> | null,
  uiView?: unknown,
): ThermyOverlayScope;
export declare function normalizeThermyRoutePath(
  rawHashOrPath?: unknown,
  fallback?: string,
): string;
export declare function buildCampaignSetupHash(cmd: {
  path?: string;
  draftId?: string;
  templateId?: string;
  prompt?: string;
  repoUrl?: string;
  parentRunId?: string;
  parentHandoffRef?: string;
}): string;
export declare function parseRequestedTemplateIdFromHash(hash?: string): string;
export declare function isGuidedTemplateHydrating(
  ctx:
    | {
        entry?: string;
        template?: { id?: string } | null;
        blankMode?: string | null;
      }
    | null
    | undefined,
  hash?: string,
): boolean;
export declare function shouldResetGuidedSessionOnContextChange(
  prevKey: string,
  nextKey: string,
): boolean;
export declare function findMatchingCampaignDraftForSession<
  T extends {
    readonly draftId: string;
    readonly status?: string;
    readonly guidedSessionId?: string | null;
    readonly guidedScopeId?: string | null;
  },
>(
  drafts: readonly T[] | null | undefined,
  session: { readonly id?: string; readonly scopeId?: string } | null | undefined,
): T | null;
export declare function buildPredefinedTemplateBriefing(tpl: {
  id?: string;
  name?: string;
  summary?: string;
  mode?: string;
  device?: string;
  yaml?: string;
}): string;
export declare function buildPredefinedBlankModeBriefing(
  mode: "hill_climb" | "goal" | "research" | string,
): string;
export declare function createThermyApi(runtime: unknown): ThermyApiClient;
export declare function createThermyStore(runtime: unknown): ThermyStore;
export declare function registerThermyUi(
  runtime?: unknown,
  opts?: Readonly<{ eagerBootstrap?: boolean }>,
): () => void;
