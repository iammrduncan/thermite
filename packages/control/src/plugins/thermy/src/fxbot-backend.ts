import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFxbot, type Fxbot } from "@iammrduncan/fxbot-sdk";
import { applyLine, type Turn as FxClientTurn } from "@iammrduncan/fxbot-sdk/client";
import { ThermiteError } from "@thermite/core/errors";
import type { SecretsStore } from "../../../secrets.ts";
import {
  DEFAULT_ALLOWLISTED_PLUGIN_CATALOG,
  DEFAULT_THERMY_INSTRUCTIONS,
  isAllowedBotPlugin,
  THERMY_DEFAULT_ENABLED_BOT_PLUGINS,
  type ThermyBackend,
  type ThermyBotPluginItem,
  type ThermyChatStep,
  type ThermyChatTurn,
  type ThermyConfig,
  type ThermyLibraryFile,
  type ThermyLibraryItem,
  type ThermyMemoryItem,
  type ThermyPermissionAsk,
  type ThermyPermissionMode,
  type ThermyPermissionRule,
  type ThermyStreamEvent,
} from "./backend.ts";
import { type ThermyDoorBridge, validateThermyMcpUrl } from "./door-bridge.ts";
import {
  buildThermyProviderBaseUrl,
  createThermyLlmFetch,
  extractThermyProviderIdFromBaseUrl,
  THERMY_MANAGED_SENTINEL_KEY,
  type ThermyLlmBridgeOptions,
} from "./llm-bridge.ts";

const requireFromHere = createRequire(import.meta.url);
const BRIDGE_GLOBAL_SYMBOL = Symbol.for("thermite.thermy.bridge");
const STREAM_DRAIN_IDLE_MS = 1_500;

let bridgeStartupQueue: Promise<void> = Promise.resolve();

async function withBridgeStartupLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = bridgeStartupQueue;
  let release!: () => void;
  bridgeStartupQueue = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export type FxbotPermissionCard = Readonly<{
  id: string | number;
  kind?: string;
  bot?: string;
  session?: string;
  turn?: string;
  tool: string;
  action?: string;
  always?: string;
  reason?: string;
  quote?: string;
  background?: boolean;
  state?: string;
  at?: string;
}>;

export type FxbotPermissionsNeedApi = Readonly<{
  asks: (bot?: string) => Promise<FxbotPermissionCard[]>;
  answer: (id: number, answer: string) => Promise<string | null>;
  on: (listener: (card: FxbotPermissionCard) => void) => () => void;
}>;

export type FxbotBridgeHandle = Readonly<{
  getPermissionsApi: () => FxbotPermissionsNeedApi | null;
  ensurePermissionsListener: () => boolean;
  library?: {
    save: (item: {
      bot: string;
      session: string;
      name: string;
      type: string;
      bytes: Buffer;
    }) => Promise<{
      id: string;
      name: string;
      type: string;
      size: number;
      createdAt: string;
      savedAt?: string;
      preview?: string;
    }>;
  };
  chats?: {
    newSession: (
      bot: string,
      options?: { label?: string; effort?: string; shared?: boolean },
    ) => Promise<string>;
  };
}>;

export type FxbotInProcessBackendOptions = Readonly<{
  databaseUrl: string;
  secrets: SecretsStore;
  dataDir?: string;
  llmBridge: ThermyLlmBridgeOptions;
  doorBridge: ThermyDoorBridge;
  profileOwners?: Readonly<{
    list: () => Promise<Array<{ profileId: string; ownerPrincipalId: string }>>;
    save: (profileId: string, ownerPrincipalId: string) => Promise<void>;
  }>;
  defaultBotPluginsSeed?: Readonly<{
    load: () => Promise<readonly string[]>;
    save: (slugs: readonly string[]) => Promise<void>;
    slugs?: readonly string[];
  }>;
  onLog?: (msg: string) => void;
  now?: () => number;
}>;

export function resolveFxbotSdkVersion(): string {
  try {
    const pkg = requireFromHere("@iammrduncan/fxbot-sdk/package.json") as { version?: unknown };
    if (typeof pkg?.version === "string" && /^\d+\.\d+\.\d+/.test(pkg.version.trim())) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to the pinned SDK minor version when package.json cannot be resolved.
  }
  return "0.18.0";
}

export async function seedDefaultBotPluginsForFx(params: {
  fx: Pick<Fxbot, "plugins">;
  slugs?: readonly string[];
  loadSeeded?: () => Promise<readonly string[]>;
  saveSeeded?: (slugs: readonly string[]) => Promise<void>;
  isClosed?: () => boolean;
  onLog?: (msg: string) => void;
}): Promise<string[]> {
  const desired = (params.slugs ?? THERMY_DEFAULT_ENABLED_BOT_PLUGINS)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && isAllowedBotPlugin(s));
  if (desired.length === 0 || params.isClosed?.()) return [];

  const seeded = new Set<string>(
    (await params.loadSeeded?.().catch(() => [] as readonly string[])) ?? [],
  );
  const missing = desired.filter((slug) => !seeded.has(slug));
  if (missing.length === 0) return [];

  const installedNames = new Set(
    (await params.fx.plugins.list().catch(() => []))
      .filter((p) => p.kind === "package")
      .map((p) => p.name.trim().toLowerCase()),
  );

  const newlyInstalled: string[] = [];
  let changed = false;

  for (const slug of missing) {
    if (params.isClosed?.()) break;
    if (installedNames.has(slug)) {
      seeded.add(slug);
      changed = true;
      continue;
    }
    try {
      const ref = { repo: `iammrduncan/fxbot/plugins/${slug}`, from: "fxbot" as const };
      const preview = await params.fx.plugins.preview(ref);
      if ("error" in preview && preview.error) {
        params.onLog?.(`default bot plugin "${slug}" skipped: ${preview.error}`);
        continue;
      }
      if ("needs" in preview && Array.isArray(preview.needs)) {
        const missingNeeds = preview.needs
          .filter((n) => !n.optional && !n.added)
          .map((n) => n.name);
        if (missingNeeds.length > 0) {
          params.onLog?.(
            `default bot plugin "${slug}" skipped: missing required plugins ${missingNeeds.join(", ")}`,
          );
          continue;
        }
      }
      await params.fx.plugins.add(ref, preview.hash);
      seeded.add(slug);
      newlyInstalled.push(slug);
      changed = true;
    } catch (err) {
      params.onLog?.(
        `default bot plugin "${slug}" auto-install deferred: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (changed) {
    await params
      .saveSeeded?.([...seeded])
      .catch((err) => params.onLog?.(`default bot plugins seed save warning: ${String(err)}`));
  }
  return newlyInstalled;
}

export function resolvePermissionsPluginDir(): string[] {
  try {
    const manifestPath = requireFromHere.resolve("@iammrduncan/fxbot-sdk/plugins/permissions");
    return [resolve(dirname(manifestPath))];
  } catch {
    return [];
  }
}

export function resolveBridgePluginDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../fxbot-bridge");
}

function ownerProfileName(ownerPrincipalId: string): string {
  const hash = createHash("sha256").update(ownerPrincipalId).digest("hex").slice(0, 8);
  return `Thermy (${hash})`;
}

async function parseJsonSafe<T>(res: Response, fallback: T): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    return fallback;
  }
}

async function parseOkJsonSafe<T>(res: Response, fallback: T): Promise<T> {
  if (!res.ok) return fallback;
  return parseJsonSafe(res, fallback);
}

function parseCardActionInput(action: unknown): Record<string, unknown> {
  if (action && typeof action === "object" && !Array.isArray(action)) {
    return action as Record<string, unknown>;
  }
  if (typeof action === "string" && action.trim()) {
    try {
      const parsed = JSON.parse(action);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Plain command or text preview: wrap as object.
    }
    return { action };
  }
  return {};
}

function mapPermissionState(raw: unknown): ThermyPermissionAsk["state"] {
  switch (raw) {
    case "open":
    case "expired":
    case "allowed":
    case "always":
    case "denied":
      return raw;
    case "closed":
      return "denied";
    default:
      return "open";
  }
}

const THERMY_ROUTE_CONTEXT_PREFIX_RE = /^\[Context: [^\n]+\]\n/;

export function formatThermyRouteContextPrefix(routeContext?: {
  path: string;
  label?: string;
  surface?: "corner" | "workbench" | "home" | "inbox";
  runId?: string;
  campaignId?: string;
  campaignName?: string;
  machineId?: string;
  activeTab?: string;
  screenSummary?: string;
}): string {
  if (!routeContext) return "";
  const parts: string[] = [`path=${routeContext.path}`];
  if (routeContext.surface) parts.push(`surface=${routeContext.surface}`);
  if (routeContext.campaignName)
    parts.push(`campaign=${JSON.stringify(routeContext.campaignName)}`);
  if (routeContext.runId) parts.push(`runId=${routeContext.runId}`);
  if (routeContext.campaignId) parts.push(`campaignId=${routeContext.campaignId}`);
  if (routeContext.machineId) parts.push(`machineId=${routeContext.machineId}`);
  if (routeContext.activeTab) parts.push(`tab=${JSON.stringify(routeContext.activeTab)}`);
  if (routeContext.label && !routeContext.campaignName) {
    parts.push(`page=${JSON.stringify(routeContext.label)}`);
  }
  const hints: string[] = [];
  if (routeContext.surface === "corner" || routeContext.runId) {
    hints.push(
      "user is chatting from the Thermy overlay on this Thermite page; questions likely refer to this campaign/view",
    );
  }
  if (routeContext.screenSummary) {
    hints.push("call thermite_screen_read to read what is currently displayed on screen");
  }
  const suffix = hints.length > 0 ? ` — ${hints.join("; ")}` : "";
  return `[Context: ${parts.join(" ")}${suffix}]\n`;
}

export function stripThermyRouteContextPrefix(text: string): string {
  return text.replace(THERMY_ROUTE_CONTEXT_PREFIX_RE, "");
}

export function mapFxbotTurnToThermyTurn(turn: FxClientTurn): ThermyChatTurn {
  const steps: ThermyChatStep[] = [];
  let reasoningIdx = 0;
  for (const part of turn.parts ?? []) {
    if (part.type === "reasoning") {
      steps.push({
        type: "reasoning",
        id: `${turn.messageId}:reasoning:${reasoningIdx++}`,
        text: part.text,
      });
    } else if (part.type === "tool") {
      steps.push({
        type: "tool",
        id: part.id,
        name: part.name,
        done: Boolean(part.done),
        ...(part.error === true ? { error: true } : {}),
        ...(part.input !== undefined ? { input: part.input } : {}),
        ...(part.inputPreview !== undefined ? { inputPreview: part.inputPreview } : {}),
        ...(part.output !== undefined ? { output: part.output } : {}),
      });
    }
  }
  const error =
    typeof turn.note === "string" && turn.note.startsWith("Error:")
      ? turn.note.slice("Error:".length).trim()
      : undefined;
  const userText = turn.text ? stripThermyRouteContextPrefix(turn.text) : undefined;
  return {
    id: turn.messageId,
    ...(userText ? { userText } : {}),
    ...(turn.files?.length ? { files: turn.files.map((f) => f.name) } : {}),
    ...(steps.length ? { steps } : {}),
    ...(turn.reply ? { reply: turn.reply } : {}),
    done: Boolean(turn.done),
    ...(error ? { error } : {}),
  };
}

export async function drainFxbotStreamToTurns(
  stream: ReadableStream<Uint8Array>,
  endCursor: number,
  idleTimeoutMs = STREAM_DRAIN_IDLE_MS,
): Promise<FxClientTurn[]> {
  const reader = stream.getReader();
  if (endCursor <= 0) {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    return [];
  }
  const decoder = new TextDecoder();
  let rest = "";
  let cursor = 0;
  let epoch = 0;
  let turns: FxClientTurn[] = [];
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readResult = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined; timedOut: true }>((resolveRead) => {
          timer = setTimeout(
            () => resolveRead({ done: true, value: undefined, timedOut: true }),
            idleTimeoutMs,
          );
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (readResult.done) break;
      const chunk = decoder.decode(readResult.value, { stream: true });
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      let stop = false;
      for (const raw of parts) {
        if (!raw.trim()) continue;
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof line.cursor === "number") cursor = line.cursor;
        if (typeof line.epoch === "number") {
          if (line.epoch < epoch) {
            if (cursor >= endCursor) {
              stop = true;
              break;
            }
            continue;
          }
          epoch = line.epoch;
        }
        if (line.type === "moved") {
          stop = true;
          break;
        }
        turns = applyLine(turns, line as unknown as Parameters<typeof applyLine>[1]);
        if (cursor >= endCursor) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }
    if (rest.trim()) {
      try {
        const line = JSON.parse(rest) as Record<string, unknown>;
        if (line.type !== "moved") {
          turns = applyLine(turns, line as unknown as Parameters<typeof applyLine>[1]);
        }
      } catch {
        // Ignore incomplete trailing NDJSON fragment.
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return turns;
}

type LiveTurnTracker = {
  turn: ThermyChatTurn;
  steps: ThermyChatStep[];
  toolStartMs: Map<string, number>;
  reasoningCount: number;
  activeReasoningId: string | null;
  activeReasoningText: string;
};

export function createFxbotStreamLineTranslator(now: () => number) {
  const turns = new Map<string, LiveTurnTracker>();
  const ensureTracker = (messageId: string): LiveTurnTracker => {
    let entry = turns.get(messageId);
    if (!entry) {
      entry = {
        turn: {
          id: messageId,
          steps: [],
          reply: "",
          done: false,
          createdAt: new Date(now()).toISOString(),
        },
        steps: [],
        toolStartMs: new Map(),
        reasoningCount: 0,
        activeReasoningId: null,
        activeReasoningText: "",
      };
      turns.set(messageId, entry);
    }
    return entry;
  };

  return (sessionId: string, line: Record<string, unknown>): ThermyStreamEvent[] => {
    const type = typeof line.type === "string" ? line.type : "";
    const messageId = typeof line.messageId === "string" ? line.messageId : "";
    if (!messageId) return [];

    if (type === "turn_start" || type === "turn_resume") {
      const files = Array.isArray(line.files)
        ? line.files
            .map((f) =>
              f && typeof f === "object" && typeof (f as { name?: unknown }).name === "string"
                ? (f as { name: string }).name
                : null,
            )
            .filter((n): n is string => Boolean(n))
        : undefined;
      const userText =
        typeof line.input === "string" ? stripThermyRouteContextPrefix(line.input) : undefined;
      const turn: ThermyChatTurn = {
        id: messageId,
        ...(userText !== undefined ? { userText } : {}),
        ...(files?.length ? { files } : {}),
        steps: [],
        reply: "",
        done: false,
        createdAt: new Date(now()).toISOString(),
      };
      turns.set(messageId, {
        turn,
        steps: [],
        toolStartMs: new Map(),
        reasoningCount: 0,
        activeReasoningId: null,
        activeReasoningText: "",
      });
      return [{ event: "turn", data: { sessionId, turn } }];
    }

    const tracker = ensureTracker(messageId);

    if (type === "text_delta" && typeof line.delta === "string" && line.delta) {
      tracker.activeReasoningId = null;
      tracker.turn = {
        ...tracker.turn,
        reply: `${tracker.turn.reply ?? ""}${line.delta}`,
        done: false,
      };
      return [
        {
          event: "delta",
          data: { sessionId, turnId: messageId, messageId, delta: line.delta },
        },
      ];
    }

    if (type === "reasoning_delta" && typeof line.delta === "string" && line.delta) {
      if (!tracker.activeReasoningId) {
        tracker.activeReasoningId = `${messageId}:reasoning:${tracker.reasoningCount++}`;
        tracker.activeReasoningText = line.delta;
        const step: ThermyChatStep = {
          type: "reasoning",
          id: tracker.activeReasoningId,
          text: tracker.activeReasoningText,
        };
        tracker.steps.push(step);
        tracker.turn = { ...tracker.turn, steps: [...tracker.steps] };
        return [{ event: "step", data: { sessionId, turnId: messageId, messageId, step } }];
      }
      tracker.activeReasoningText += line.delta;
      const step: ThermyChatStep = {
        type: "reasoning",
        id: tracker.activeReasoningId,
        text: tracker.activeReasoningText,
      };
      const idx = tracker.steps.findIndex((s) => s.id === step.id);
      if (idx >= 0) tracker.steps[idx] = step;
      else tracker.steps.push(step);
      tracker.turn = { ...tracker.turn, steps: [...tracker.steps] };
      return [{ event: "step", data: { sessionId, turnId: messageId, messageId, step } }];
    }

    if (type === "tool_start" && typeof line.id === "string" && line.id) {
      tracker.activeReasoningId = null;
      tracker.toolStartMs.set(line.id, now());
      const step: ThermyChatStep = {
        type: "tool",
        id: line.id,
        name: typeof line.name === "string" && line.name ? line.name : "tool",
        ...(line.input !== undefined ? { input: line.input } : {}),
        ...(typeof line.inputPreview === "string" ? { inputPreview: line.inputPreview } : {}),
        done: false,
      };
      const idx = tracker.steps.findIndex((s) => s.type === "tool" && s.id === step.id);
      if (idx >= 0) tracker.steps[idx] = step;
      else tracker.steps.push(step);
      tracker.turn = { ...tracker.turn, steps: [...tracker.steps] };
      return [{ event: "step", data: { sessionId, turnId: messageId, messageId, step } }];
    }

    if (type === "tool_end" && typeof line.id === "string" && line.id) {
      tracker.activeReasoningId = null;
      const started = tracker.toolStartMs.get(line.id);
      const durationMs =
        started !== undefined ? Math.max(0, Math.round(now() - started)) : undefined;
      tracker.toolStartMs.delete(line.id);
      const prevIdx = tracker.steps.findIndex((s) => s.type === "tool" && s.id === line.id);
      const prev = prevIdx >= 0 ? tracker.steps[prevIdx] : undefined;
      const prevTool = prev?.type === "tool" ? prev : undefined;
      const step: ThermyChatStep = {
        type: "tool",
        id: line.id,
        name: typeof line.name === "string" && line.name ? line.name : (prevTool?.name ?? "tool"),
        ...(prevTool?.input !== undefined ? { input: prevTool.input } : {}),
        ...(prevTool?.inputPreview !== undefined ? { inputPreview: prevTool.inputPreview } : {}),
        ...(typeof line.content === "string" ? { output: line.content } : {}),
        ...(line.isError === true ? { error: true } : {}),
        done: true,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
      if (prevIdx >= 0) tracker.steps[prevIdx] = step;
      else tracker.steps.push(step);
      tracker.turn = { ...tracker.turn, steps: [...tracker.steps] };
      return [{ event: "step", data: { sessionId, turnId: messageId, messageId, step } }];
    }

    if (type === "turn_end") {
      tracker.activeReasoningId = null;
      const finalizedSteps = tracker.steps.map((s) =>
        s.type === "tool" && !s.done ? { ...s, done: true } : s,
      );
      const errObj =
        line.error && typeof line.error === "object" ? (line.error as { message?: unknown }) : null;
      const errMsg =
        typeof errObj?.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : typeof line.error === "string" && line.error.trim()
            ? line.error.trim()
            : undefined;
      const finalizedTurn: ThermyChatTurn = {
        ...tracker.turn,
        ...(finalizedSteps.length ? { steps: finalizedSteps } : {}),
        done: true,
        ...(errMsg ? { error: errMsg } : {}),
      };
      turns.delete(messageId);
      const events: ThermyStreamEvent[] = [
        { event: "turn", data: { sessionId, turn: finalizedTurn } },
      ];
      if (errMsg) {
        events.push({
          event: "error",
          data: { sessionId, turnId: messageId, messageId, error: errMsg },
        });
      } else {
        events.push({
          event: "done",
          data: {
            sessionId,
            turnId: messageId,
            messageId,
            ...(typeof line.stopReason === "string" ? { stopReason: line.stopReason } : {}),
          },
        });
      }
      return events;
    }

    return [];
  };
}

type StoredPendingUpload = Readonly<{
  id: string;
  ownerPrincipalId: string;
  name: string;
  type: string;
  sizeBytes: number;
  sha256: string;
  updatedAt: string;
  previewText?: string;
  data: Uint8Array;
}>;

type PendingSessionRecord = Readonly<{
  id: string;
  ownerPrincipalId: string;
  title: string;
  updatedAt: string;
  inboxItemId?: string;
  isFxPluginSession: boolean;
}>;

type ActiveStreamPump = {
  ownerPrincipalId: string;
  sessionId: string;
  abort: AbortController;
  alive: boolean;
  promise: Promise<void>;
};

export type FxbotListedPlugin = Readonly<{
  id: string;
  name: string;
  kind: "package" | "mcp" | "skill";
  enabled: boolean;
  status: string;
  description?: string;
  url?: string;
}>;

export function mergeFxbotPluginCatalog(
  installed: readonly FxbotListedPlugin[],
  opts?: { hasWebTools?: boolean },
): ThermyBotPluginItem[] {
  const installedPackages = new Map<string, FxbotListedPlugin>();
  const extras: ThermyBotPluginItem[] = [];

  for (const p of installed) {
    if (p.kind === "package") {
      const canonical = p.name === "thermite" ? "thermite-bridge" : p.name.toLowerCase();
      if (canonical === "thermite-bridge" || isAllowedBotPlugin(canonical)) {
        installedPackages.set(canonical, p);
      }
      continue;
    }
    extras.push({
      id: p.id,
      name: p.name,
      kind: p.kind,
      summary: p.description ? String(p.description) : p.name,
      enabled: p.enabled,
      core: false,
      installed: true,
      allowed: true,
      status: p.status,
    });
  }

  const merged: ThermyBotPluginItem[] = DEFAULT_ALLOWLISTED_PLUGIN_CATALOG.map((entry) => {
    if (entry.id === "thermite-web") {
      const webEnabled = opts?.hasWebTools !== false;
      return {
        ...entry,
        enabled: webEnabled,
        installed: true,
        status: webEnabled ? "running" : "disabled",
      };
    }
    const inst = installedPackages.get(entry.id);
    if (!inst) {
      return {
        ...entry,
        enabled: false,
        installed: false,
        status: "available",
      };
    }
    return {
      ...entry,
      id: inst.id,
      enabled: inst.enabled,
      installed: true,
      status: inst.status,
    };
  });

  return [...merged, ...extras];
}

export async function validateBotPluginToggle(
  pluginId: string,
  enabled: boolean,
  list: readonly FxbotListedPlugin[],
  opts?: { resolveHost?: ThermyLlmBridgeOptions["resolveHost"] },
): Promise<FxbotListedPlugin> {
  const target = list.find(
    (p) =>
      p.id === pluginId ||
      p.name === pluginId ||
      (pluginId === "thermite-bridge" && p.name === "thermite"),
  );

  // Check MCP plugins BEFORE first-class package allowlist so MCP plugins can be toggled with SSRF enforcement.
  if (target?.kind === "mcp") {
    if (enabled) {
      if (!target.url) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `MCP plugin "${target.name}" has no remote URL configured.`,
        );
      }
      await validateThermyMcpUrl(target.url, {
        ...(opts?.resolveHost ? { resolveHost: opts.resolveHost } : {}),
      });
    }
    return target;
  }

  const rawSlug = target?.name ?? pluginId;
  const slug = rawSlug === "thermite" ? "thermite-bridge" : rawSlug.trim().toLowerCase();
  if (!isAllowedBotPlugin(slug)) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Bot plugin "${rawSlug}" is not on Thermy's first-class plugin allowlist.`,
    );
  }
  if (
    (slug === "permissions" || slug === "thermite-bridge" || slug === "thermite-web") &&
    !enabled
  ) {
    throw new ThermiteError(
      "FORBIDDEN",
      slug === "thermite-web"
        ? "Web (Thermite) is managed via Setup › Web and Setup › Plugins."
        : `Core Thermy bot plugin "${slug}" cannot be disabled.`,
    );
  }
  if (!target) {
    throw new ThermiteError("NOT_FOUND", `Bot plugin "${pluginId}" is not installed.`);
  }
  return target;
}

/**
 * Real in-process `@iammrduncan/fxbot-sdk@0.18.0` backend adapter.
 * Lazy-boots on first operational call so unconfigured/idle instances incur zero timers or PG pools,
 * wires `doorBridge` in-process via `pluginDirs`, streams live turns + permission cards over SSE,
 * and tears down cleanly with `close({ timeoutMs: 10_000 })` on plugin unload.
 */
export function createFxbotInProcessBackend(opts: FxbotInProcessBackendOptions): ThermyBackend {
  const log = opts.onLog ?? (() => undefined);
  const now = opts.now ?? (() => Date.now());
  const iso = () => new Date(now()).toISOString();

  let fxPromise: Promise<Fxbot> | null = null;
  let fxInstance: Fxbot | null = null;
  let defaultProfileId: string | null = null;
  let bridgeHandle: FxbotBridgeHandle | null = null;
  let seedDefaultPluginsPromise: Promise<void> | null = null;
  let closed = false;

  const ownerProfileIds = new Map<string, string>();
  const profileOwnerIds = new Map<string, string>();
  const askMeta = new Map<string, { sessionId: string; tool: string; botId: string }>();
  const pendingSessions = new Map<string, PendingSessionRecord>();
  const pendingUploads = new Map<string, StoredPendingUpload>();
  const activePumps = new Map<string, ActiveStreamPump>();

  const subscribers = new Set<{
    ownerPrincipalId: string;
    sessionId?: string;
    fn: (ev: ThermyStreamEvent) => void;
  }>();

  const hasMatchingSubscriber = (ownerPrincipalId: string, sessionId: string): boolean => {
    for (const sub of subscribers) {
      if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
      if (!sub.sessionId || sub.sessionId === sessionId) return true;
    }
    return false;
  };

  const hasWildcardSubscriber = (ownerPrincipalId: string): boolean => {
    for (const sub of subscribers) {
      if (sub.ownerPrincipalId === ownerPrincipalId && !sub.sessionId) return true;
    }
    return false;
  };

  const reapUnusedPumps = () => {
    for (const [key, pump] of activePumps) {
      if (!hasMatchingSubscriber(pump.ownerPrincipalId, pump.sessionId)) {
        pump.alive = false;
        pump.abort.abort();
        activePumps.delete(key);
      }
    }
  };

  const emit = (ownerPrincipalId: string, sessionId: string | undefined, ev: ThermyStreamEvent) => {
    for (const sub of subscribers) {
      if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
      if (sub.sessionId && sessionId && sub.sessionId !== sessionId) continue;
      try {
        sub.fn(ev);
      } catch (err) {
        log(`stream subscriber error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const handlePermissionCard = (card: FxbotPermissionCard) => {
    const id = String(card.id);
    const sessionId = String(card.session ?? "");
    const tool = String(card.tool ?? "");
    const botId = String(card.bot ?? "");
    askMeta.set(id, { sessionId, tool, botId });
    const ask: ThermyPermissionAsk = {
      id,
      sessionId,
      tool,
      ...(card.reason ? { reason: String(card.reason) } : {}),
      input: parseCardActionInput(card.action),
      state: mapPermissionState(card.state),
      ...(card.at ? { createdAt: String(card.at) } : { createdAt: iso() }),
    };
    const ownerPrincipalId = (botId && profileOwnerIds.get(botId)) || "owner";
    emit(ownerPrincipalId, sessionId || undefined, {
      event: "permission",
      data: {
        ask,
        sessionId: ask.sessionId,
        askId: ask.id,
        state: ask.state,
      },
    });
  };

  const handlePermissions = async (
    fx: Fxbot,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> => {
    const url = new URL(`http://local${path}`);
    const init: RequestInit = {
      method,
      ...(body !== undefined
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    };
    return fx.plugins.handle("permissions", new Request(url, init), url.pathname);
  };

  const ensureAskDefaultMode = async (fx: Fxbot, profileId: string) => {
    await handlePermissions(fx, "GET", `/bots/${encodeURIComponent(profileId)}`)
      .then(async (res) => {
        const body = await parseJsonSafe<{ own?: boolean }>(res, {});
        if (!body.own) {
          await handlePermissions(fx, "PUT", `/bots/${encodeURIComponent(profileId)}`, {
            mode: "ask",
          });
        }
      })
      .catch((err) => log(`permissions bootstrap warning: ${String(err)}`));
  };

  const ensureFx = async (): Promise<{ fx: Fxbot; defaultProfileId: string }> => {
    if (closed) {
      throw new ThermiteError("INTERNAL", "Thermy backend has been closed.");
    }
    if (fxInstance && defaultProfileId) {
      return { fx: fxInstance, defaultProfileId };
    }
    if (!fxPromise) {
      if (!opts.secrets.deriveSubkey) {
        throw new ThermiteError(
          "INTERNAL",
          "Thermy fxbot backend requires SecretsStore.deriveSubkey to derive its sealing key.",
        );
      }
      const derivedKey = opts.secrets.deriveSubkey("plugin:thermy:fxbot");
      const llmFetch = createThermyLlmFetch(opts.llmBridge);
      const permDirs = resolvePermissionsPluginDir();
      const bridgeDir = resolveBridgePluginDir();
      const pluginDirs = [...permDirs, bridgeDir];

      fxPromise = withBridgeStartupLock(async () => {
        const g = globalThis as Record<PropertyKey, unknown>;
        g[BRIDGE_GLOBAL_SYMBOL] = {
          doorBridge: opts.doorBridge,
          onAttached(handle: FxbotBridgeHandle) {
            bridgeHandle = handle;
          },
          onDetached() {
            bridgeHandle = null;
          },
          onPermissionCard: handlePermissionCard,
          onTurnEnd(ev: { bot?: string; session?: string; messageId?: string }) {
            opts.doorBridge.clearTurnGrant({
              ...(ev.session ? { sessionId: ev.session } : {}),
              ...(ev.messageId ? { messageId: ev.messageId } : {}),
              ...(ev.bot ? { botId: ev.bot } : {}),
            });
          },
        };
        try {
          const fx = await createFxbot({
            databaseUrl: opts.databaseUrl,
            secretKey: derivedKey,
            version: resolveFxbotSdkVersion(),
            ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
            backupBeforeMigrate: false,
            watchPluginDirs: false,
            syncRegistry: false,
            releasesUrl: undefined,
            maxConnections: { store: 4, world: 4, plugin: 1 },
            pluginDirs,
            allowPlugin: (name, source) => {
              if (name === "thermite") {
                return typeof source?.local === "string" && resolve(source.local) === bridgeDir;
              }
              if (name === "permissions" && typeof source?.local === "string") {
                return permDirs.some((d) => resolve(d) === resolve(source.local as string));
              }
              return isAllowedBotPlugin(name, source);
            },
            fetch: llmFetch,
          });
          fxInstance = fx;
          bridgeHandle?.ensurePermissionsListener();

          // Bootstrap hygiene: disable local embedder error loop & cap concurrency.
          await fx.settings
            .update({ embedder: "off", turnsAtOnce: 4 })
            .catch((err) => log(`bootstrap settings update failed: ${String(err)}`));

          const profiles = await fx.profiles.list();
          let profile = profiles.find((p) => p.isDefault) ?? profiles[0];
          if (!profile) {
            profile = await fx.profiles.create({
              name: "Thermy",
              instructions: DEFAULT_THERMY_INSTRUCTIONS,
              effort: "medium",
            });
          }
          defaultProfileId = profile.id;
          ownerProfileIds.set("owner", profile.id);
          profileOwnerIds.set(profile.id, "owner");

          // Hydrate persisted profile -> owner mappings so post-restart permission SSE cards route accurately.
          if (opts.profileOwners) {
            const validProfileIds = new Set(profiles.map((p) => p.id));
            validProfileIds.add(profile.id);
            const savedOwners = await opts.profileOwners.list().catch(() => []);
            for (const row of savedOwners) {
              if (!validProfileIds.has(row.profileId)) continue;
              ownerProfileIds.set(row.ownerPrincipalId, row.profileId);
              profileOwnerIds.set(row.profileId, row.ownerPrincipalId);
            }
            await opts.profileOwners
              .save(profile.id, "owner")
              .catch((err) => log(`profile owner save warning: ${String(err)}`));
          }

          await ensureAskDefaultMode(fx, profile.id);
          if (!seedDefaultPluginsPromise && opts.defaultBotPluginsSeed) {
            seedDefaultPluginsPromise = seedDefaultBotPluginsForFx({
              fx,
              ...(opts.defaultBotPluginsSeed.slugs
                ? { slugs: opts.defaultBotPluginsSeed.slugs }
                : {}),
              loadSeeded: opts.defaultBotPluginsSeed.load,
              saveSeeded: opts.defaultBotPluginsSeed.save,
              isClosed: () => closed,
              onLog: log,
            })
              .then(() => undefined)
              .catch((err) => log(`default bot plugins seed warning: ${String(err)}`));
          }
          return fx;
        } finally {
          delete g[BRIDGE_GLOBAL_SYMBOL];
        }
      }).catch((err) => {
        fxPromise = null;
        fxInstance = null;
        defaultProfileId = null;
        bridgeHandle = null;
        throw err;
      });
    }
    const fx = await fxPromise;
    return { fx, defaultProfileId: defaultProfileId as string };
  };

  const ensureProfile = async (
    ownerPrincipalId: string,
  ): Promise<{ fx: Fxbot; profileId: string }> => {
    const { fx, defaultProfileId: defId } = await ensureFx();
    if (!ownerPrincipalId || ownerPrincipalId === "owner") {
      ownerProfileIds.set("owner", defId);
      profileOwnerIds.set(defId, "owner");
      return { fx, profileId: defId };
    }
    const cached = ownerProfileIds.get(ownerPrincipalId);
    if (cached) return { fx, profileId: cached };

    const targetName = ownerProfileName(ownerPrincipalId);
    const profiles = await fx.profiles.list();
    let profile = profiles.find((p) => p.name === targetName);
    if (!profile) {
      const defProfile = await fx.profiles.get(defId).catch(() => null);
      profile = await fx.profiles.create({
        name: targetName,
        instructions:
          defProfile?.instructions ||
          "You are Thermy, Thermite's research copilot. Help inspect campaigns, runs, results, and compute safely.",
        effort: defProfile?.effort || "medium",
        ...(defProfile?.provider ? { provider: defProfile.provider } : {}),
        ...(defProfile?.model ? { model: defProfile.model } : {}),
      });
    }
    ownerProfileIds.set(ownerPrincipalId, profile.id);
    profileOwnerIds.set(profile.id, ownerPrincipalId);
    await opts.profileOwners
      ?.save(profile.id, ownerPrincipalId)
      .catch((err) => log(`profile owner save warning: ${String(err)}`));
    await ensureAskDefaultMode(fx, profile.id);
    return { fx, profileId: profile.id };
  };

  const ensureFxProvider = async (fx: Fxbot, thermiteProviderId: string): Promise<string> => {
    const providers = await fx.providers.list();
    const bridgeUrl = buildThermyProviderBaseUrl(thermiteProviderId);
    const existing = providers.find((p) => p.baseUrl === bridgeUrl);
    if (existing) return existing.id;
    // Register a virtual custom provider with ZERO real secrets; llm-bridge intercepts /models and chat in-memory.
    const created = await fx.providers.add({
      kind: "custom",
      name: `Thermite (${thermiteProviderId})`,
      baseUrl: bridgeUrl,
      apiKey: THERMY_MANAGED_SENTINEL_KEY,
    });
    return created.id;
  };

  const ensureLiveSessionPump = (
    ownerPrincipalId: string,
    targetSessionId: string,
    initialCursor?: number,
  ): void => {
    if (closed || !fxInstance || !targetSessionId) return;
    if (!hasMatchingSubscriber(ownerPrincipalId, targetSessionId)) return;
    const key = `${ownerPrincipalId}:${targetSessionId}`;
    const existing = activePumps.get(key);
    if (existing?.alive && !existing.abort.signal.aborted) {
      return;
    }

    const abort = new AbortController();
    const pump: ActiveStreamPump = {
      ownerPrincipalId,
      sessionId: targetSessionId,
      abort,
      alive: true,
      promise: (async () => {
        const { fx, profileId } = await ensureProfile(ownerPrincipalId);
        const translate = createFxbotStreamLineTranslator(now);
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          if (closed || abort.signal.aborted) return;
          const profile = await fx.profiles.get(profileId);
          const isOwn = profile.sessionId === targetSessionId;
          const startCursor =
            initialCursor !== undefined
              ? initialCursor
              : isOwn
                ? await fx.streamEnd(profileId).catch(() => 0)
                : await fx.sessionEnd(profileId, targetSessionId).catch(() => 0);
          const stream = isOwn
            ? await fx.stream(profileId, startCursor)
            : await fx.sessionStream(profileId, targetSessionId, startCursor);
          reader = stream.getReader();
          const onAbort = () => {
            void reader?.cancel().catch(() => undefined);
          };
          abort.signal.addEventListener("abort", onAbort, { once: true });
          const decoder = new TextDecoder();
          let rest = "";
          let movedTo: string | null = null;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done || abort.signal.aborted) break;
              const parts = (rest + decoder.decode(value, { stream: true })).split("\n");
              rest = parts.pop() ?? "";
              for (const raw of parts) {
                if (!raw.trim()) continue;
                let line: Record<string, unknown>;
                try {
                  line = JSON.parse(raw) as Record<string, unknown>;
                } catch {
                  continue;
                }
                if (line.type === "moved" && typeof line.sessionId === "string") {
                  movedTo = line.sessionId;
                  break;
                }
                const events = translate(targetSessionId, line);
                for (const ev of events) {
                  emit(ownerPrincipalId, targetSessionId, ev);
                }
              }
              if (movedTo) break;
            }
          } finally {
            abort.signal.removeEventListener("abort", onAbort);
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
          if (
            movedTo &&
            !closed &&
            !abort.signal.aborted &&
            hasWildcardSubscriber(ownerPrincipalId)
          ) {
            ensureLiveSessionPump(ownerPrincipalId, movedTo, 0);
          }
        } catch (err) {
          if (!abort.signal.aborted) {
            log(`fxbot stream pump error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      })().finally(() => {
        pump.alive = false;
        if (activePumps.get(key) === pump) {
          activePumps.delete(key);
        }
      }),
    };
    activePumps.set(key, pump);
  };

  const uploadsDir = opts.dataDir ? join(opts.dataDir, "uploads") : null;
  let uploadsHydrated = false;

  const hydratePendingUploadsFromDisk = async (): Promise<void> => {
    if (uploadsHydrated || !uploadsDir) return;
    uploadsHydrated = true;
    try {
      const files = await readdir(uploadsDir);
      for (const file of files) {
        if (!/^upl_[a-zA-Z0-9_-]+\.json$/.test(file)) continue;
        const id = file.slice(0, -".json".length);
        if (pendingUploads.has(id)) continue;
        try {
          const metaRaw = await readFile(join(uploadsDir, file), "utf8");
          const meta = JSON.parse(metaRaw) as Omit<StoredPendingUpload, "data">;
          const bytes = await readFile(join(uploadsDir, `${id}.bin`));
          pendingUploads.set(id, { ...meta, data: new Uint8Array(bytes) });
        } catch {
          // Ignore incomplete or corrupt pending upload artifacts.
        }
      }
    } catch {
      // Directory does not exist yet.
    }
  };

  const loadPendingUpload = async (
    ownerPrincipalId: string,
    id: string,
  ): Promise<StoredPendingUpload | null> => {
    const inMem = pendingUploads.get(id);
    if (inMem) {
      return inMem.ownerPrincipalId === ownerPrincipalId ? inMem : null;
    }
    if (!uploadsDir || !/^upl_[a-zA-Z0-9_-]+$/.test(id)) return null;
    try {
      const metaRaw = await readFile(join(uploadsDir, `${id}.json`), "utf8");
      const meta = JSON.parse(metaRaw) as Omit<StoredPendingUpload, "data">;
      if (meta.ownerPrincipalId !== ownerPrincipalId) return null;
      const bytes = await readFile(join(uploadsDir, `${id}.bin`));
      const loaded: StoredPendingUpload = { ...meta, data: new Uint8Array(bytes) };
      pendingUploads.set(id, loaded);
      return loaded;
    } catch {
      return null;
    }
  };

  return {
    kind: "fxbot",

    async status(ownerPrincipalId) {
      try {
        const { fx, profileId } = await ensureProfile(ownerPrincipalId);
        const profile = await fx.profiles.get(profileId);
        return {
          backend: "fxbot",
          ready: true,
          ...(profile.sessionId ? { activeSessionId: profile.sessionId } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`status degraded: ${msg}`);
        return {
          backend: "fxbot",
          ready: false,
          degradedReason: msg,
        };
      }
    },

    async listSessions(ownerPrincipalId, q) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const [profile, page] = await Promise.all([
        fx.profiles.get(profileId),
        fx.profiles.sessions(profileId, {
          ...(q?.limit ? { limit: q.limit } : {}),
          ...(q?.before ? { before: q.before } : {}),
        }),
      ]);
      const seen = new Set<string>();
      const out = page.sessions.map((s) => {
        seen.add(s.id);
        const meta = pendingSessions.get(s.id);
        return {
          id: s.id,
          title: meta?.title || s.title || "Conversation",
          updatedAt: s.last || s.started,
          current: profile.sessionId === s.id,
          ...(meta?.inboxItemId ? { inboxItemId: meta.inboxItemId } : {}),
          turnCount: s.said,
        };
      });
      if (profile.sessionId && !seen.has(profile.sessionId)) {
        seen.add(profile.sessionId);
        const meta = pendingSessions.get(profile.sessionId);
        out.unshift({
          id: profile.sessionId,
          title: meta?.title || "Current conversation",
          updatedAt: meta?.updatedAt || iso(),
          current: true,
          ...(meta?.inboxItemId ? { inboxItemId: meta.inboxItemId } : {}),
          turnCount: 0,
        });
      }
      for (const pending of pendingSessions.values()) {
        if (pending.ownerPrincipalId !== ownerPrincipalId) continue;
        if (seen.has(pending.id)) continue;
        seen.add(pending.id);
        out.unshift({
          id: pending.id,
          title: pending.title,
          updatedAt: pending.updatedAt,
          current: false,
          ...(pending.inboxItemId ? { inboxItemId: pending.inboxItemId } : {}),
          turnCount: 0,
        });
      }
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const limit = Math.max(1, Math.min(100, q?.limit ?? 30));
      return {
        sessions: out.slice(0, limit),
        next: page.next,
      };
    },

    async getSession(ownerPrincipalId, sessionId) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const pending = pendingSessions.get(sessionId);
      if (pending && pending.ownerPrincipalId !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      const profile = await fx.profiles.get(profileId);
      if (profile.sessionId === sessionId) {
        const [earlier, endCursor] = await Promise.all([
          fx.profiles.earlier(profileId).catch(() => [] as FxClientTurn[]),
          fx.streamEnd(profileId).catch(() => 0),
        ]);
        const currentTurns =
          endCursor > 0
            ? await drainFxbotStreamToTurns(await fx.stream(profileId, 0), endCursor)
            : [];
        const allTurns = [...earlier, ...currentTurns]
          .filter((t) => !t.pill)
          .map(mapFxbotTurnToThermyTurn);
        const firstText = allTurns.find((t) => t.userText)?.userText?.slice(0, 64);
        return {
          id: sessionId,
          title: pending?.title || firstText || "Current conversation",
          updatedAt: pending?.updatedAt || iso(),
          current: true,
          ...(pending?.inboxItemId ? { inboxItemId: pending.inboxItemId } : {}),
          turns: allTurns,
        };
      }

      const sess = await fx.profiles.session(profileId, sessionId).catch(() => null);
      if (!sess) {
        if (pending) {
          return {
            id: pending.id,
            title: pending.title,
            updatedAt: pending.updatedAt,
            current: false,
            ...(pending.inboxItemId ? { inboxItemId: pending.inboxItemId } : {}),
            turns: [],
          };
        }
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      const endCursor = await fx.sessionEnd(profileId, sessionId).catch(() => 0);
      const rawTurns =
        endCursor > 0
          ? await drainFxbotStreamToTurns(
              await fx.sessionStream(profileId, sessionId, 0),
              endCursor,
            )
          : [];
      return {
        id: sess.id,
        title: pending?.title || sess.title || "Conversation",
        updatedAt: sess.last || sess.started,
        current: false,
        ...(pending?.inboxItemId ? { inboxItemId: pending.inboxItemId } : {}),
        turns: rawTurns.filter((t) => !t.pill).map(mapFxbotTurnToThermyTurn),
      };
    },

    async newSession(ownerPrincipalId, input) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const title = input?.title?.trim() || "New conversation";
      const profile = await fx.profiles.get(profileId);
      let sessionId: string | null = null;
      let isFxPluginSession = false;

      if (input?.inboxItemId) {
        if (profile.provider && bridgeHandle?.chats?.newSession) {
          try {
            sessionId = await bridgeHandle.chats.newSession(profileId, {
              label: title.slice(0, 80),
            });
            isFxPluginSession = true;
          } catch (err) {
            log(`newSession inbox fallback to local pending session: ${String(err)}`);
          }
        }
      } else if (profile.provider) {
        // Prefer native own-chat /fresh for top-level + New chat so steering works and fxbot does not inject pastNotes.plugin.
        try {
          const res = await fx.send(profileId, {
            text: "/fresh",
            messageId: `msg_${randomUUID().slice(0, 12)}`,
          });
          if ("sessionId" in res && typeof res.sessionId === "string" && res.sessionId) {
            sessionId = res.sessionId;
            isFxPluginSession = true;
          }
        } catch (err) {
          log(`newSession /fresh fallback: ${String(err)}`);
          if (bridgeHandle?.chats?.newSession) {
            try {
              sessionId = await bridgeHandle.chats.newSession(profileId, {
                label: title.slice(0, 80),
              });
              isFxPluginSession = true;
            } catch {
              // Fall through to local pending placeholder.
            }
          }
        }
      }
      if (!sessionId) {
        sessionId = `sess_${randomUUID().slice(0, 12)}`;
      }
      pendingSessions.set(sessionId, {
        id: sessionId,
        ownerPrincipalId,
        title,
        updatedAt: iso(),
        ...(input?.inboxItemId ? { inboxItemId: input.inboxItemId } : {}),
        isFxPluginSession,
      });
      return { sessionId, title };
    },

    async send(input) {
      const { fx, profileId } = await ensureProfile(input.ownerPrincipalId);
      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      const contextPrefix = formatThermyRouteContextPrefix(input.routeContext);
      const fullText = `${contextPrefix}${input.text}`;

      // Resolve real file bytes for any referenced library attachments.
      const resolvedFiles: Array<{ name: string; type: string; data: string }> = [];
      for (const f of input.files ?? []) {
        if (!f.id) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Attachment "${f.name}" requires an uploaded library file id.`,
          );
        }
        const loaded = await this.getLibraryFile(input.ownerPrincipalId, f.id);
        resolvedFiles.push({
          name: f.name || loaded.name,
          type: f.type ?? loaded.type ?? "application/octet-stream",
          data: Buffer.from(loaded.data).toString("base64"),
        });
      }

      const pendingMeta = input.sessionId ? pendingSessions.get(input.sessionId) : undefined;
      if (pendingMeta && pendingMeta.ownerPrincipalId !== input.ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${input.sessionId}" not found.`);
      }

      const profile = await fx.profiles.get(profileId);
      let fxTargetSession: string | undefined;
      let isBrandNewTarget = false;
      if (input.sessionId) {
        if (pendingMeta && !pendingMeta.isFxPluginSession) {
          // Local placeholder session created before provider configuration: allocate a real fxbot session now.
          if (pendingMeta.inboxItemId && profile.provider && bridgeHandle?.chats?.newSession) {
            fxTargetSession = await bridgeHandle.chats.newSession(profileId, {
              label: pendingMeta.title.slice(0, 80),
            });
            isBrandNewTarget = true;
            pendingSessions.delete(input.sessionId);
            pendingSessions.set(fxTargetSession, {
              ...pendingMeta,
              id: fxTargetSession,
              isFxPluginSession: true,
              updatedAt: iso(),
            });
          } else {
            pendingSessions.delete(input.sessionId);
            fxTargetSession = undefined;
          }
        } else if (profile.sessionId !== input.sessionId) {
          fxTargetSession = input.sessionId;
        }
      }

      const preBindSession = fxTargetSession ?? profile.sessionId ?? undefined;
      // Capture stream cursor BEFORE fx.send so fast turn_start/delta/turn_end lines are never skipped.
      const preSendCursor = fxTargetSession
        ? isBrandNewTarget
          ? 0
          : await fx.sessionEnd(profileId, fxTargetSession).catch(() => 0)
        : profile.sessionId
          ? await fx.streamEnd(profileId).catch(() => 0)
          : 0;
      if (preBindSession) {
        ensureLiveSessionPump(input.ownerPrincipalId, preBindSession, preSendCursor);
      }
      // Pre-bind caller grant BEFORE fx.send so even the first tool call before sessionId returns has exact grant enforcement.
      opts.doorBridge.bindTurnGrant(
        {
          ...(preBindSession ? { sessionId: preBindSession } : {}),
          messageId,
          botId: profileId,
        },
        input.callerGrant,
      );
      if (input.routeContext) {
        opts.doorBridge.setScreenContext(
          {
            ...(preBindSession ? { sessionId: preBindSession } : {}),
            messageId,
            botId: profileId,
          },
          input.routeContext,
        );
      }

      let res: Awaited<ReturnType<Fxbot["send"]>>;
      try {
        res = await fx.send(
          profileId,
          {
            text: fullText,
            messageId,
            ...(resolvedFiles.length ? { files: resolvedFiles } : {}),
          },
          fxTargetSession ? { session: fxTargetSession } : undefined,
        );
      } catch (err) {
        opts.doorBridge.clearTurnGrant({
          ...(preBindSession ? { sessionId: preBindSession } : {}),
          messageId,
          botId: profileId,
        });
        throw err;
      }

      const sessionId =
        "sessionId" in res && typeof res.sessionId === "string"
          ? res.sessionId
          : (preBindSession ?? messageId);

      opts.doorBridge.bindTurnGrant({ sessionId, messageId, botId: profileId }, input.callerGrant);
      if (input.routeContext) {
        opts.doorBridge.setScreenContext(
          { sessionId, messageId, botId: profileId },
          input.routeContext,
        );
      }

      if ("handled" in res && res.handled) {
        opts.doorBridge.clearTurnGrant({ sessionId, messageId, botId: profileId });
      }

      const turn: ThermyChatTurn = {
        id: messageId,
        userText: input.shown ?? input.text,
        ...(input.files?.length ? { files: input.files.map((f) => f.name) } : {}),
        steps: [],
        reply: "",
        done: Boolean("handled" in res && res.handled),
        createdAt: iso(),
      };
      emit(input.ownerPrincipalId, sessionId, {
        event: "turn",
        data: { sessionId, turn },
      });

      // Ensure a live stream pump for the resolved sessionId (covers first-ever session, newSession, and inbox_reply).
      ensureLiveSessionPump(
        input.ownerPrincipalId,
        sessionId,
        sessionId === preBindSession ? preSendCursor : 0,
      );

      return {
        sessionId,
        messageId,
        ...("handled" in res && res.handled ? { handled: true } : {}),
      };
    },

    async stop(ownerPrincipalId, sessionId) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const profile = await fx.profiles.get(profileId);
      const pastTarget = sessionId && sessionId !== profile.sessionId ? sessionId : undefined;
      await fx.profiles.stop(profileId, pastTarget);
      return { stopped: true, ...(sessionId ? { sessionId } : {}) };
    },

    async getPermissions(ownerPrincipalId) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const permsApi = bridgeHandle?.getPermissionsApi?.() ?? null;
      const [botRes, asksRes, revRes, thinkRes, liveCards] = await Promise.all([
        handlePermissions(fx, "GET", `/bots/${encodeURIComponent(profileId)}`),
        handlePermissions(fx, "GET", `/asks?bot=${encodeURIComponent(profileId)}`),
        handlePermissions(fx, "GET", "/reviewer"),
        handlePermissions(fx, "GET", "/thinking"),
        permsApi?.asks
          ? permsApi.asks(profileId).catch(() => [] as FxbotPermissionCard[])
          : Promise.resolve([] as FxbotPermissionCard[]),
      ]);
      const botData = await parseOkJsonSafe<{
        mode?: ThermyPermissionMode;
        rules?: Array<{ id: string | number; tool: string; input?: string; at?: string }>;
      }>(botRes, {});
      type RawAsk = {
        id: string | number;
        session?: string;
        tool: string;
        reason?: string;
        input?: Record<string, unknown>;
        state?: string;
        at?: string;
      };
      const rawAsksPayload = await parseOkJsonSafe<RawAsk[] | { asks?: RawAsk[] }>(asksRes, []);
      const rawAsks: RawAsk[] = Array.isArray(rawAsksPayload)
        ? rawAsksPayload
        : Array.isArray(rawAsksPayload?.asks)
          ? rawAsksPayload.asks
          : [];
      const reviewer = await parseOkJsonSafe<{ provider?: string; model?: string }>(revRes, {});
      const thinking = await parseOkJsonSafe<{ effort?: string }>(thinkRes, {});

      const liveById = new Map<string, FxbotPermissionCard>();
      for (const c of liveCards) {
        const cid = String(c.id);
        liveById.set(cid, c);
        askMeta.set(cid, {
          sessionId: String(c.session ?? ""),
          tool: String(c.tool),
          botId: String(c.bot ?? profileId),
        });
      }

      const asksById = new Map<string, ThermyPermissionAsk>();
      for (const a of rawAsks) {
        const id = String(a.id);
        const live = liveById.get(id);
        const cached = askMeta.get(id);
        const sessionId = String(live?.session ?? a.session ?? cached?.sessionId ?? "");
        const tool = String(a.tool || live?.tool || "");
        askMeta.set(id, { sessionId, tool, botId: profileId });
        asksById.set(id, {
          id,
          sessionId,
          tool,
          ...(a.reason || live?.reason ? { reason: String(a.reason ?? live?.reason) } : {}),
          input:
            a.input && typeof a.input === "object" ? a.input : parseCardActionInput(live?.action),
          state: (a.state === "expired" ? "expired" : "open") as ThermyPermissionAsk["state"],
          ...(a.at ? { createdAt: String(a.at) } : {}),
        });
      }
      for (const [id, live] of liveById) {
        if (asksById.has(id)) continue;
        asksById.set(id, {
          id,
          sessionId: String(live.session ?? ""),
          tool: String(live.tool),
          ...(live.reason ? { reason: String(live.reason) } : {}),
          input: parseCardActionInput(live.action),
          state: mapPermissionState(live.state),
          ...(live.at ? { createdAt: String(live.at) } : {}),
        });
      }

      const rawRules = Array.isArray(botData.rules) ? botData.rules : [];
      const rules: ThermyPermissionRule[] = rawRules.map((r) => ({
        id: String(r.id),
        tool: String(r.tool),
        ...(r.input ? { input: String(r.input) } : {}),
        addedAt: r.at ? String(r.at) : iso(),
      }));

      let reviewerProvider = reviewer.provider || undefined;
      if (reviewerProvider) {
        const fxProviders = await fx.providers.list().catch(() => []);
        const matched = fxProviders.find((p) => p.id === reviewerProvider);
        const mappedThermiteId = extractThermyProviderIdFromBaseUrl(matched?.baseUrl);
        if (mappedThermiteId) {
          reviewerProvider = mappedThermiteId;
        }
      }

      return {
        mode: botData.mode ?? "ask",
        ...(reviewerProvider ? { reviewerProvider } : {}),
        ...(reviewer.model ? { reviewerModel: reviewer.model } : {}),
        ...(thinking.effort ? { reviewerEffort: thinking.effort } : {}),
        asks: [...asksById.values()],
        rules,
      };
    },

    async resolvePermission({ ownerPrincipalId, callerGrant, askId, answer, note }) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);

      // Look up the ask's actual sessionId and tool name to enforce callerGrant ∩ thermyGrant.
      let target = askMeta.get(askId);
      if (!target || target.botId !== profileId) {
        const snap = await this.getPermissions(ownerPrincipalId);
        const found = snap.asks.find((a) => a.id === askId);
        if (found) {
          target = { sessionId: found.sessionId, tool: found.tool, botId: profileId };
          askMeta.set(askId, target);
        }
      }
      if (!target || target.botId !== profileId) {
        throw new ThermiteError("NOT_FOUND", `Permission ask "${askId}" not found.`);
      }

      if (answer === "once" || answer === "always") {
        // Deny approving or persisting a rule for any tool outside callerGrant ∩ thermyGrant.
        opts.doorBridge.assertCanApproveTool(target.tool, callerGrant, now());
        // Bind the ask's actual sessionId (not blindly profile.sessionId) for resumption.
        opts.doorBridge.bindTurnGrant(
          {
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
            botId: profileId,
          },
          callerGrant,
        );
      }

      const res = await handlePermissions(fx, "POST", `/asks/${encodeURIComponent(askId)}`, {
        answer,
        ...(note ? { note } : {}),
      });
      const body = await parseJsonSafe<{ ok?: boolean; saved?: boolean; error?: string }>(res, {});
      if (!res.ok || body.error) {
        throw new ThermiteError(
          res.status === 404 ? "NOT_FOUND" : res.status === 409 ? "CONFLICT" : "VALIDATION_ERROR",
          body.error ?? `Failed to resolve permission ask "${askId}".`,
        );
      }
      const nextState: ThermyPermissionAsk["state"] =
        answer === "deny" || answer === "dismiss"
          ? "denied"
          : answer === "always"
            ? "always"
            : "allowed";
      emit(ownerPrincipalId, target.sessionId || undefined, {
        event: "permission",
        data: {
          ask: {
            id: askId,
            sessionId: target.sessionId,
            tool: target.tool,
            input: {},
            state: nextState,
          },
          sessionId: target.sessionId,
          askId,
          answer,
          state: nextState,
        },
      });
      return {
        ok: true,
        askId,
        answer,
        ...(body.saved || answer === "always" ? { savedRule: true } : {}),
      };
    },

    async setPermissionMode(input) {
      const { fx, profileId } = await ensureProfile(input.ownerPrincipalId);
      if (input.mode) {
        await handlePermissions(fx, "PUT", `/bots/${encodeURIComponent(profileId)}`, {
          mode: input.mode,
        });
      }
      if (input.reviewerProvider !== undefined || input.reviewerModel !== undefined) {
        const model = input.reviewerModel?.trim() ?? "";
        let fxProviderId = "";
        if (model) {
          const thermiteProviderId = input.reviewerProvider?.trim();
          if (thermiteProviderId) {
            fxProviderId = await ensureFxProvider(fx, thermiteProviderId);
          } else {
            const profile = await fx.profiles.get(profileId);
            fxProviderId = profile.provider ?? "";
          }
        }
        await handlePermissions(fx, "PUT", "/reviewer", {
          provider: fxProviderId,
          model,
        });
      }
      if (input.reviewerEffort !== undefined) {
        await handlePermissions(fx, "PUT", "/thinking", {
          effort: input.reviewerEffort ?? "",
        });
      }
      const snap = await this.getPermissions(input.ownerPrincipalId);
      emit(input.ownerPrincipalId, undefined, {
        event: "status",
        data: { permissionMode: snap.mode },
      });
      return {
        mode: snap.mode,
        ...(snap.reviewerProvider ? { reviewerProvider: snap.reviewerProvider } : {}),
        ...(snap.reviewerModel ? { reviewerModel: snap.reviewerModel } : {}),
        ...(snap.reviewerEffort ? { reviewerEffort: snap.reviewerEffort } : {}),
      };
    },

    async deletePermissionRule(ownerPrincipalId, ruleId) {
      const { fx } = await ensureProfile(ownerPrincipalId);
      await handlePermissions(fx, "DELETE", `/rules/${encodeURIComponent(ruleId)}`);
      return { deleted: true, ruleId };
    },

    async syncConfig(ownerPrincipalId, config: ThermyConfig) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const fxProviderId = config.providerId
        ? await ensureFxProvider(fx, config.providerId)
        : undefined;
      await fx.profiles.update(profileId, {
        ...(fxProviderId ? { provider: fxProviderId } : {}),
        ...(config.model !== undefined ? { model: config.model } : {}),
        ...(config.effort !== undefined ? { effort: config.effort } : {}),
        ...(config.instructions !== undefined ? { instructions: config.instructions } : {}),
      });
    },

    async listMemories(ownerPrincipalId, q) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const rows = await fx.profiles.memories.list(profileId, {
        ...(q?.query ? { query: q.query } : {}),
        ...(q?.limit ? { limit: q.limit } : {}),
      });
      return rows.map(
        (m): ThermyMemoryItem => ({
          id: m.id,
          text: m.text,
          updatedAt: m.updatedAt || m.createdAt,
          by: m.savedBy === "owner" ? "You" : "Thermy",
        }),
      );
    },

    async addMemory(ownerPrincipalId, text) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const m = await fx.profiles.memories.add(profileId, text);
      return {
        id: m.id,
        text: m.text,
        updatedAt: m.updatedAt || m.createdAt,
        by: m.savedBy === "owner" ? "You" : "Thermy",
      };
    },

    async deleteMemory(ownerPrincipalId, memoryId) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      await fx.profiles.memories.remove(profileId, memoryId);
      return { deleted: true, memoryId };
    },

    async listLibrary(ownerPrincipalId, q) {
      await hydratePendingUploadsFromDisk();
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const needle = q?.query?.trim().toLowerCase() ?? "";
      const limit = Math.max(1, Math.min(200, q?.limit ?? 50));
      const page = await fx.library.list({
        profileId,
        ...(q?.query ? { q: q.query } : {}),
        limit,
      });
      const out: ThermyLibraryItem[] = page.items.map(
        (item): ThermyLibraryItem => ({
          id: item.id,
          name: item.name,
          type: item.type,
          sizeBytes: item.size,
          updatedAt: item.savedAt || item.createdAt,
          ...(item.preview ? { previewText: item.preview } : {}),
        }),
      );
      for (const pending of pendingUploads.values()) {
        if (pending.ownerPrincipalId !== ownerPrincipalId) continue;
        if (needle && !pending.name.toLowerCase().includes(needle)) continue;
        out.push({
          id: pending.id,
          name: pending.name,
          type: pending.type,
          sizeBytes: pending.sizeBytes,
          updatedAt: pending.updatedAt,
          ...(pending.previewText ? { previewText: pending.previewText } : {}),
        });
      }
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return out.slice(0, limit);
    },

    async uploadLibrary(ownerPrincipalId, input) {
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const profile = await fx.profiles.get(profileId);
      const sessionId = profile.sessionId ?? undefined;

      if (bridgeHandle?.library?.save && sessionId) {
        try {
          const saved = await bridgeHandle.library.save({
            bot: profileId,
            session: sessionId,
            name: input.name,
            type: input.contentType,
            bytes: Buffer.from(input.data),
          });
          return {
            id: saved.id,
            name: saved.name,
            type: saved.type,
            sizeBytes: saved.size,
            updatedAt: saved.savedAt || saved.createdAt,
            ...(saved.preview ? { previewText: saved.preview } : {}),
          };
        } catch (err) {
          log(`bridge library.save fallback to pending upload store: ${String(err)}`);
        }
      }

      const id = `upl_${randomUUID().slice(0, 12)}`;
      const sha256 = createHash("sha256").update(input.data).digest("hex");
      const previewText =
        input.contentType.startsWith("text/") || input.contentType === "application/json"
          ? new TextDecoder("utf-8", { fatal: false }).decode(input.data.slice(0, 400))
          : undefined;
      const updatedAt = iso();
      const record: StoredPendingUpload = {
        id,
        ownerPrincipalId,
        name: input.name,
        type: input.contentType,
        sizeBytes: input.data.byteLength,
        sha256,
        updatedAt,
        ...(previewText ? { previewText } : {}),
        data: new Uint8Array(input.data),
      };
      pendingUploads.set(id, record);
      if (uploadsDir) {
        await mkdir(uploadsDir, { recursive: true });
        const { data: _bytes, ...meta } = record;
        await Promise.all([
          writeFile(join(uploadsDir, `${id}.json`), JSON.stringify(meta)),
          writeFile(join(uploadsDir, `${id}.bin`), record.data),
        ]);
      }
      return {
        id,
        name: record.name,
        type: record.type,
        sizeBytes: record.sizeBytes,
        updatedAt,
        ...(previewText ? { previewText } : {}),
      };
    },

    async getLibraryFile(ownerPrincipalId, id): Promise<ThermyLibraryFile> {
      const pending = await loadPendingUpload(ownerPrincipalId, id);
      if (pending) {
        return {
          id: pending.id,
          name: pending.name,
          type: pending.type,
          sha256: pending.sha256,
          data: pending.data,
        };
      }
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const meta = await fx.library.get(id).catch(() => null);
      if (!meta || (Array.isArray(meta.profileIds) && !meta.profileIds.includes(profileId))) {
        throw new ThermiteError("NOT_FOUND", `Library file "${id}" not found.`);
      }
      const file = await fx.library.file(id);
      if (!file.data) {
        throw new ThermiteError("NOT_FOUND", `Library file "${id}" has no content.`);
      }
      return {
        id,
        name: file.name,
        type: file.type,
        sha256: file.sha256,
        data: new Uint8Array(file.data),
      };
    },

    async deleteLibrary(ownerPrincipalId, itemId) {
      const pending = await loadPendingUpload(ownerPrincipalId, itemId);
      if (pending) {
        pendingUploads.delete(itemId);
        if (uploadsDir) {
          await Promise.all([
            rm(join(uploadsDir, `${itemId}.json`), { force: true }),
            rm(join(uploadsDir, `${itemId}.bin`), { force: true }),
          ]);
        }
        return { deleted: true, itemId };
      }
      const { fx, profileId } = await ensureProfile(ownerPrincipalId);
      const meta = await fx.library.get(itemId).catch(() => null);
      if (!meta || (Array.isArray(meta.profileIds) && !meta.profileIds.includes(profileId))) {
        throw new ThermiteError("NOT_FOUND", `Library item "${itemId}" not found.`);
      }
      await fx.library.remove(itemId);
      return { deleted: true, itemId };
    },

    async listBotPlugins(): Promise<ThermyBotPluginItem[]> {
      const { fx } = await ensureFx();
      if (seedDefaultPluginsPromise) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          seedDefaultPluginsPromise,
          new Promise<void>((r) => {
            timer = setTimeout(r, 8_000);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }
      const installed = await fx.plugins.list();
      return mergeFxbotPluginCatalog(
        installed.map((p) => ({
          id: p.id,
          name: p.name,
          kind: p.kind,
          enabled: p.enabled,
          status: p.status,
          ...("description" in p && typeof p.description === "string"
            ? { description: p.description }
            : {}),
          ...("url" in p && typeof p.url === "string" ? { url: p.url } : {}),
        })),
        { hasWebTools: opts.doorBridge.hasWebTools() },
      );
    },

    async setBotPluginEnabled(pluginId, enabled) {
      if (pluginId.trim().toLowerCase() === "thermite-web") {
        if (!enabled) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Web (Thermite) is managed via Setup › Web and Setup › Plugins.",
          );
        }
        const hasWeb = opts.doorBridge.hasWebTools();
        return {
          pluginId: "thermite-web",
          enabled: hasWeb,
          status: hasWeb ? "running" : "disabled",
        };
      }
      const { fx } = await ensureFx();
      const list = await fx.plugins.list();
      const mappedList: FxbotListedPlugin[] = list.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        enabled: p.enabled,
        status: p.status,
        ...("url" in p && typeof p.url === "string" ? { url: p.url } : {}),
      }));
      const existing = mappedList.find(
        (p) =>
          p.id === pluginId ||
          p.name === pluginId ||
          (pluginId === "thermite-bridge" && p.name === "thermite"),
      );
      if (!existing && enabled) {
        const slug = pluginId === "thermite" ? "thermite-bridge" : pluginId.trim().toLowerCase();
        if (!isAllowedBotPlugin(slug)) {
          throw new ThermiteError(
            "FORBIDDEN",
            `Bot plugin "${pluginId}" is not on Thermy's first-class plugin allowlist.`,
          );
        }
        const ref = { repo: `iammrduncan/fxbot/plugins/${slug}`, from: "fxbot" as const };
        const preview = await fx.plugins.preview(ref);
        if ("error" in preview && preview.error) {
          throw new ThermiteError("VALIDATION_ERROR", preview.error);
        }
        if ("needs" in preview && Array.isArray(preview.needs)) {
          const missingNeeds = preview.needs
            .filter((n) => !n.optional && !n.added)
            .map((n) => n.name);
          if (missingNeeds.length > 0) {
            throw new ThermiteError(
              "CONFLICT",
              `Bot plugin "${slug}" requires ${missingNeeds.join(", ")} to be installed first.`,
            );
          }
        }
        const added = await fx.plugins.add(ref, preview.hash);
        return { pluginId: added.id, enabled: added.enabled, status: added.status };
      }
      const target = await validateBotPluginToggle(pluginId, enabled, mappedList, {
        ...(opts.llmBridge.resolveHost ? { resolveHost: opts.llmBridge.resolveHost } : {}),
      });
      const updated = await fx.plugins.change(target.id, { enabled });
      if (!enabled && opts.defaultBotPluginsSeed && target.kind === "package") {
        const slug = target.name.trim().toLowerCase();
        void opts.defaultBotPluginsSeed
          .load()
          .then((existingSlugs) => {
            if (existingSlugs.includes(slug)) return;
            return opts.defaultBotPluginsSeed?.save([...existingSlugs, slug]);
          })
          .catch(() => undefined);
      }
      return { pluginId: updated.id, enabled: updated.enabled, status: updated.status };
    },

    subscribe(ownerPrincipalId, sessionId, listener, signal) {
      const entry = {
        ownerPrincipalId,
        ...(sessionId ? { sessionId } : {}),
        fn: listener,
      };
      subscribers.add(entry);
      let cleaned = false;
      if (fxInstance) {
        if (sessionId) {
          ensureLiveSessionPump(ownerPrincipalId, sessionId);
        } else {
          void ensureProfile(ownerPrincipalId)
            .then(({ fx, profileId }) => fx.profiles.get(profileId))
            .then((profile) => {
              if (!cleaned && profile.sessionId) {
                ensureLiveSessionPump(ownerPrincipalId, profile.sessionId);
              }
            })
            .catch(() => undefined);
        }
      }
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        subscribers.delete(entry);
        reapUnusedPumps();
      };
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener("abort", cleanup, { once: true });
      }
      return cleanup;
    },

    async close(closeOpts) {
      closed = true;
      for (const pump of activePumps.values()) {
        pump.abort.abort();
      }
      activePumps.clear();
      subscribers.clear();
      opts.doorBridge.clearAllGrants();
      const fx = fxInstance ?? (fxPromise ? await fxPromise.catch(() => null) : null);
      fxInstance = null;
      fxPromise = null;
      defaultProfileId = null;
      bridgeHandle = null;
      ownerProfileIds.clear();
      profileOwnerIds.clear();
      askMeta.clear();
      if (fx) {
        await fx
          .close({ timeoutMs: closeOpts?.timeoutMs ?? 10_000 })
          .catch((err) => log(`fxbot close error: ${String(err)}`));
      }
    },
  };
}
