import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type DoorExecutor, definePluginAction } from "@thermite/core/api";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import type { ControlState, NeedResolution, NeedState, RunState } from "@thermite/core/machine";
import * as P from "@thermite/core/plugin";
import { getProviderCatalogEntry } from "../../../providers/catalog.ts";
import type { ProviderAuthCoordinator } from "../../../providers/refresh.ts";
import type { ResolveProviderHost } from "../../../providers/ssrf.ts";
import type { ProviderRecord, ProviderStore } from "../../../providers/store.ts";
import type { SecretsStore } from "../../../secrets.ts";
import type { LlmExchangeStore } from "../../../telemetry/llm-store.ts";
import { THERMY_PLUGIN_ACTIONS } from "./actions.ts";
import {
  createStubThermyBackend,
  type ThermyBackend,
  type ThermyConfig,
  type ThermyPermissionMode,
} from "./backend.ts";
import {
  assertNotThermyOrInternalActor,
  createThermyDoorBridge,
  type ThermyDoorBridge,
} from "./door-bridge.ts";
import { createFxbotInProcessBackend } from "./fxbot-backend.ts";

export * from "./actions.ts";
export * from "./backend.ts";
export * from "./door-bridge.ts";
export * from "./fxbot-backend.ts";
export * from "./llm-bridge.ts";

export const THERMY_PLUGIN_MANIFEST: P.PluginManifest = P.parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const INIT_SQL = readFileSync(new URL("../migrations/001_init.sql", import.meta.url), "utf8");
const UI_CLIENT_URL = new URL("../ui/client.mjs", import.meta.url);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const NO_PROVIDER_DEGRADED_REASON =
  "Connect a model provider in Setup › Providers to start chatting.";

/**
 * Shared truthy parser for environment feature flags such as `THERMITE_DISABLE_THERMY`.
 * Accepts `"1"`, `"true"`, and `"yes"` (case-insensitive, trimmed).
 */
export function isEnvTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export type ThermyPluginOptions = Readonly<{
  getState?: () => ControlState;
  getCampaignNames?: () => Promise<ReadonlyMap<string, string>>;
  getDoor?: () => DoorExecutor | null;
  providerStore?: ProviderStore;
  authCoordinator?: ProviderAuthCoordinator;
  llmStore?: LlmExchangeStore;
  getDailySpendUsd?: (dayStartMs: number) => Promise<number>;
  secrets?: SecretsStore;
  thermyDatabaseUrl?: string;
  dataDir?: string;
  backend?: ThermyBackend;
  fetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  now?: () => number;
}>;

export type ThermyProvidedApi = Readonly<{
  manifest: P.PluginManifest;
  backend: ThermyBackend;
  doorBridge: ThermyDoorBridge | null;
}>;

type InboxStateRow = {
  item_id: string;
  owner_principal_id: string;
  unread: boolean;
  starred: boolean;
  archived: boolean;
  session_id: string | null;
};

type ConfigRow = {
  owner_principal_id: string;
  provider_id: string | null;
  model: string | null;
  effort: string;
  instructions: string;
  daily_spend_cap_usd: number | null;
  permission_mode: ThermyPermissionMode;
  reviewer_provider: string | null;
  reviewer_model: string | null;
  reviewer_effort: string | null;
};

export function resolveThermyOwnerPrincipal(
  principalId?: string,
  grant?: { principalKind?: string; capabilities?: readonly string[] } | null,
): string {
  const trimmed = principalId?.trim() ?? "";
  if (!trimmed || trimmed === "owner" || trimmed.startsWith("owner:")) {
    return "owner";
  }
  if (
    trimmed.startsWith("token:") &&
    (grant?.principalKind === "owner_session" ||
      (Array.isArray(grant?.capabilities) && grant.capabilities.includes("*")))
  ) {
    return "owner";
  }
  return trimmed;
}

function needKindLabel(kind: NeedState["kind"]): string {
  switch (kind) {
    case "approval":
      return "Approval";
    case "audit_hold":
      return "Audit hold";
    case "audit_timeout":
      return "Audit timeout";
    case "infra_paused":
      return "Infra paused";
    case "build_loop":
      return "Build loop";
    case "goal_stalled":
      return "Goal stalled";
    case "worker_blocked":
      return "Blocked";
    case "planner_failed":
      return "Planner failed";
    case "research_oscillation":
      return "Oscillation";
    case "research_question_proposal":
      return "Question proposal";
    default:
      return "Notice";
  }
}

export function defaultInboxActions(
  need: NeedState,
): Array<{ resolution: NeedResolution; label: string; primary?: boolean }> {
  switch (need.kind) {
    case "approval":
    case "audit_hold":
    case "audit_timeout":
      return [
        { resolution: "approve", label: "Approve", primary: true },
        { resolution: "decline", label: "Decline" },
      ];
    case "research_question_proposal":
      return [
        { resolution: "approve", label: "Add to research", primary: true },
        { resolution: "dismiss", label: "Dismiss" },
      ];
    case "worker_blocked":
      return need.scope.goalId
        ? [
            { resolution: "resume", label: "Resolve & resume lane", primary: true },
            { resolution: "override", label: "Redirect lane to other goal" },
            { resolution: "dismiss", label: "Dismiss" },
          ]
        : [
            { resolution: "resume", label: "Resolve & resume lane", primary: true },
            { resolution: "dismiss", label: "Dismiss" },
          ];
    case "build_loop":
    case "goal_stalled":
      return [
        { resolution: "resume", label: "Resume lane", primary: true },
        { resolution: "override", label: "Override" },
      ];
    case "infra_paused":
      return [
        { resolution: "resume", label: "Resume run", primary: true },
        { resolution: "dismiss", label: "Dismiss" },
      ];
    default:
      return [{ resolution: "dismiss", label: "Dismiss", primary: true }];
  }
}

function readProviderDefaultModel(provider: ProviderRecord | undefined): string | undefined {
  if (!provider) return undefined;
  const dm = provider.config.defaultModel;
  if (typeof dm === "string" && dm.trim()) return dm.trim();
  const ids = provider.config.modelIds;
  if (Array.isArray(ids)) {
    const first = ids.find((m): m is string => typeof m === "string" && m.trim().length > 0);
    if (first) return first.trim();
  }
  const cat = getProviderCatalogEntry(provider.kind);
  const catFirst = cat?.defaultModels?.[0];
  return typeof catFirst === "string" && catFirst.trim() ? catFirst.trim() : undefined;
}

function resolveRunCampaignName(
  run: RunState | undefined,
  fallbackId: string,
  campaignNames?: ReadonlyMap<string, string>,
): string {
  if (run) {
    const runParsed =
      run.campaignYaml !== undefined ? parseCampaignYaml(run.campaignYaml) : undefined;
    if (run.campaignRevision && run.campaignRevision > 0 && runParsed?.manifest?.name) {
      return runParsed.manifest.name;
    }
    const fromTable = campaignNames?.get(run.campaignId);
    if (fromTable?.trim()) return fromTable.trim();
    if (runParsed?.manifest?.name) return runParsed.manifest.name;
    if (run.campaignId) return run.campaignId;
  }
  return fallbackId;
}

function buildInboxItemsFromState(
  state: ControlState | undefined,
  overlays: ReadonlyMap<string, InboxStateRow>,
  campaignNames?: ReadonlyMap<string, string>,
) {
  if (!state) return [];
  const items: Array<{
    id: string;
    needId: string;
    runId: string;
    campaignName: string;
    kindLabel: string;
    subject: string;
    preview: string;
    body: string;
    evidenceLabel?: string;
    evidenceCode?: string;
    footnote: string;
    createdAt: string;
    unread: boolean;
    starred: boolean;
    archived: boolean;
    status: "open" | "resolved";
    resolvedLabel?: string;
    actions: Array<{ resolution: NeedResolution; label: string; primary?: boolean }>;
    sessionId?: string;
  }> = [];

  for (const need of Object.values(state.needs)) {
    const run = state.runs[need.runId];
    const campaignName = resolveRunCampaignName(run, need.runId, campaignNames);
    const id = need.needId;
    const ov = overlays.get(id);
    const isResolved = need.status !== "open";
    const summary = need.summary || `${needKindLabel(need.kind)} on ${campaignName}`;
    const createdAt = new Date(need.openedAt).toISOString();

    items.push({
      id,
      needId: need.needId,
      runId: need.runId,
      campaignName,
      kindLabel: needKindLabel(need.kind),
      subject: summary,
      preview: summary.slice(0, 140),
      body: summary,
      footnote: `${campaignName} · ${need.runId}`,
      createdAt,
      unread: ov ? Boolean(ov.unread) : !isResolved,
      starred: ov ? Boolean(ov.starred) : false,
      archived: ov ? Boolean(ov.archived) : isResolved,
      status: isResolved ? "resolved" : "open",
      ...(isResolved && need.resolution ? { resolvedLabel: String(need.resolution) } : {}),
      actions: defaultInboxActions(need),
      ...(ov?.session_id ? { sessionId: ov.session_id } : {}),
    });
  }

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items;
}

function buildBriefing(
  state: ControlState | undefined,
  unreadInboxCount: number,
  pendingAsksCount: number,
  nowMs: number,
  campaignNames?: ReadonlyMap<string, string>,
) {
  const runs: RunState[] = state ? Object.values(state.runs) : [];
  const activeRuns = runs.filter(
    (r) =>
      !r.archivedAt &&
      (r.status === "running" ||
        r.status === "bootstrapping" ||
        r.status === "awaiting_confirmation" ||
        r.status === "paused"),
  );
  const openNeeds: NeedState[] = state
    ? Object.values(state.needs).filter((n) => n.status === "open")
    : [];

  const highlights: Array<{
    kind: "run" | "need" | "promotion" | "breaker" | "inbox";
    id: string;
    title: string;
    detail: string;
    href?: string;
  }> = [];

  for (const need of openNeeds.slice(0, 4)) {
    const run = state?.runs[need.runId];
    const campaignName = resolveRunCampaignName(run, need.runId, campaignNames);
    const kind =
      need.kind === "approval" || need.kind === "audit_hold"
        ? "promotion"
        : need.kind === "infra_paused" || need.kind === "build_loop" || need.kind === "goal_stalled"
          ? "breaker"
          : "need";
    highlights.push({
      kind,
      id: need.needId,
      title: need.summary || `${needKindLabel(need.kind)} on ${campaignName}`,
      detail: `${campaignName} · ${needKindLabel(need.kind)}`,
      href: "#/plugins/inbox",
    });
  }
  for (const run of activeRuns.slice(0, 3)) {
    const campaignName = resolveRunCampaignName(run, run.runId, campaignNames);
    highlights.push({
      kind: "run",
      id: run.runId,
      title: campaignName,
      detail: `Status: ${run.status}`,
      href: `#/runs/${encodeURIComponent(run.runId)}`,
    });
  }

  const headline =
    activeRuns.length === 0 && openNeeds.length === 0
      ? "All quiet across your lab."
      : `${activeRuns.length} active ${activeRuns.length === 1 ? "run" : "runs"} · ${openNeeds.length} open ${openNeeds.length === 1 ? "item" : "items"} in Inbox`;

  const summaryParts: string[] = [];
  if (activeRuns.length > 0) {
    summaryParts.push(
      `${activeRuns.length} ${activeRuns.length === 1 ? "campaign is" : "campaigns are"} active.`,
    );
  } else {
    summaryParts.push("No campaigns are currently running.");
  }
  if (openNeeds.length > 0) {
    summaryParts.push(
      `${openNeeds.length} ${openNeeds.length === 1 ? "decision waits" : "decisions wait"} in your Inbox.`,
    );
  }
  if (pendingAsksCount > 0) {
    summaryParts.push(
      `${pendingAsksCount} Thermy permission ${pendingAsksCount === 1 ? "card is" : "cards are"} waiting.`,
    );
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    headline,
    summary: summaryParts.join(" "),
    activeRunsCount: activeRuns.length,
    openNeedsCount: openNeeds.length,
    unreadInboxCount,
    pendingAsksCount,
    highlights,
  };
}

export function createThermyPlugin(opts: ThermyPluginOptions = {}): {
  manifest: P.PluginManifest;
  setup: P.PluginSetup;
} {
  const setup: P.PluginSetup = async (t: P.PluginApi) => {
    const now = opts.now ?? (() => Date.now());
    const sql = t.sql;

    if (sql.unsafe) {
      for (const stmt of INIT_SQL.split(/;\s*\n/)) {
        const trimmed = stmt.trim();
        if (trimmed) await sql.unsafe(trimmed);
      }
    }

    const loadConfigRow = async (ownerPrincipalId: string): Promise<ConfigRow | null> => {
      const [row] = await sql<ConfigRow>`
        SELECT owner_principal_id, provider_id, model, effort, instructions,
               daily_spend_cap_usd, permission_mode, reviewer_provider, reviewer_model, reviewer_effort
        FROM config
        WHERE owner_principal_id = ${ownerPrincipalId}
      `;
      return row ?? null;
    };

    const loadInboxOverlays = async (
      ownerPrincipalId: string,
    ): Promise<Map<string, InboxStateRow>> => {
      const rows = await sql<InboxStateRow>`
        SELECT item_id, owner_principal_id, unread, starred, archived, session_id
        FROM inbox_state
        WHERE owner_principal_id = ${ownerPrincipalId}
      `;
      return new Map(rows.map((r) => [r.item_id, r]));
    };

    type SessionOwnerRow = {
      session_id: string;
      owner_principal_id: string;
      title: string;
      inbox_item_id: string | null;
    };

    const loadSessionOwnerRow = async (sessionId: string): Promise<SessionOwnerRow | null> => {
      const [row] = await sql<SessionOwnerRow>`
        SELECT session_id, owner_principal_id, title, inbox_item_id
        FROM session_owners
        WHERE session_id = ${sessionId}
      `;
      return row ?? null;
    };

    const loadAllSessionOwners = async (): Promise<Map<string, SessionOwnerRow>> => {
      const rows = await sql<SessionOwnerRow>`
        SELECT session_id, owner_principal_id, title, inbox_item_id
        FROM session_owners
      `;
      return new Map(rows.map((r) => [r.session_id, r]));
    };

    const assertSessionAccess = async (
      ownerPrincipalId: string,
      sessionId: string,
    ): Promise<SessionOwnerRow | null> => {
      const row = await loadSessionOwnerRow(sessionId);
      if (row && row.owner_principal_id !== ownerPrincipalId) {
        throw new ThermiteError("NOT_FOUND", `Thermy session "${sessionId}" not found.`);
      }
      return row;
    };

    let doorBridge: ThermyDoorBridge | null = null;
    const ensureDoorBridge = (): ThermyDoorBridge | null => {
      if (doorBridge) return doorBridge;
      const door = opts.getDoor?.();
      if (!door) return null;
      doorBridge = createThermyDoorBridge({ door, now });
      return doorBridge;
    };

    const ownerContext = new AsyncLocalStorage<string>();
    const withOwnerContext = <T>(owner: string, fn: () => T): T => ownerContext.run(owner, fn);

    type ProfileOwnerRow = { profile_id: string; owner_principal_id: string };

    const backend: ThermyBackend =
      opts.backend ??
      (opts.thermyDatabaseUrl && opts.secrets && opts.providerStore
        ? createFxbotInProcessBackend({
            databaseUrl: opts.thermyDatabaseUrl,
            secrets: opts.secrets,
            ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
            llmBridge: {
              providerStore: opts.providerStore,
              ...(opts.authCoordinator ? { authCoordinator: opts.authCoordinator } : {}),
              ...(opts.llmStore ? { llmStore: opts.llmStore } : {}),
              ...(opts.fetch ? { baseFetch: opts.fetch } : {}),
              ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
              getEffort: async () =>
                (await loadConfigRow(ownerContext.getStore() ?? "owner"))?.effort || undefined,
              getDailySpendCapUsd: async () =>
                (await loadConfigRow(ownerContext.getStore() ?? "owner"))?.daily_spend_cap_usd ??
                null,
              ...(opts.getDailySpendUsd ? { getDailySpendUsd: opts.getDailySpendUsd } : {}),
              now,
              onLog: (m) => t.log(m),
            },
            doorBridge:
              ensureDoorBridge() ??
              createThermyDoorBridge({
                door: {
                  listActions: () => [],
                  getAction: () => undefined,
                  registerPluginActions: () => undefined,
                  unregisterPluginActions: () => undefined,
                  execute: async () => {
                    throw new ThermiteError("INTERNAL", "Door executor unavailable.");
                  },
                },
                now,
              }),
            profileOwners: {
              list: async () => {
                const rows = await sql<ProfileOwnerRow>`
                  SELECT profile_id, owner_principal_id FROM profile_owners
                `;
                return rows.map((r) => ({
                  profileId: r.profile_id,
                  ownerPrincipalId: r.owner_principal_id,
                }));
              },
              save: async (profileId, ownerPrincipalId) => {
                await sql`
                  INSERT INTO profile_owners (profile_id, owner_principal_id, updated_at)
                  VALUES (${profileId}, ${ownerPrincipalId}, NOW())
                  ON CONFLICT (owner_principal_id) DO UPDATE SET
                    profile_id = EXCLUDED.profile_id,
                    updated_at = NOW()
                `;
              },
            },
            defaultBotPluginsSeed: {
              load: async () => {
                const [row] = await sql<{ value: string }>`
                  SELECT value FROM meta WHERE key = 'seeded_default_bot_plugins' LIMIT 1
                `;
                if (!row?.value) return [];
                try {
                  const parsed = JSON.parse(row.value);
                  return Array.isArray(parsed)
                    ? parsed.filter((s): s is string => typeof s === "string")
                    : [];
                } catch {
                  return [];
                }
              },
              save: async (slugs) => {
                await sql`
                  INSERT INTO meta (key, value, updated_at)
                  VALUES ('seeded_default_bot_plugins', ${JSON.stringify(slugs)}, NOW())
                  ON CONFLICT (key) DO UPDATE SET
                    value = EXCLUDED.value,
                    updated_at = NOW()
                `;
              },
            },
            onLog: (m) => t.log(m),
            now,
          })
        : createStubThermyBackend({
            now,
            ...(ensureDoorBridge() ? { doorBridge: ensureDoorBridge() as ThermyDoorBridge } : {}),
          }));

    const lastSyncedConfigSig = new Map<string, string>();

    const resolveEffectiveProviderConfig = async (
      owner: string,
      explicit?: ThermyConfig,
    ): Promise<{
      hasEnabledProviders: boolean | null;
      config: ThermyConfig;
      degradedReason?: string;
    }> => {
      const [cfg, providers, workspaceDefaultId] = await Promise.all([
        explicit ? Promise.resolve(null) : loadConfigRow(owner),
        opts.providerStore ? opts.providerStore.listProviders() : Promise.resolve(null),
        opts.providerStore?.getWorkspaceDefaultProviderId
          ? opts.providerStore.getWorkspaceDefaultProviderId().catch(() => null)
          : Promise.resolve(null),
      ]);
      let providerId = explicit?.providerId ?? cfg?.provider_id ?? undefined;
      let model = explicit?.model ?? cfg?.model ?? undefined;
      const effort = explicit?.effort ?? cfg?.effort ?? "medium";
      const instructions = explicit?.instructions ?? cfg?.instructions ?? "";
      const dailySpendCapUsd =
        explicit?.dailySpendCapUsd !== undefined
          ? explicit.dailySpendCapUsd
          : (cfg?.daily_spend_cap_usd ?? null);

      if (providers !== null) {
        const enabledProviders = providers.filter((p) => p.enabled);
        if (enabledProviders.length === 0) {
          return {
            hasEnabledProviders: false,
            degradedReason: NO_PROVIDER_DEGRADED_REASON,
            config: {
              ...(providerId ? { providerId } : {}),
              ...(model ? { model } : {}),
              effort,
              instructions,
              dailySpendCapUsd,
            },
          };
        }
        const chosenProvider =
          (providerId ? enabledProviders.find((p) => p.id === providerId) : undefined) ??
          (workspaceDefaultId
            ? enabledProviders.find((p) => p.id === workspaceDefaultId)
            : undefined) ??
          enabledProviders[0];
        if (chosenProvider) {
          if (!providerId || !enabledProviders.some((p) => p.id === providerId)) {
            providerId = chosenProvider.id;
          }
          if (!model) {
            model = readProviderDefaultModel(chosenProvider);
          }
        }
        return {
          hasEnabledProviders: true,
          config: {
            ...(providerId ? { providerId } : {}),
            ...(model ? { model } : {}),
            effort,
            instructions,
            dailySpendCapUsd,
          },
        };
      }
      return {
        hasEnabledProviders: null,
        config: {
          ...(providerId ? { providerId } : {}),
          ...(model ? { model } : {}),
          effort,
          instructions,
          dailySpendCapUsd,
        },
      };
    };

    const ensureBackendConfigSynced = async (
      owner: string,
      explicit?: ThermyConfig,
    ): Promise<ThermyConfig> => {
      const resolved = await resolveEffectiveProviderConfig(owner, explicit);
      const cfg = resolved.config;
      const shouldSync = Boolean(cfg.providerId || explicit);
      if (shouldSync && resolved.hasEnabledProviders !== false) {
        const sig = JSON.stringify({
          providerId: cfg.providerId ?? null,
          model: cfg.model ?? null,
          effort: cfg.effort ?? null,
          instructions: cfg.instructions ?? null,
        });
        if (explicit || lastSyncedConfigSig.get(owner) !== sig) {
          await withOwnerContext(owner, () => backend.syncConfig(owner, cfg));
          lastSyncedConfigSig.set(owner, sig);
        }
      }
      return cfg;
    };

    // Cleanup returned from PluginSetup is invoked on plugin unload.

    // 1. Bounded public UI asset route
    let cachedUiJs: string | null = null;
    t.route(
      "GET",
      "/ui.js",
      async () => {
        if (cachedUiJs === null) {
          try {
            cachedUiJs = await readFile(UI_CLIENT_URL, "utf8");
          } catch {
            cachedUiJs = "export function activate() {}\n";
          }
        }
        return {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
          body: cachedUiJs,
        };
      },
      { auth: "public" },
    );

    // 2. Bounded live SSE stream route (chat events + permission cards)
    t.route(
      "GET",
      "/stream",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const sessionId = req.query.sessionId?.trim() || undefined;
        const encoder = new TextEncoder();

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const writeEvent = (event: string, data: Record<string, unknown>) => {
              try {
                controller.enqueue(
                  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
                );
              } catch {
                // Stream already closed.
              }
            };

            writeEvent("ready", {
              backend: backend.kind,
              ...(sessionId ? { sessionId } : {}),
              at: new Date(now()).toISOString(),
            });

            const unsub = backend.subscribe(
              ownerPrincipalId,
              sessionId,
              (ev) => writeEvent(ev.event, ev.data as Record<string, unknown>),
              req.signal,
            );

            req.signal.addEventListener(
              "abort",
              () => {
                unsub();
                try {
                  controller.close();
                } catch {
                  // Ignore double close.
                }
              },
              { once: true },
            );
          },
        });

        return {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
          body: stream,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    // 3. Bounded Library binary upload route
    t.route(
      "POST",
      "/library/upload",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
          name?: unknown;
          contentType?: unknown;
          contentBase64?: unknown;
          text?: unknown;
        };
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 255 || name.includes("/") || name.includes("\\")) {
          throw new ThermiteError("VALIDATION_ERROR", "Valid file name is required.");
        }
        const contentType =
          typeof body.contentType === "string" && body.contentType.trim()
            ? body.contentType.trim()
            : typeof body.text === "string"
              ? "text/plain; charset=utf-8"
              : "application/octet-stream";

        let data: Uint8Array;
        if (typeof body.contentBase64 === "string") {
          data = new Uint8Array(Buffer.from(body.contentBase64, "base64"));
        } else if (typeof body.text === "string") {
          data = new TextEncoder().encode(body.text);
        } else {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Library upload requires either contentBase64 or text.",
          );
        }
        if (data.byteLength > MAX_UPLOAD_BYTES) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Library upload exceeds ${MAX_UPLOAD_BYTES} bytes.`,
          );
        }
        const item = await backend.uploadLibrary(ownerPrincipalId, { name, contentType, data });
        return {
          status: 201,
          headers: { "cache-control": "no-store" },
          body: { item },
        };
      },
      { auth: { capability: "thermy:chat" } },
    );

    // 4. Bounded Library file download route
    t.route(
      "GET",
      "/library/:id",
      async (req) => {
        assertNotThermyOrInternalActor({
          ...(req.auth?.principalId ? { principalId: req.auth.principalId } : {}),
          ...(req.grant?.principalKind ? { principalKind: req.grant.principalKind } : {}),
        });
        const ownerPrincipalId = resolveThermyOwnerPrincipal(req.auth?.principalId, req.grant);
        const id = req.params?.id?.trim() ?? "";
        if (!id) throw new ThermiteError("VALIDATION_ERROR", "Library file id is required.");
        const file = await backend.getLibraryFile(ownerPrincipalId, id);
        return {
          status: 200,
          headers: {
            "content-type": file.type,
            "content-disposition": `inline; filename="${file.name.replace(/"/g, "")}"`,
            etag: `"${file.sha256}"`,
            "cache-control": "private, max-age=60",
            "x-content-type-options": "nosniff",
          },
          body: file.data,
        };
      },
      { auth: { capability: "thermy:read" } },
    );

    // Register all 23 explicit thermy.* actions (ZERO wildcard proxies!)
    t.registerActions([
      definePluginAction(THERMY_PLUGIN_ACTIONS.status, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const [bStatus, resolved, perms, overlays] = await Promise.all([
            backend.status(owner),
            resolveEffectiveProviderConfig(owner),
            backend.getPermissions(owner),
            loadInboxOverlays(owner),
          ]);
          const inboxItems = buildInboxItemsFromState(opts.getState?.(), overlays);
          const unreadInboxCount = inboxItems.filter(
            (i) => i.status === "open" && i.unread && !i.archived,
          ).length;
          const pendingAsksCount = perms.asks.filter((a) => a.state === "open").length;

          const ready = resolved.hasEnabledProviders === false ? false : bStatus.ready;
          const degradedReason =
            resolved.hasEnabledProviders === false
              ? resolved.degradedReason
              : bStatus.degradedReason;
          const providerId = resolved.config.providerId;
          const model = resolved.config.model;

          if (ready && providerId) {
            await ensureBackendConfigSynced(owner).catch((err) => {
              t.log(
                `thermy lazy syncConfig warning: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }

          return {
            enabled: true,
            backend: bStatus.backend,
            ready,
            ...(degradedReason ? { degradedReason } : {}),
            ...(model ? { model } : {}),
            ...(providerId ? { providerId } : {}),
            ...(resolved.config.effort ? { effort: resolved.config.effort } : {}),
            permissionMode: perms.mode,
            pendingAsksCount,
            unreadInboxCount,
            ...(bStatus.activeSessionId ? { activeSessionId: bStatus.activeSessionId } : {}),
          };
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.briefing_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const [perms, overlays, campaignNames] = await Promise.all([
          backend.getPermissions(owner),
          loadInboxOverlays(owner),
          opts.getCampaignNames?.().catch(() => undefined),
        ]);
        const inboxItems = buildInboxItemsFromState(opts.getState?.(), overlays, campaignNames);
        const unreadInboxCount = inboxItems.filter(
          (i) => i.status === "open" && i.unread && !i.archived,
        ).length;
        const pendingAsksCount = perms.asks.filter((a) => a.state === "open").length;
        return buildBriefing(
          opts.getState?.(),
          unreadInboxCount,
          pendingAsksCount,
          now(),
          campaignNames,
        );
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.sessions_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const [res, owners] = await Promise.all([
          backend.listSessions(owner, {
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.before !== undefined ? { before: input.before } : {}),
          }),
          loadAllSessionOwners(),
        ]);
        const sessions = res.sessions
          .filter((s) => {
            const row = owners.get(s.id);
            return !row || row.owner_principal_id === owner;
          })
          .map((s) => {
            const row = owners.get(s.id);
            return {
              ...s,
              ...(row?.title && s.title === "Conversation" ? { title: row.title } : {}),
              ...(row?.inbox_item_id && !s.inboxItemId ? { inboxItemId: row.inbox_item_id } : {}),
            };
          });
        return { sessions, next: res.next };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.session_get, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const ownerRow = await assertSessionAccess(owner, input.sessionId);
        const session = await backend.getSession(owner, input.sessionId);
        return {
          session: {
            id: session.id,
            title:
              ownerRow?.title && session.title === "Conversation" ? ownerRow.title : session.title,
            updatedAt: session.updatedAt,
            current: session.current,
            ...(session.inboxItemId || ownerRow?.inbox_item_id
              ? { inboxItemId: session.inboxItemId ?? ownerRow?.inbox_item_id ?? undefined }
              : {}),
            turns: session.turns.map((turn) => ({
              id: turn.id,
              ...(turn.userText !== undefined ? { userText: turn.userText } : {}),
              ...(turn.files ? { files: [...turn.files] } : {}),
              ...(turn.steps ? { steps: turn.steps.map((s) => ({ ...s })) } : {}),
              ...(turn.reply !== undefined ? { reply: turn.reply } : {}),
              done: turn.done,
              ...(turn.error !== undefined ? { error: turn.error } : {}),
              ...(turn.createdAt !== undefined ? { createdAt: turn.createdAt } : {}),
            })),
          },
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.send, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const prevOwnerRow = input.sessionId
            ? await assertSessionAccess(owner, input.sessionId)
            : null;
          await ensureBackendConfigSynced(owner);
          const res = await backend.send({
            ownerPrincipalId: owner,
            callerGrant: ctx.grant,
            text: input.text,
            ...(input.shown !== undefined ? { shown: input.shown } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            ...(input.files !== undefined ? { files: input.files } : {}),
            ...(input.routeContext !== undefined ? { routeContext: input.routeContext } : {}),
          });
          if (input.sessionId && input.sessionId !== res.sessionId) {
            await sql`
              DELETE FROM session_owners
              WHERE session_id = ${input.sessionId} AND owner_principal_id = ${owner}
            `;
          }
          const title = prevOwnerRow?.title || (input.shown ?? input.text).slice(0, 64);
          await sql`
            INSERT INTO session_owners (session_id, owner_principal_id, title, inbox_item_id, updated_at)
            VALUES (${res.sessionId}, ${owner}, ${title}, ${prevOwnerRow?.inbox_item_id ?? null}, NOW())
            ON CONFLICT (session_id) DO UPDATE SET updated_at = NOW()
          `;
          return res;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.stop, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        if (input.sessionId) {
          await assertSessionAccess(owner, input.sessionId);
        }
        return backend.stop(owner, input.sessionId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.new_session, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          await ensureBackendConfigSynced(owner);
          const res = await backend.newSession(owner, {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.inboxItemId !== undefined ? { inboxItemId: input.inboxItemId } : {}),
          });
          await sql`
            INSERT INTO session_owners (session_id, owner_principal_id, title, inbox_item_id, updated_at)
            VALUES (${res.sessionId}, ${owner}, ${res.title}, ${input.inboxItemId ?? null}, NOW())
            ON CONFLICT (session_id) DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()
          `;
          return res;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const snap = await backend.getPermissions(owner);
        return {
          mode: snap.mode,
          ...(snap.reviewerProvider ? { reviewerProvider: snap.reviewerProvider } : {}),
          ...(snap.reviewerModel ? { reviewerModel: snap.reviewerModel } : {}),
          ...(snap.reviewerEffort ? { reviewerEffort: snap.reviewerEffort } : {}),
          asks: [...snap.asks],
          rules: [...snap.rules],
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_resolve, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, () =>
          backend.resolvePermission({
            ownerPrincipalId: owner,
            callerGrant: ctx.grant,
            askId: input.askId,
            answer: input.answer,
            ...(input.note !== undefined ? { note: input.note } : {}),
          }),
        );
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_set_mode, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const updated = await backend.setPermissionMode({
            ownerPrincipalId: owner,
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.reviewerProvider !== undefined
              ? { reviewerProvider: input.reviewerProvider }
              : {}),
            ...(input.reviewerModel !== undefined ? { reviewerModel: input.reviewerModel } : {}),
            ...(input.reviewerEffort !== undefined ? { reviewerEffort: input.reviewerEffort } : {}),
          });
          await sql`
            INSERT INTO config (owner_principal_id, permission_mode, reviewer_provider, reviewer_model, reviewer_effort, updated_at)
            VALUES (${owner}, ${updated.mode}, ${updated.reviewerProvider ?? null}, ${updated.reviewerModel ?? null}, ${updated.reviewerEffort ?? null}, NOW())
            ON CONFLICT (owner_principal_id) DO UPDATE SET
              permission_mode = EXCLUDED.permission_mode,
              reviewer_provider = EXCLUDED.reviewer_provider,
              reviewer_model = EXCLUDED.reviewer_model,
              reviewer_effort = EXCLUDED.reviewer_effort,
              updated_at = NOW()
          `;
          return updated;
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.permissions_rule_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deletePermissionRule(owner, input.ruleId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.config_get, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const row = await loadConfigRow(owner);
        if (!row) {
          return { effort: "medium", instructions: "", dailySpendCapUsd: null };
        }
        return {
          ...(row.provider_id ? { providerId: row.provider_id } : {}),
          ...(row.model ? { model: row.model } : {}),
          effort: row.effort,
          instructions: row.instructions,
          dailySpendCapUsd: row.daily_spend_cap_usd,
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.config_update, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          const existing = await loadConfigRow(owner);
          const draft: ThermyConfig = {
            ...(input.providerId !== undefined
              ? { providerId: input.providerId }
              : existing?.provider_id
                ? { providerId: existing.provider_id }
                : {}),
            ...(input.model !== undefined
              ? { model: input.model }
              : existing?.model
                ? { model: existing.model }
                : {}),
            effort: input.effort ?? existing?.effort ?? "medium",
            instructions: input.instructions ?? existing?.instructions ?? "",
            dailySpendCapUsd:
              input.dailySpendCapUsd !== undefined
                ? input.dailySpendCapUsd
                : (existing?.daily_spend_cap_usd ?? null),
          };
          lastSyncedConfigSig.delete(owner);
          const resolved = await resolveEffectiveProviderConfig(owner, draft);
          const next = resolved.config;
          await sql`
            INSERT INTO config (owner_principal_id, provider_id, model, effort, instructions, daily_spend_cap_usd, updated_at)
            VALUES (${owner}, ${next.providerId ?? null}, ${next.model ?? null}, ${next.effort ?? "medium"}, ${next.instructions ?? ""}, ${next.dailySpendCapUsd ?? null}, NOW())
            ON CONFLICT (owner_principal_id) DO UPDATE SET
              provider_id = EXCLUDED.provider_id,
              model = EXCLUDED.model,
              effort = EXCLUDED.effort,
              instructions = EXCLUDED.instructions,
              daily_spend_cap_usd = EXCLUDED.daily_spend_cap_usd,
              updated_at = NOW()
          `;
          await ensureBackendConfigSynced(owner, next);
          return {
            ...(next.providerId ? { providerId: next.providerId } : {}),
            ...(next.model ? { model: next.model } : {}),
            ...(next.effort ? { effort: next.effort } : {}),
            ...(next.instructions !== undefined ? { instructions: next.instructions } : {}),
            dailySpendCapUsd: next.dailySpendCapUsd ?? null,
          };
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const [overlays, campaignNames] = await Promise.all([
          loadInboxOverlays(owner),
          opts.getCampaignNames?.().catch(() => undefined),
        ]);
        const allItems = buildInboxItemsFromState(opts.getState?.(), overlays, campaignNames);
        const unreadCount = allItems.filter(
          (i) => i.status === "open" && i.unread && !i.archived,
        ).length;

        const filter = input.filter ?? "inbox";
        const query = input.query?.trim().toLowerCase() ?? "";
        const limit = input.limit ?? 100;

        const filtered = allItems
          .filter((item) => {
            if (filter === "inbox") return item.status === "open" && !item.archived;
            if (filter === "starred") return item.starred;
            if (filter === "done") return item.archived || item.status === "resolved";
            return true;
          })
          .filter(
            (item) =>
              !query ||
              item.subject.toLowerCase().includes(query) ||
              item.campaignName.toLowerCase().includes(query) ||
              item.body.toLowerCase().includes(query),
          )
          .slice(0, limit);

        return {
          items: filtered,
          unreadCount,
          totalCount: allItems.length,
        };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_update, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const overlays = await loadInboxOverlays(owner);
        for (const itemId of input.ids) {
          const prev = overlays.get(itemId);
          const unread = input.unread ?? prev?.unread ?? true;
          const starred = input.starred ?? prev?.starred ?? false;
          const archived = input.archived ?? prev?.archived ?? false;
          await sql`
            INSERT INTO inbox_state (item_id, owner_principal_id, unread, starred, archived, session_id, updated_at)
            VALUES (${itemId}, ${owner}, ${unread}, ${starred}, ${archived}, ${prev?.session_id ?? null}, NOW())
            ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
              unread = EXCLUDED.unread,
              starred = EXCLUDED.starred,
              archived = EXCLUDED.archived,
              updated_at = NOW()
          `;
        }
        return { updated: input.ids.length, ids: [...input.ids] };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.inbox_reply, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return withOwnerContext(owner, async () => {
          await ensureBackendConfigSynced(owner);
          const overlays = await loadInboxOverlays(owner);
          const prev = overlays.get(input.itemId);
          let sessionId = prev?.session_id ?? undefined;
          if (!sessionId) {
            const created = await backend.newSession(owner, {
              title: `Inbox: ${input.itemId}`,
              inboxItemId: input.itemId,
            });
            sessionId = created.sessionId;
          }
          const sent = await backend.send({
            ownerPrincipalId: owner,
            callerGrant: ctx.grant,
            sessionId,
            text: input.text,
            shown: input.text,
          });
          if (sessionId && sessionId !== sent.sessionId) {
            await sql`
              DELETE FROM session_owners
              WHERE session_id = ${sessionId} AND owner_principal_id = ${owner}
            `;
          }
          await sql`
            INSERT INTO session_owners (session_id, owner_principal_id, title, inbox_item_id, updated_at)
            VALUES (${sent.sessionId}, ${owner}, ${`Inbox: ${input.itemId}`}, ${input.itemId}, NOW())
            ON CONFLICT (session_id) DO UPDATE SET inbox_item_id = EXCLUDED.inbox_item_id, updated_at = NOW()
          `;
          await sql`
            INSERT INTO inbox_state (item_id, owner_principal_id, unread, starred, archived, session_id, updated_at)
            VALUES (${input.itemId}, ${owner}, FALSE, ${prev?.starred ?? false}, ${prev?.archived ?? false}, ${sent.sessionId}, NOW())
            ON CONFLICT (owner_principal_id, item_id) DO UPDATE SET
              unread = FALSE,
              session_id = EXCLUDED.session_id,
              updated_at = NOW()
          `;
          return {
            itemId: input.itemId,
            sessionId: sent.sessionId,
            messageId: sent.messageId,
          };
        });
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const memories = await backend.listMemories(owner, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        return { memories };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_add, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const memory = await backend.addMemory(owner, input.text);
        return { memory };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.memories_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deleteMemory(owner, input.memoryId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.library_list, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        const items = await backend.listLibrary(owner, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        return { items };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.library_delete, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const owner = resolveThermyOwnerPrincipal(ctx.actor.principalId, ctx.grant);
        return backend.deleteLibrary(owner, input.itemId);
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.bot_plugins_list, async (_input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        const plugins = await backend.listBotPlugins();
        return { plugins };
      }),

      definePluginAction(THERMY_PLUGIN_ACTIONS.bot_plugins_set_enabled, async (input, ctx) => {
        assertNotThermyOrInternalActor(ctx.actor);
        return backend.setBotPluginEnabled(input.pluginId, input.enabled);
      }),
    ]);

    const provided: ThermyProvidedApi = {
      manifest: THERMY_PLUGIN_MANIFEST,
      backend,
      doorBridge: ensureDoorBridge(),
    };
    t.provide(provided);

    return async () => {
      await backend.close({ timeoutMs: 10_000 }).catch((err) => {
        t.log(`thermy close warning: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
  };

  return { manifest: THERMY_PLUGIN_MANIFEST, setup };
}

export default createThermyPlugin;
