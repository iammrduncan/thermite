import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { createFxbot, type Fxbot } from "@iammrduncan/fxbot-sdk";
import { ThermiteError } from "@thermite/core/errors";
import type { SecretsStore } from "../../../secrets.ts";
import {
  isAllowedBotPlugin,
  type ThermyBackend,
  type ThermyBotPluginItem,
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
  THERMY_MANAGED_SENTINEL_KEY,
  type ThermyLlmBridgeOptions,
} from "./llm-bridge.ts";

const requireFromHere = createRequire(import.meta.url);

export type FxbotInProcessBackendOptions = Readonly<{
  databaseUrl: string;
  secrets: SecretsStore;
  dataDir?: string;
  llmBridge: ThermyLlmBridgeOptions;
  doorBridge: ThermyDoorBridge;
  onLog?: (msg: string) => void;
  now?: () => number;
}>;

function resolvePermissionsPluginDir(): string[] {
  try {
    const manifestPath = requireFromHere.resolve("@iammrduncan/fxbot-sdk/plugins/permissions");
    return [dirname(manifestPath)];
  } catch {
    return [];
  }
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

/**
 * Real in-process `@iammrduncan/fxbot-sdk@0.18.0` backend adapter.
 * Lazy-boots on first operational call so unconfigured/idle instances incur zero timers or PG pools,
 * and tears down cleanly with `close({ timeoutMs: 10_000 })` on plugin unload.
 */
export function createFxbotInProcessBackend(opts: FxbotInProcessBackendOptions): ThermyBackend {
  const log = opts.onLog ?? (() => undefined);
  let fxPromise: Promise<Fxbot> | null = null;
  let fxInstance: Fxbot | null = null;
  let defaultProfileId: string | null = null;
  let closed = false;

  const subscribers = new Set<{
    ownerPrincipalId: string;
    sessionId?: string;
    fn: (ev: ThermyStreamEvent) => void;
  }>();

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

  const ensureFx = async (): Promise<{ fx: Fxbot; profileId: string }> => {
    if (closed) {
      throw new ThermiteError("INTERNAL", "Thermy backend has been closed.");
    }
    if (fxInstance && defaultProfileId) {
      return { fx: fxInstance, profileId: defaultProfileId };
    }
    if (!fxPromise) {
      const derivedKey = opts.secrets.deriveSubkey
        ? opts.secrets.deriveSubkey("plugin:thermy:fxbot")
        : Buffer.alloc(32, 0x54);
      const llmFetch = createThermyLlmFetch(opts.llmBridge);
      const pluginDirs = resolvePermissionsPluginDir();

      fxPromise = createFxbot({
        databaseUrl: opts.databaseUrl,
        secretKey: derivedKey,
        ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
        backupBeforeMigrate: false,
        watchPluginDirs: false,
        syncRegistry: false,
        releasesUrl: undefined,
        maxConnections: { store: 4, world: 4, plugin: 1 },
        pluginDirs,
        allowPlugin: (name, source) => isAllowedBotPlugin(name, source),
        fetch: llmFetch,
      })
        .then(async (fx) => {
          fxInstance = fx;
          // Bootstrap hygiene: disable local embedder error loop & cap concurrency.
          await fx.settings
            .update({ embedder: "off", turnsAtOnce: 4 })
            .catch((err) => log(`bootstrap settings update failed: ${String(err)}`));

          const profiles = await fx.profiles.list();
          let profile = profiles.find((p) => p.isDefault) ?? profiles[0];
          if (!profile) {
            profile = await fx.profiles.create({
              name: "Thermy",
              instructions:
                "You are Thermy, Thermite's research copilot. Help inspect campaigns, runs, results, and compute safely.",
              effort: "medium",
            });
          }
          defaultProfileId = profile.id;

          // Ensure permissions plugin defaults strictly to "ask" on fresh bootstrap.
          await fx.plugins
            .handle(
              "permissions",
              new Request(`http://local/bots/${encodeURIComponent(profile.id)}`, {
                method: "GET",
              }),
              `/bots/${encodeURIComponent(profile.id)}`,
            )
            .then(async (res) => {
              const body = await parseJsonSafe<{ own?: boolean }>(res, {});
              if (!body.own) {
                await fx.plugins.handle(
                  "permissions",
                  new Request(`http://local/bots/${encodeURIComponent(profile.id)}`, {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ mode: "ask" }),
                  }),
                  `/bots/${encodeURIComponent(profile.id)}`,
                );
              }
            })
            .catch((err) => log(`permissions bootstrap warning: ${String(err)}`));

          return fx;
        })
        .catch((err) => {
          fxPromise = null;
          fxInstance = null;
          defaultProfileId = null;
          throw err;
        });
    }
    const fx = await fxPromise;
    return { fx, profileId: defaultProfileId as string };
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

  return {
    kind: "fxbot",

    async status() {
      try {
        const { fx, profileId } = await ensureFx();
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

    async listSessions(_ownerPrincipalId, q) {
      const { fx, profileId } = await ensureFx();
      const [profile, page] = await Promise.all([
        fx.profiles.get(profileId),
        fx.profiles.sessions(profileId, {
          ...(q?.limit ? { limit: q.limit } : {}),
          ...(q?.before ? { before: q.before } : {}),
        }),
      ]);
      return {
        sessions: page.sessions.map((s) => ({
          id: s.id,
          title: s.title || "Conversation",
          updatedAt: s.last || s.started,
          current: profile.sessionId === s.id,
          turnCount: s.said,
        })),
        next: page.next,
      };
    },

    async getSession(_ownerPrincipalId, sessionId) {
      const { fx, profileId } = await ensureFx();
      const [profile, sess] = await Promise.all([
        fx.profiles.get(profileId),
        fx.profiles.session(profileId, sessionId),
      ]);
      return {
        id: sess.id,
        title: sess.title || "Conversation",
        updatedAt: sess.last || sess.started,
        current: profile.sessionId === sess.id,
        turns: [],
      };
    },

    async newSession(_ownerPrincipalId, input) {
      const { fx, profileId } = await ensureFx();
      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      const res = await fx.send(profileId, { text: "/fresh", messageId });
      const sessionId =
        "sessionId" in res && typeof res.sessionId === "string"
          ? res.sessionId
          : ((await fx.profiles.get(profileId)).sessionId ?? `sess_${randomUUID().slice(0, 12)}`);
      return {
        sessionId,
        title: input?.title?.trim() || "New conversation",
      };
    },

    async send(input) {
      const { fx, profileId } = await ensureFx();
      const messageId = `msg_${randomUUID().slice(0, 12)}`;
      const contextPrefix = input.routeContext
        ? `[Context: path=${input.routeContext.path}${input.routeContext.runId ? ` runId=${input.routeContext.runId}` : ""}${input.routeContext.campaignId ? ` campaignId=${input.routeContext.campaignId}` : ""}]\n`
        : "";
      const fullText = `${contextPrefix}${input.text}`;
      const targetSession =
        input.sessionId ?? (await fx.profiles.get(profileId)).sessionId ?? undefined;
      if (targetSession) {
        opts.doorBridge.bindSessionGrant(targetSession, input.callerGrant);
      }
      const res = await fx.send(
        profileId,
        {
          text: fullText,
          messageId,
          ...(input.files?.length
            ? {
                files: input.files.map((f) => ({
                  name: f.name,
                  type: f.type ?? "application/octet-stream",
                })),
              }
            : {}),
        },
        input.sessionId ? { session: input.sessionId } : undefined,
      );
      const sessionId =
        "sessionId" in res && typeof res.sessionId === "string"
          ? res.sessionId
          : (targetSession ?? messageId);
      opts.doorBridge.bindSessionGrant(sessionId, input.callerGrant);
      emit(input.ownerPrincipalId, sessionId, {
        event: "turn",
        data: { sessionId, messageId, userText: input.shown ?? input.text, done: false },
      });
      return {
        sessionId,
        messageId,
        ...("handled" in res && res.handled ? { handled: true } : {}),
      };
    },

    async stop(_ownerPrincipalId, sessionId) {
      const { fx, profileId } = await ensureFx();
      await fx.profiles.stop(profileId, sessionId);
      return { stopped: true, ...(sessionId ? { sessionId } : {}) };
    },

    async getPermissions() {
      const { fx, profileId } = await ensureFx();
      const [botRes, asksRes, revRes, thinkRes] = await Promise.all([
        handlePermissions(fx, "GET", `/bots/${encodeURIComponent(profileId)}`),
        handlePermissions(fx, "GET", `/asks?bot=${encodeURIComponent(profileId)}`),
        handlePermissions(fx, "GET", "/reviewer"),
        handlePermissions(fx, "GET", "/thinking"),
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

      const asks: ThermyPermissionAsk[] = rawAsks.map((a) => ({
        id: String(a.id),
        sessionId: String(a.session ?? ""),
        tool: String(a.tool),
        ...(a.reason ? { reason: String(a.reason) } : {}),
        input: a.input && typeof a.input === "object" ? a.input : {},
        state: (a.state === "expired" ? "expired" : "open") as ThermyPermissionAsk["state"],
        ...(a.at ? { createdAt: String(a.at) } : {}),
      }));
      const rawRules = Array.isArray(botData.rules) ? botData.rules : [];
      const rules: ThermyPermissionRule[] = rawRules.map((r) => ({
        id: String(r.id),
        tool: String(r.tool),
        ...(r.input ? { input: String(r.input) } : {}),
        addedAt: r.at ? String(r.at) : new Date().toISOString(),
      }));

      return {
        mode: botData.mode ?? "ask",
        ...(reviewer.provider ? { reviewerProvider: reviewer.provider } : {}),
        ...(reviewer.model ? { reviewerModel: reviewer.model } : {}),
        ...(thinking.effort ? { reviewerEffort: thinking.effort } : {}),
        asks,
        rules,
      };
    },

    async resolvePermission({ ownerPrincipalId, callerGrant, askId, answer, note }) {
      const { fx, profileId } = await ensureFx();
      // Ensure the active session carries the intersected caller grant during resumption.
      const profile = await fx.profiles.get(profileId);
      if (profile.sessionId) {
        opts.doorBridge.bindSessionGrant(profile.sessionId, callerGrant);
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
      emit(ownerPrincipalId, profile.sessionId ?? undefined, {
        event: "permission",
        data: { askId, answer },
      });
      return {
        ok: true,
        askId,
        answer,
        ...(body.saved || answer === "always" ? { savedRule: true } : {}),
      };
    },

    async setPermissionMode(input) {
      const { fx, profileId } = await ensureFx();
      if (input.mode) {
        await handlePermissions(fx, "PUT", `/bots/${encodeURIComponent(profileId)}`, {
          mode: input.mode,
        });
      }
      if (input.reviewerProvider !== undefined || input.reviewerModel !== undefined) {
        await handlePermissions(fx, "PUT", "/reviewer", {
          provider: input.reviewerProvider ?? "",
          model: input.reviewerModel ?? "",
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

    async deletePermissionRule(_ownerPrincipalId, ruleId) {
      const { fx } = await ensureFx();
      await handlePermissions(fx, "DELETE", `/rules/${encodeURIComponent(ruleId)}`);
      return { deleted: true, ruleId };
    },

    async syncConfig(_ownerPrincipalId, config: ThermyConfig) {
      const { fx, profileId } = await ensureFx();
      let fxProviderId: string | undefined;
      if (config.providerId) {
        const providers = await fx.providers.list();
        const bridgeUrl = buildThermyProviderBaseUrl(config.providerId);
        const existing = providers.find((p) => p.baseUrl === bridgeUrl);
        if (existing) {
          fxProviderId = existing.id;
        } else {
          // Register a virtual custom provider with ZERO real secrets; llm-bridge intercepts in-memory.
          const created = await fx.providers.add({
            kind: "custom",
            name: `Thermite (${config.providerId})`,
            baseUrl: bridgeUrl,
            apiKey: THERMY_MANAGED_SENTINEL_KEY,
          });
          fxProviderId = created.id;
        }
      }
      await fx.profiles.update(profileId, {
        ...(fxProviderId ? { provider: fxProviderId } : {}),
        ...(config.model !== undefined ? { model: config.model } : {}),
        ...(config.effort !== undefined ? { effort: config.effort } : {}),
        ...(config.instructions !== undefined ? { instructions: config.instructions } : {}),
      });
    },

    async listMemories(_ownerPrincipalId, q) {
      const { fx, profileId } = await ensureFx();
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

    async addMemory(_ownerPrincipalId, text) {
      const { fx, profileId } = await ensureFx();
      const m = await fx.profiles.memories.add(profileId, text);
      return {
        id: m.id,
        text: m.text,
        updatedAt: m.updatedAt || m.createdAt,
        by: m.savedBy === "owner" ? "You" : "Thermy",
      };
    },

    async deleteMemory(_ownerPrincipalId, memoryId) {
      const { fx, profileId } = await ensureFx();
      await fx.profiles.memories.remove(profileId, memoryId);
      return { deleted: true, memoryId };
    },

    async listLibrary(_ownerPrincipalId, q) {
      const { fx, profileId } = await ensureFx();
      const page = await fx.library.list({
        profileId,
        ...(q?.query ? { q: q.query } : {}),
        ...(q?.limit ? { limit: q.limit } : {}),
      });
      return page.items.map(
        (item): ThermyLibraryItem => ({
          id: item.id,
          name: item.name,
          type: item.type,
          sizeBytes: item.size,
          updatedAt: item.savedAt || item.createdAt,
          ...(item.preview ? { previewText: item.preview } : {}),
        }),
      );
    },

    async uploadLibrary(_ownerPrincipalId, _input) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        "Direct standalone Library upload is handled via chat message attachments on fxbot backend.",
      );
    },

    async getLibraryFile(_ownerPrincipalId, id): Promise<ThermyLibraryFile> {
      const { fx } = await ensureFx();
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

    async deleteLibrary(_ownerPrincipalId, itemId) {
      const { fx } = await ensureFx();
      await fx.library.remove(itemId);
      return { deleted: true, itemId };
    },

    async listBotPlugins(): Promise<ThermyBotPluginItem[]> {
      const { fx } = await ensureFx();
      const installed = await fx.plugins.list();
      return installed
        .filter((p) => (p.kind === "package" ? isAllowedBotPlugin(p.name) : true))
        .map(
          (p): ThermyBotPluginItem => ({
            id: p.id,
            name: p.name,
            kind: p.kind === "package" ? "code" : p.kind,
            summary: "description" in p ? String(p.description ?? "") : p.name,
            enabled: p.enabled,
            core: p.name === "permissions" || p.name === "thermite-bridge",
            installed: true,
            allowed: p.kind === "package" ? isAllowedBotPlugin(p.name) : true,
            status: p.status,
          }),
        );
    },

    async setBotPluginEnabled(pluginId, enabled) {
      const { fx } = await ensureFx();
      const list = await fx.plugins.list();
      const target = list.find((p) => p.id === pluginId || p.name === pluginId);
      const slug = target?.name ?? pluginId;
      if (!isAllowedBotPlugin(slug)) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Bot plugin "${slug}" is not on Thermy's first-class plugin allowlist.`,
        );
      }
      if ((slug === "permissions" || slug === "thermite-bridge") && !enabled) {
        throw new ThermiteError(
          "FORBIDDEN",
          `Core Thermy bot plugin "${slug}" cannot be disabled.`,
        );
      }
      if (target?.kind === "mcp" && enabled && target.url) {
        await validateThermyMcpUrl(target.url, {
          ...(opts.llmBridge.resolveHost ? { resolveHost: opts.llmBridge.resolveHost } : {}),
        });
      }
      if (!target) {
        throw new ThermiteError("NOT_FOUND", `Bot plugin "${pluginId}" is not installed.`);
      }
      const updated = await fx.plugins.change(target.id, { enabled });
      return { pluginId: updated.id, enabled: updated.enabled, status: updated.status };
    },

    subscribe(ownerPrincipalId, sessionId, listener, signal) {
      const entry = { ownerPrincipalId, ...(sessionId ? { sessionId } : {}), fn: listener };
      subscribers.add(entry);
      const cleanup = () => {
        subscribers.delete(entry);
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
      subscribers.clear();
      const fx = fxInstance ?? (fxPromise ? await fxPromise.catch(() => null) : null);
      fxInstance = null;
      fxPromise = null;
      defaultProfileId = null;
      if (fx) {
        await fx
          .close({ timeoutMs: closeOpts?.timeoutMs ?? 10_000 })
          .catch((err) => log(`fxbot close error: ${String(err)}`));
      }
    },
  };
}
