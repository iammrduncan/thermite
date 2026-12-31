import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { type ProviderAuthStatus, THERMITE_VERSION } from "@thermite/core";
import * as Api from "@thermite/core/api";
import { assertSubjectToken } from "@thermite/core/bus";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { matchGitCredential, validateSafeRepoUrl } from "@thermite/core/git";
import type {
  AuthProvider,
  AuthResolveRequest,
  PluginEndpointAuth,
  PluginHost,
  PluginSql,
  RouteAuthMeta,
} from "@thermite/core/plugin";
import {
  type Capability,
  checkPolicyAccess,
  evaluatePolicy,
  isInternalPrincipal,
  type PolicyGrant,
} from "@thermite/core/policy";
import type { PricingSettings } from "@thermite/core/providers";
import {
  type LogEntry,
  type ObservabilitySettings,
  parseExcludeSpec,
  parseLogQuery,
} from "@thermite/core/telemetry";
import { z } from "zod";
import * as A from "../auth/index.ts";
import type { ControlBus, LiveMessage, SubscriptionHandle } from "../bus/index.ts";
import type { RunLiveBuffer } from "../engine/live-buffer.ts";
import {
  assertSafeLocalGitPath,
  type GitAuthContext,
  type GitCredentialStore,
  testGitConnection,
} from "../git/index.ts";
import type { JobTokenStore } from "../git-http.ts";
import type { ProviderModelCache } from "../providers/cache.ts";
import * as Prov from "../providers/index.ts";
import {
  assertSafeProviderUrl,
  defaultResolveProviderHost,
  type ResolveProviderHost,
  verifySafeProviderHost,
} from "../providers/ssrf.ts";
import type { AttemptArtifactStore, ControlRecord } from "../record/index.ts";
import {
  handleExplorerExport,
  type LlmExchangeStore,
  type LogIngestWriter,
  type TelemetryQueryStore,
} from "../telemetry/index.ts";
import { handleMcpRpc, rpcError, stripLegacyActionInput } from "./mcp.ts";
import * as Ptl from "./portal.ts";

const MAX_BODY = 2 * 1024 * 1024;
const MAX_JUPYTER_BODY = 10 * 1024 * 1024;
const MAX_THERMY_UPLOAD_BODY = 8 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1024;
export const SSE_BACKPRESSURE_DROP_BYTES = 256 * 1024;
export const SSE_BACKPRESSURE_CLOSE_BYTES = 1024 * 1024;
const PRECOMPRESSED_PATH_EXT_RE = /\.(?:woff2|webp|png|jpe?g|gif|gz|br|zip)$/i;
const MCP_ERR: Record<string, number> = {
  VALIDATION_ERROR: -32700,
  FORBIDDEN: -32003,
  UNAUTHORIZED: -32001,
};
const SPA_STATIC = new Set(
  "/onboarding /home /compute /knowledge /campaigns /explorer /setup /profile".split(" "),
);
const START_SIGNIN_SCHEMA = z.object({
  kind: z.string().trim().min(1),
  providerId: z.string().trim().min(1).max(64).optional(),
  way: z.enum(["device", "redirect", "paste"]).optional(),
  name: z.string().max(200).optional(),
  callbackOrigin: z.string().max(512).optional(),
});
const FINISH_SIGNIN_SCHEMA = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(16 * 1024),
});
const SIGNIN_CALLBACK_OK_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connected to Thermite</title>
  </head>
  <body>
    <main>
      <h1>Connected to Thermite — you can close this tab.</h1>
      <p>Return to Thermite to continue.</p>
    </main>
  </body>
</html>`;
const SIGNIN_CALLBACK_ERR_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign-in did not finish — Thermite</title>
  </head>
  <body>
    <main>
      <h1>Sign-in could not be completed.</h1>
      <p>Return to Thermite and start the sign-in again, or close this tab.</p>
    </main>
  </body>
</html>`;
const TEST_PROVIDER_SCHEMA = z.object({
  providerId: z.string().optional(),
  kind: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  accessToken: z.string().optional(),
});
const UPDATE_PROVIDER_ENDPOINT_SCHEMA = z.object({
  baseUrl: z.string().max(2048),
});
const UPDATE_PROVIDER_CREDENTIALS_SCHEMA = z
  .object({
    apiKey: z.string().trim().min(1).max(16_384).optional(),
    serviceAccount: z
      .string()
      .trim()
      .min(1)
      .max(64 * 1024)
      .optional(),
  })
  .strict()
  .refine((v) => Boolean(v.apiKey || v.serviceAccount), "Provide either apiKey or serviceAccount.");
const UPDATE_OWNER_PROFILE_SCHEMA = z.object({
  username: z.string().optional(),
  displayName: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
});
const CHANGE_OWNER_PASSWORD_SCHEMA = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
});
type S = string;
type Obj = Record<S, unknown>;
type StrMap = Record<S, S>;
export type TestProviderInput = Readonly<{
  providerId?: S;
  kind: S;
  baseUrl?: S;
  apiKey?: S;
  accessToken?: S;
}>;
export type TestProviderResult = Readonly<{
  ok: boolean;
  latencyMs: number;
  models?: readonly Prov.ProviderModelInfo[];
  error?: S;
  refreshed?: boolean;
  authStatus?: ProviderAuthStatus;
}>;
export type { ResolveProviderHost };
export type RestNonActionBucket =
  "owner_session_credential" | "auth_session" | "transport" | "static_ui" | "meta" | "plugin_mount";
export type RestNonActionEntry = Readonly<{
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";
  path: S;
  bucket: RestNonActionBucket;
  reason: S;
}>;
export const REST_NON_ACTION_ALLOWLIST: readonly RestNonActionEntry[] = [
  { method: "GET", path: "/", bucket: "static_ui", reason: "Web app SPA HTML shell." },
  { method: "GET", path: "/index.html", bucket: "static_ui", reason: "Web app SPA HTML shell." },
  { method: "GET", path: "/:spaRoute", bucket: "static_ui", reason: "SPA deep-link redirect." },
  { method: "GET", path: "/docs", bucket: "static_ui", reason: "API Portal HTML shell." },
  { method: "GET", path: "/docs/", bucket: "static_ui", reason: "API Portal HTML shell." },
  { method: "GET", path: "/docs/favicon.svg", bucket: "static_ui", reason: "API Portal favicon." },
  { method: "GET", path: "/favicon.svg", bucket: "static_ui", reason: "Web app favicon." },
  { method: "GET", path: "/docs/assets/*", bucket: "static_ui", reason: "Portal static assets." },
  {
    method: "GET",
    path: "/docs/screenshots/:name",
    bucket: "static_ui",
    reason: "Portal documentation screenshots.",
  },
  { method: "GET", path: "/assets/*", bucket: "static_ui", reason: "Web app static assets." },
  { method: "GET", path: "/v1/openapi.json", bucket: "meta", reason: "Generated OpenAPI spec." },
  { method: "GET", path: "/v1/catalog.json", bucket: "meta", reason: "Generated API catalog." },
  {
    method: "GET",
    path: "/v1/dev/demo-tokens",
    bucket: "meta",
    reason: "Optional dev demo tokens.",
  },
  {
    method: "GET",
    path: "/v1/health",
    bucket: "transport",
    reason: "Unauthenticated liveness probe.",
  },
  {
    method: "GET",
    path: "/v1/auth/status",
    bucket: "auth_session",
    reason: "Session bootstrap probe.",
  },
  {
    method: "POST",
    path: "/v1/auth/bootstrap",
    bucket: "auth_session",
    reason: "One-time owner setup cookie.",
  },
  {
    method: "POST",
    path: "/v1/auth/login",
    bucket: "auth_session",
    reason: "Browser cookie login.",
  },
  {
    method: "POST",
    path: "/v1/auth/logout",
    bucket: "auth_session",
    reason: "Browser cookie logout.",
  },
  {
    method: "GET",
    path: "/v1/auth/me",
    bucket: "auth_session",
    reason: "Caller auth introspection.",
  },
  {
    method: "GET",
    path: "/v1/auth/profile",
    bucket: "owner_session_credential",
    reason: "Owner account profile read.",
  },
  {
    method: "PATCH",
    path: "/v1/auth/profile",
    bucket: "owner_session_credential",
    reason: "Owner account profile mutation.",
  },
  {
    method: "POST",
    path: "/v1/auth/password",
    bucket: "owner_session_credential",
    reason: "Owner password rotation.",
  },
  {
    method: "POST",
    path: "/v1/providers",
    bucket: "owner_session_credential",
    reason: "Seal provider credentials.",
  },
  {
    method: "POST",
    path: "/v1/providers/signin/start",
    bucket: "owner_session_credential",
    reason: "Start OAuth/device sign-in.",
  },
  {
    method: "GET",
    path: "/v1/providers/signin/callback",
    bucket: "transport",
    reason: "OAuth PKCE browser redirect callback.",
  },
  {
    method: "GET",
    path: "/v1/providers/signin/:id",
    bucket: "owner_session_credential",
    reason: "Poll OAuth/device sign-in.",
  },
  {
    method: "POST",
    path: "/v1/providers/signin/:id/finish",
    bucket: "owner_session_credential",
    reason: "Exchange pasted OAuth code.",
  },
  {
    method: "DELETE",
    path: "/v1/providers/signin/:id",
    bucket: "owner_session_credential",
    reason: "Cancel OAuth/device sign-in.",
  },
  {
    method: "POST",
    path: "/v1/providers/test",
    bucket: "owner_session_credential",
    reason: "Probe provider credentials.",
  },
  {
    method: "PATCH",
    path: "/v1/providers/:providerId/endpoint",
    bucket: "owner_session_credential",
    reason: "Update sealed provider base URL.",
  },
  {
    method: "PATCH",
    path: "/v1/providers/:providerId/credentials",
    bucket: "owner_session_credential",
    reason: "Rotate sealed provider credentials in place.",
  },
  {
    method: "DELETE",
    path: "/v1/providers/:providerId",
    bucket: "owner_session_credential",
    reason: "Delete provider and sealed secret.",
  },
  {
    method: "GET",
    path: "/v1/git/credentials",
    bucket: "owner_session_credential",
    reason: "List non-secret Git credential metadata.",
  },
  {
    method: "POST",
    path: "/v1/git/credentials",
    bucket: "owner_session_credential",
    reason: "Create sealed Git credential or Ed25519 deploy key.",
  },
  {
    method: "PATCH",
    path: "/v1/git/credentials/:credentialId",
    bucket: "owner_session_credential",
    reason: "Update Git credential metadata or rotate sealed secret.",
  },
  {
    method: "DELETE",
    path: "/v1/git/credentials/:credentialId",
    bucket: "owner_session_credential",
    reason: "Delete Git credential and sealed secret.",
  },
  {
    method: "POST",
    path: "/v1/git/credentials/test",
    bucket: "owner_session_credential",
    reason: "Probe Git repository connectivity with host-matched credentials.",
  },
  {
    method: "GET",
    path: "/v1/runs/:runId/live",
    bucket: "transport",
    reason: "Long-lived SSE stream.",
  },
  {
    method: "GET",
    path: "/v1/logs/live",
    bucket: "transport",
    reason: "Long-lived unified log/event/LLM SSE live tail.",
  },
  {
    method: "POST",
    path: "/v1/explorer/export",
    bucket: "transport",
    reason: "Streaming Plane 2 Explorer JSONL/CSV log export.",
  },
  {
    method: "POST",
    path: "/v1/machines/preflight",
    bucket: "transport",
    reason: "Pre-enrollment join-token check.",
  },
  {
    method: "PUT",
    path: "/v1/jobs/:jobId/artifacts/:name",
    bucket: "transport",
    reason: "Scoped job-token bounded artifact upload from judge runners.",
  },
  { method: "POST", path: "/mcp", bucket: "transport", reason: "JSON-RPC 2.0 MCP transport." },
  {
    method: "*",
    path: "/v1/plugins/*",
    bucket: "plugin_mount",
    reason: "Auth-annotated plugin HTTP routes.",
  },
] as const;
export const REST_AD_HOC_ALLOWLIST = REST_NON_ACTION_ALLOWLIST;
type O1 = {
  door: Api.DoorExecutor;
  sql: PluginSql;
  bus?: ControlBus;
  pluginHost?: PluginHost;
};
type O2 = {
  natsUrl: S;
  wsFallbackUrl: S;
  busCaPem?: S;
  noAuthLoopback?: boolean;
  now?: () => number;
  devDemoTokens?: () => Obj;
  portalDistDir?: S;
  portalScreenshotsDir?: S;
  providerStore?: Prov.ProviderStore;
  providerModelCache?: ProviderModelCache;
  providerAuthCoordinator?: Prov.ProviderAuthCoordinator;
  gitCredentialStore?: GitCredentialStore;
  dataDir?: S;
  allowLoopbackGit?: boolean;
  resolveGitHost?: ResolveProviderHost;
  record?: ControlRecord;
  attemptArtifacts?: AttemptArtifactStore;
  jobTokens?: JobTokenStore;
  logIngestWriter?: LogIngestWriter;
  llmExchangeStore?: LlmExchangeStore;
  telemetryStore?: TelemetryQueryStore;
  getObservabilitySettings?: () => ObservabilitySettings;
  getPricingSettings?: () => PricingSettings;
  exportMaxBytes?: number;
  subscribeLiveDomainEvents?: (listener: (entry: LogEntry) => void) => () => void;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  liveBuffer?: RunLiveBuffer;
};
export type RestHandlerOptions = Readonly<O1 & O2>;
const str = String;
const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const isSpaRoute = (p: S) => SPA_STATIC.has(p) || /^\/(?:runs|plugins)\/[^/]+$/.test(p);

async function defaultTestProvider(
  input: TestProviderInput,
  store?: Prov.ProviderStore,
  resolveHost: ResolveProviderHost = defaultResolveProviderHost,
  authCoordinator?: Prov.ProviderAuthCoordinator,
  modelCache?: ProviderModelCache,
  oauthFetch?: typeof fetch,
): Promise<TestProviderResult> {
  const saved = input.providerId && store ? await store.getProvider(input.providerId) : null;
  if (input.providerId && store && !saved)
    throw new ThermiteError("NOT_FOUND", `Provider "${input.providerId}" not found.`);
  const kind = input.kind || saved?.kind || "";
  const entry = Prov.getProviderCatalogEntry(kind);
  if (!entry) throw new ThermiteError("VALIDATION_ERROR", `Unknown provider kind "${kind}".`);
  const [authKind, apiShape] = [
    saved?.authKind ?? entry.authKind,
    saved?.apiShape ?? entry.apiShape,
  ];
  const allowLan = authKind === "local_http";
  const usingStored = Boolean(input.providerId && !input.apiKey && !input.accessToken && store);
  const expectedUrl = usingStored
    ? assertSafeProviderUrl(saved?.baseUrl ?? entry.baseUrl ?? "", allowLan)
    : undefined;
  let baseUrl: S;
  if (usingStored && expectedUrl !== undefined) {
    if (input.baseUrl) {
      const reqUrl = assertSafeProviderUrl(input.baseUrl, allowLan);
      if (reqUrl !== expectedUrl)
        throw new ThermiteError(
          "VALIDATION_ERROR",
          "Cannot override baseUrl when testing with stored credentials.",
        );
    }
    baseUrl = expectedUrl;
  } else {
    baseUrl = assertSafeProviderUrl(
      input.baseUrl ?? saved?.baseUrl ?? entry.baseUrl ?? "",
      allowLan,
    );
  }
  let { apiKey, accessToken } = input;
  let accountId: S | undefined;
  let creds: Prov.ProviderCredentials | undefined;
  let refreshed = false;
  const currentAuthStatus = async (): Promise<ProviderAuthStatus | undefined> => {
    if (!usingStored || !saved || !authCoordinator || !store) return undefined;
    const latest = (await store.getProvider(saved.id)) ?? saved;
    return (await authCoordinator.summarizeAuth(latest)).authStatus;
  };
  if (usingStored && saved && store) {
    if (authCoordinator) {
      try {
        const fresh = await authCoordinator.resolveFreshCredentials(saved, {
          ...(oauthFetch ? { fetch: oauthFetch } : {}),
        });
        creds = fresh.creds;
        refreshed = fresh.refreshed;
      } catch (err) {
        const authStatus = await currentAuthStatus();
        return {
          ok: false,
          latencyMs: 0,
          error: Prov.sanitizeProviderWarning(err, creds),
          ...(authStatus ? { authStatus } : {}),
        };
      }
    } else {
      creds = await store.resolveCredentials(saved.id);
    }
    [apiKey, accessToken, accountId] = [creds.apiKey, creds.accessToken, creds.accountId];
  }
  if (authKind === "api_key" && !apiKey && !accessToken)
    return { ok: false, latencyMs: 0, error: "API key is required to test this provider." };
  const dnsCheck = await verifySafeProviderHost(baseUrl, resolveHost);
  if (!dnsCheck.ok) return { ok: false, latencyMs: 0, error: dnsCheck.error };
  const headers = usingStored ? saved?.headers : undefined;
  const runCheck = (ak?: S, tok?: S, acct?: S) =>
    Prov.testProviderConnection(
      {
        kind: entry.id,
        authKind,
        apiShape,
        baseUrl,
        headers,
        apiKey: ak,
        accessToken: tok,
        accountId: acct,
      },
      { timeoutMs: 3_000, resolveHost },
    );
  let probe = await runCheck(apiKey, accessToken, accountId);
  if (
    !probe.ok &&
    probe.status === 401 &&
    usingStored &&
    saved &&
    authCoordinator &&
    creds &&
    authCoordinator.canRefresh(saved, creds)
  ) {
    try {
      const retried = await authCoordinator.resolveFreshCredentials(saved, {
        forceRefresh: true,
        failedAccessToken: creds.accessToken,
        ...(oauthFetch ? { fetch: oauthFetch } : {}),
      });
      creds = retried.creds;
      refreshed = true;
      probe = await runCheck(creds.apiKey, creds.accessToken, creds.accountId);
    } catch (err) {
      const authStatus = await currentAuthStatus();
      return {
        ok: false,
        latencyMs: probe.latencyMs,
        error: Prov.sanitizeProviderWarning(err, creds),
        ...(authStatus ? { authStatus } : {}),
      };
    }
  }
  if (usingStored && saved && authCoordinator) {
    if (probe.ok) {
      await authCoordinator.recordSuccess(saved.id);
      if (refreshed) modelCache?.invalidate(saved.id);
    } else if (probe.status === 401 || probe.status === 403) {
      const authErr = new ThermiteError("UNAUTHORIZED", probe.error ?? `HTTP ${probe.status}`, {
        status: probe.status,
      });
      await authCoordinator.recordFailure(saved.id, authErr, creds);
      modelCache?.invalidate(saved.id);
    }
  }
  const authStatus = await currentAuthStatus();
  return probe.ok
    ? {
        ok: true,
        latencyMs: probe.latencyMs,
        models: probe.models,
        ...(refreshed ? { refreshed: true } : {}),
        ...(authStatus ? { authStatus } : {}),
      }
    : {
        ok: false,
        latencyMs: probe.latencyMs,
        error: probe.status ? `HTTP ${probe.status}` : (probe.error ?? "Connection failed."),
        ...(authStatus ? { authStatus } : {}),
      };
}

export type PreparedLiveFrame = Readonly<{
  frame: S;
  seq: number | null;
  noisy: boolean;
}>;

export type RunLiveHubClient = Readonly<{
  sendFrame: (prepared: PreparedLiveFrame) => void;
}>;

export type RunLiveHub = Readonly<{
  attach(runId: S, client: RunLiveHubClient): Promise<() => void>;
  subscriberCount(runId: S): number;
  activeRunCount(): number;
  close(): void;
}>;

function isNoisyLivePayload(subject: S, data: unknown): boolean {
  if (subject.endsWith(".live.job")) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return true;
    const evType = typeof (data as Obj).type === "string" ? String((data as Obj).type) : "";
    return !evType.includes(".");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const t = (data as Obj).type;
  return t === "text_delta" || t === "reasoning_delta";
}

function prepareLiveFrame(m: LiveMessage): PreparedLiveFrame {
  let seq: number | null = null;
  if (m.data && typeof m.data === "object" && !Array.isArray(m.data)) {
    const rawSeq = (m.data as Obj).liveSeq;
    if (typeof rawSeq === "number" && Number.isFinite(rawSeq)) {
      seq = rawSeq;
    }
  }
  const payload = JSON.stringify({ subject: m.subject, data: m.data, at: m.at });
  const frame =
    seq !== null
      ? `id: ${seq}\nevent: live\ndata: ${payload}\n\n`
      : `event: live\ndata: ${payload}\n\n`;
  return { frame, seq, noisy: isNoisyLivePayload(m.subject, m.data) };
}

/**
 * Ref-counted per-run SSE broadcast hub sharing one `ControlBus.subscribeLive` subscription
 * and one `JSON.stringify` serialization across all SSE readers attached to a run.
 */
export function createRunLiveHub(bus?: ControlBus): RunLiveHub {
  type Room = {
    clients: Set<RunLiveHubClient>;
    sub: SubscriptionHandle | null;
    subPromise: Promise<void> | null;
  };
  const rooms = new Map<S, Room>();

  return {
    async attach(runId, client) {
      let room = rooms.get(runId);
      if (!room) {
        room = { clients: new Set(), sub: null, subPromise: null };
        rooms.set(runId, room);
      }
      room.clients.add(client);

      let detached = false;
      const detach = () => {
        if (detached) return;
        detached = true;
        room.clients.delete(client);
        if (room.clients.size === 0 && rooms.get(runId) === room) {
          rooms.delete(runId);
          room.sub?.unsubscribe();
          room.sub = null;
        }
      };

      if (bus && !room.sub && !room.subPromise) {
        const targetRoom = room;
        targetRoom.subPromise = bus
          .subscribeLive(`t.run.${runId}.live.*`, (m) => {
            if (targetRoom.clients.size === 0) return;
            const prepared = prepareLiveFrame(m);
            for (const c of [...targetRoom.clients]) {
              c.sendFrame(prepared);
            }
          })
          .then((sub) => {
            if (targetRoom.clients.size === 0 || rooms.get(runId) !== targetRoom) {
              sub.unsubscribe();
              return;
            }
            targetRoom.sub = sub;
          })
          .catch((err) => {
            if (rooms.get(runId) === targetRoom) {
              rooms.delete(runId);
            }
            throw err;
          });
      }

      if (room.subPromise) {
        try {
          await room.subPromise;
        } catch (err) {
          detach();
          throw err;
        }
      }
      return detach;
    },

    subscriberCount(runId) {
      return rooms.get(runId)?.clients.size ?? 0;
    },

    activeRunCount() {
      return rooms.size;
    },

    close() {
      for (const room of rooms.values()) {
        room.clients.clear();
        room.sub?.unsubscribe();
        room.sub = null;
      }
      rooms.clear();
    },
  };
}

type SseWriter = Readonly<{
  write: (
    chunk: S,
    opts?: Readonly<{
      droppable?: boolean;
      suppressResync?: boolean;
      resyncPayload?: () => Obj;
    }>,
  ) => boolean;
  dispose: () => void;
}>;

function createSseWriter(
  res: ServerResponse,
  onOverflowClose: () => void,
  limits?: Readonly<{ dropBytes?: number; closeBytes?: number }>,
): SseWriter {
  const dropBytes = limits?.dropBytes ?? SSE_BACKPRESSURE_DROP_BYTES;
  const closeBytes = limits?.closeBytes ?? SSE_BACKPRESSURE_CLOSE_BYTES;
  let closed = false;
  let waitingDrain = false;
  let needsResync = false;
  let droppedCount = 0;
  let pendingResyncPayload: (() => Obj) | undefined;
  let drainListener: (() => void) | null = null;

  const detachDrain = () => {
    if (drainListener) {
      res.off("drain", drainListener);
      drainListener = null;
    }
    waitingDrain = false;
  };

  const armDrain = () => {
    if (waitingDrain || closed || res.writableEnded || res.destroyed) return;
    waitingDrain = true;
    drainListener = () => {
      drainListener = null;
      waitingDrain = false;
      if (closed || res.writableEnded || res.destroyed) return;
      if (!needsResync) return;
      const dropped = droppedCount;
      const payloadFn = pendingResyncPayload;
      needsResync = false;
      droppedCount = 0;
      pendingResyncPayload = undefined;
      const frame = `event: resync\ndata: ${JSON.stringify({
        reason: "backpressure",
        dropped,
        ...(payloadFn ? payloadFn() : {}),
      })}\n\n`;
      if (!res.write(frame)) {
        armDrain();
      }
    };
    res.once("drain", drainListener);
  };

  return {
    write(chunk, writeOpts) {
      if (closed || res.writableEnded || res.destroyed) return false;
      const buffered = res.writableLength;
      if (buffered > closeBytes) {
        closed = true;
        detachDrain();
        onOverflowClose();
        return false;
      }
      if (writeOpts?.droppable && buffered > dropBytes) {
        if (!writeOpts.suppressResync) {
          droppedCount += 1;
          needsResync = true;
          if (writeOpts.resyncPayload) pendingResyncPayload = writeOpts.resyncPayload;
          armDrain();
        }
        return false;
      }
      if (!res.write(chunk)) {
        armDrain();
      }
      return true;
    },
    dispose() {
      closed = true;
      needsResync = false;
      droppedCount = 0;
      pendingResyncPayload = undefined;
      detachDrain();
    },
  };
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

function parseSinceSeq(req: IncomingMessage, sp: URLSearchParams): number {
  const rawQuery = sp.get("sinceSeq")?.trim();
  const rawHdr = Array.isArray(req.headers["last-event-id"])
    ? req.headers["last-event-id"][0]?.trim()
    : req.headers["last-event-id"]?.trim();
  const candidate = rawQuery || rawHdr;
  if (!candidate || !/^\d+$/.test(candidate)) return 0;
  const parsed = Number(candidate);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

async function streamRunLive(
  req: IncomingMessage,
  res: ServerResponse,
  runId: S,
  hub: RunLiveHub,
  liveBuffer?: RunLiveBuffer,
  sinceSeq = 0,
): Promise<true> {
  let safeId: S;
  try {
    safeId = assertSubjectToken(runId, "runId");
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid runId "${runId}".`);
  }
  let closed = false;
  let ready = false;
  let snapshotLastSeq = 0;
  const pending: PreparedLiveFrame[] = [];
  let detach: (() => void) | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    clearInterval(ping);
    sse.dispose();
    detach?.();
    detach = null;
  };
  const sse = createSseWriter(res, () => {
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      res.destroy();
    }
  });
  const writePrepared = (prepared: PreparedLiveFrame) => {
    if (snapshotLastSeq > 0 && prepared.seq !== null && prepared.seq <= snapshotLastSeq) {
      return;
    }
    sse.write(prepared.frame, {
      droppable: prepared.noisy,
      resyncPayload: () => ({
        runId: safeId,
        lastSeq: liveBuffer?.getSnapshot(safeId).lastSeq ?? snapshotLastSeq,
      }),
    });
  };
  const ping = setInterval(() => {
    if (ready) sse.write(": ping\n\n", { droppable: true, suppressResync: true });
  }, 15_000);
  ping.unref();
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
  try {
    detach = await hub.attach(safeId, {
      sendFrame(prepared) {
        if (closed || res.writableEnded || res.destroyed) return;
        if (!ready) {
          if (pending.length < 512) pending.push(prepared);
          return;
        }
        writePrepared(prepared);
      },
    });
  } catch (err) {
    cleanup();
    throw err;
  }
  if (closed) {
    cleanup();
    return true;
  }

  let snapshot = null;
  if (liveBuffer) {
    if (sinceSeq > 0) {
      const inc = liveBuffer.getSnapshotSince(safeId, sinceSeq);
      snapshot = inc.lastSeq > 0 && sinceSeq > inc.lastSeq ? liveBuffer.getSnapshot(safeId) : inc;
    } else {
      snapshot = liveBuffer.getSnapshot(safeId);
    }
  }
  snapshotLastSeq = snapshot?.lastSeq ?? 0;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  ready = true;
  sse.write(`event: connected\ndata: ${JSON.stringify({ runId: safeId })}\n\n`);
  if (snapshot) {
    const snapPrefix = snapshot.lastSeq > 0 ? `id: ${snapshot.lastSeq}\n` : "";
    sse.write(`${snapPrefix}event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
  }
  for (const prepared of pending) writePrepared(prepared);
  pending.length = 0;
  return true;
}

type LiveLogsFilter = Readonly<{
  include: ReadonlyMap<S, ReadonlySet<S>>;
  exclude: ReadonlyMap<S, ReadonlySet<S>>;
  lowerTerms: readonly S[];
  excludedTerms: readonly S[];
}>;

const LIVE_LOG_FIELD_ALIASES: ReadonlyArray<readonly [field: S, params: readonly S[]]> = [
  ["source", ["source", "sources"]],
  ["stream", ["stream", "streams"]],
  ["level", ["level", "levels"]],
  ["runId", ["runId", "run"]],
  ["campaignId", ["campaignId", "campaign"]],
  ["attemptId", ["attemptId", "attempt"]],
  ["jobId", ["jobId", "job"]],
  ["stepId", ["stepId", "step"]],
  ["machineId", ["machineId", "machine"]],
  ["laneId", ["laneId", "lane"]],
  ["modelId", ["modelId", "model"]],
  ["providerId", ["providerId", "provider"]],
  ["outcome", ["outcome"]],
];

function parseLogsLiveFilter(sp: URLSearchParams): LiveLogsFilter {
  const include = new Map<S, Set<S>>();
  const exclude = new Map<S, Set<S>>();
  const addVal = (map: Map<S, Set<S>>, key: S, value: S) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    let set = map.get(key);
    if (!set) {
      set = new Set<S>();
      map.set(key, set);
    }
    set.add(trimmed);
  };
  for (const [field, paramNames] of LIVE_LOG_FIELD_ALIASES) {
    for (const pName of paramNames) {
      for (const raw of sp.getAll(pName)) {
        for (const piece of raw.split(",")) {
          addVal(include, field, piece);
        }
      }
    }
  }
  for (const rawEx of sp.getAll("exclude")) {
    const spec = parseExcludeSpec(rawEx);
    if (spec) addVal(exclude, spec.key, spec.value);
  }
  const lowerTerms: S[] = [];
  const excludedTerms: S[] = [];
  const rawQ = sp.get("q")?.trim();
  if (rawQ) {
    const parsed = parseLogQuery(rawQ);
    for (const chip of parsed.chips) {
      addVal(chip.negated ? exclude : include, chip.key, chip.value);
    }
    for (const term of parsed.terms) lowerTerms.push(term.toLowerCase());
    for (const term of parsed.excludedTerms) excludedTerms.push(term.toLowerCase());
  }
  return { include, exclude, lowerTerms, excludedTerms };
}

function liveEntryFieldValue(entry: LogEntry, key: S): S | null {
  switch (key) {
    case "source":
      return entry.source;
    case "stream":
      return entry.stream;
    case "level":
      return entry.level;
    case "runId":
      return entry.runId;
    case "campaignId":
      return entry.campaignId;
    case "attemptId":
      return entry.attemptId;
    case "jobId":
      return entry.jobId;
    case "stepId":
      return entry.stepId;
    case "machineId":
      return entry.machineId;
    case "laneId":
      return entry.laneId;
    case "modelId":
      return entry.modelId;
    case "providerId":
      return entry.providerId;
    case "outcome":
      return entry.outcome;
    default:
      return null;
  }
}

function matchesLiveLogFilter(entry: LogEntry, filter: LiveLogsFilter): boolean {
  for (const [key, allowed] of filter.include.entries()) {
    const val = liveEntryFieldValue(entry, key);
    if (!val || !allowed.has(val)) return false;
  }
  for (const [key, denied] of filter.exclude.entries()) {
    const val = liveEntryFieldValue(entry, key);
    if (val && denied.has(val)) return false;
  }
  if (filter.lowerTerms.length > 0 || filter.excludedTerms.length > 0) {
    const hay =
      `${entry.message} ${entry.stepId ?? ""} ${entry.modelId ?? ""} ${entry.providerId ?? ""} ${entry.jobId ?? ""} ${entry.attemptId ?? ""}`.toLowerCase();
    for (const t of filter.lowerTerms) {
      if (!hay.includes(t)) return false;
    }
    for (const t of filter.excludedTerms) {
      if (hay.includes(t)) return false;
    }
  }
  return true;
}

function isLiveEntryAuthorized(
  entry: LogEntry,
  grant: PolicyGrant,
  nowMs: number,
  record?: ControlRecord,
  callerKind?: Api.DoorAuth["callerKind"],
): boolean {
  const gRuns = grant.scope?.runIds;
  const gCamps = grant.scope?.campaignIds;
  if (!gRuns && !gCamps) {
    if (entry.stream === "audit") {
      return checkPolicyAccess(grant, "settings:read", nowMs, {
        ...(callerKind ? { callerKind } : {}),
      }).ok;
    }
    return true;
  }
  if (entry.source === "system_log" || !entry.runId) return false;
  if (gRuns && !gRuns.includes(entry.runId)) return false;
  if (gCamps) {
    const cid = entry.campaignId ?? record?.getState().runs[entry.runId]?.campaignId ?? null;
    if (!cid || !gCamps.includes(cid)) return false;
  }
  return true;
}

function sanitizeLiveFrame(entry: LogEntry): LogEntry {
  if (entry.source !== "llm_request" || !entry.meta) return entry;
  if (!("requestBody" in entry.meta) && !("responseBody" in entry.meta)) return entry;
  const { requestBody: _req, responseBody: _res, ...safeMeta } = entry.meta;
  return { ...entry, meta: safeMeta };
}

function streamLogsLive(
  req: IncomingMessage,
  res: ServerResponse,
  opts: Readonly<{
    grant: PolicyGrant;
    callerKind?: Api.DoorAuth["callerKind"];
    now: () => number;
    filter: LiveLogsFilter;
    record?: ControlRecord;
    logIngestWriter?: LogIngestWriter;
    llmExchangeStore?: LlmExchangeStore;
    subscribeLiveDomainEvents?: (listener: (entry: LogEntry) => void) => () => void;
  }>,
): true {
  let closed = false;
  const unsubs: Array<() => void> = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    sse.dispose();
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors on already-closed streams.
      }
    }
    unsubs.length = 0;
  };
  const sse = createSseWriter(res, () => {
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      res.destroy();
    }
  });
  const onFrame = (rawEntry: LogEntry) => {
    if (closed || res.writableEnded || res.destroyed) return;
    if (!isLiveEntryAuthorized(rawEntry, opts.grant, opts.now(), opts.record, opts.callerKind)) {
      return;
    }
    if (!matchesLiveLogFilter(rawEntry, opts.filter)) return;
    const safe = sanitizeLiveFrame(rawEntry);
    sse.write(`event: log\ndata: ${JSON.stringify(safe)}\n\n`, {
      droppable: true,
      resyncPayload: () => ({ stream: "logs" }),
    });
  };
  const ping = setInterval(() => {
    sse.write(": ping\n\n", { droppable: true, suppressResync: true });
  }, 15_000);
  ping.unref();
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  if (opts.logIngestWriter) unsubs.push(opts.logIngestWriter.subscribe(onFrame));
  if (opts.llmExchangeStore) unsubs.push(opts.llmExchangeStore.subscribe(onFrame));
  if (opts.subscribeLiveDomainEvents) unsubs.push(opts.subscribeLiveDomainEvents(onFrame));

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  sse.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  return true;
}

export function negotiateEncoding(
  acceptEncoding: string | string[] | undefined,
): "br" | "gzip" | null {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  if (!raw) return null;
  let brQ = -1;
  let gzipQ = -1;
  for (const part of raw.split(",")) {
    const segs = part.trim().split(";");
    const token = segs[0]?.trim().toLowerCase();
    if (token !== "br" && token !== "gzip") continue;
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segs[i]?.trim() ?? "");
      if (m?.[1] !== undefined) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (token === "br") brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  return null;
}

function isCompressibleContentType(contentType: S | undefined, path?: S): boolean {
  if (path && PRECOMPRESSED_PATH_EXT_RE.test(path)) return false;
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime || mime === "text/event-stream") return false;
  if (mime.startsWith("text/")) return true;
  if (mime === "application/json" || mime.endsWith("+json")) return true;
  if (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "image/svg+xml" ||
    mime === "application/xml" ||
    mime.endsWith("+xml")
  ) {
    return true;
  }
  return false;
}

function getHeaderCI(headers: Record<S, S>, targetLower: S): S | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower) return v;
  }
  return undefined;
}

function setHeaderCI(headers: Record<S, S>, name: S, value: S): void {
  const targetLower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === targetLower) delete headers[k];
  }
  headers[name] = value;
}

function deleteHeaderCI(headers: Record<S, S>, targetLower: S): void {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === targetLower) delete headers[k];
  }
}

function mergeVaryAcceptEncoding(headers: Record<S, S>): void {
  const existing = getHeaderCI(headers, "vary");
  if (!existing) {
    setHeaderCI(headers, "vary", "Accept-Encoding");
    return;
  }
  const tokens = existing
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.some((t) => t === "*" || t.toLowerCase() === "accept-encoding")) return;
  tokens.push("Accept-Encoding");
  setHeaderCI(headers, "vary", tokens.join(", "));
}

function compressDynamicBuffer(raw: Buffer, encoding: "br" | "gzip"): Buffer | null {
  const compressed =
    encoding === "br"
      ? brotliCompressSync(raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          },
        })
      : gzipSync(raw, { level: 6 });
  return compressed.byteLength < raw.byteLength ? compressed : null;
}

function writeEncodedResponse(
  req: IncomingMessage,
  res: ServerResponse,
  spec: Readonly<{
    status: number;
    body: Buffer | Uint8Array | S | null;
    headers?: Readonly<Record<S, S>>;
    defaultContentType?: S;
    precompressed?: Ptl.PrecompressedBuffers;
    path?: S;
    alwaysVary?: boolean;
  }>,
): true {
  const method = (req.method ?? "GET").toUpperCase();
  const outHeaders: Record<S, S> = spec.headers ? { ...spec.headers } : {};
  if (spec.defaultContentType && !getHeaderCI(outHeaders, "content-type")) {
    setHeaderCI(outHeaders, "content-type", spec.defaultContentType);
  }
  const contentType = getHeaderCI(outHeaders, "content-type");
  const compressible = isCompressibleContentType(contentType, spec.path);
  if (spec.alwaysVary || compressible) {
    mergeVaryAcceptEncoding(outHeaders);
  }

  if (spec.status === 204 || spec.status === 304 || (spec.status >= 100 && spec.status < 200)) {
    deleteHeaderCI(outHeaders, "content-encoding");
    deleteHeaderCI(outHeaders, "content-length");
    res.writeHead(spec.status, outHeaders);
    res.end();
    return true;
  }

  if (spec.body === null) {
    res.writeHead(spec.status, outHeaders);
    res.end("");
    return true;
  }

  const rawBuf = Buffer.isBuffer(spec.body)
    ? spec.body
    : typeof spec.body === "string"
      ? Buffer.from(spec.body, "utf8")
      : Buffer.from(spec.body.buffer, spec.body.byteOffset, spec.body.byteLength);

  if (getHeaderCI(outHeaders, "content-encoding")) {
    setHeaderCI(outHeaders, "content-length", String(rawBuf.byteLength));
    res.writeHead(spec.status, outHeaders);
    res.end(method === "HEAD" ? "" : rawBuf);
    return true;
  }

  if (method !== "HEAD" && compressible && rawBuf.byteLength >= MIN_COMPRESS_BYTES) {
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (encoding) {
      const pre = spec.precompressed?.[encoding];
      const compressed =
        pre && pre.byteLength < rawBuf.byteLength ? pre : compressDynamicBuffer(rawBuf, encoding);
      if (compressed) {
        setHeaderCI(outHeaders, "content-encoding", encoding);
        setHeaderCI(outHeaders, "content-length", String(compressed.byteLength));
        res.writeHead(spec.status, outHeaders);
        res.end(compressed);
        return true;
      }
    }
  }

  setHeaderCI(outHeaders, "content-length", String(rawBuf.byteLength));
  res.writeHead(spec.status, outHeaders);
  res.end(method === "HEAD" ? "" : rawBuf);
  return true;
}

function buildJsonArtifactFromText(jsonText: S): Ptl.SerializedJsonArtifact {
  const raw = Buffer.from(jsonText, "utf8");
  const etag = `"${createHash("sha256").update(raw).digest("hex").slice(0, 16)}"`;
  const br = raw.byteLength >= MIN_COMPRESS_BYTES ? compressDynamicBuffer(raw, "br") : null;
  const gzip = raw.byteLength >= MIN_COMPRESS_BYTES ? compressDynamicBuffer(raw, "gzip") : null;
  return {
    etag,
    raw,
    ...(br ? { br } : {}),
    ...(gzip ? { gzip } : {}),
  };
}
export const flatHeaders = (req: IncomingMessage): StrMap =>
  Object.fromEntries(
    Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])),
  );
async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawLen = req.headers["content-length"];
  if (typeof rawLen === "string" && /^\d+$/.test(rawLen.trim())) {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ThermiteError("VALIDATION_ERROR", `Body exceeds maximum size (${maxBytes} bytes).`);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += b.length;
    if (total > maxBytes) {
      throw new ThermiteError("VALIDATION_ERROR", `Body exceeds maximum size (${maxBytes} bytes).`);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks, total);
}
function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*" || token === etag || token === `W/${etag}`) return true;
  }
  return false;
}
async function readJson(req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    n += b.length;
    if (n > maxBytes) throw new ThermiteError("VALIDATION_ERROR", "Body too large.");
    chunks.push(b);
  }
  try {
    return n ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Malformed JSON body.");
  }
}
export function matchPath(tpl: S, path: S): StrMap | null {
  const [ts, ps] = [tpl.split("/").filter(Boolean), path.split("/").filter(Boolean)];
  const lastTpl = ts[ts.length - 1];
  const hasWildcard = typeof lastTpl === "string" && lastTpl.startsWith("*");
  if (hasWildcard) {
    if (ps.length < ts.length) return null;
  } else if (ts.length !== ps.length) {
    return null;
  }
  const fixedLen = hasWildcard ? ts.length - 1 : ts.length;
  for (let i = 0; i < fixedLen; i++) {
    if (!ts[i]?.startsWith(":") && ts[i] !== ps[i]) return null;
  }
  const out: StrMap = {};
  for (let i = 0; i < fixedLen; i++) {
    const [t = "", p = ""] = [ts[i], ps[i]];
    if (!t.startsWith(":")) continue;
    try {
      out[t.slice(1)] = decodeURIComponent(p);
    } catch {
      throw new ThermiteError("VALIDATION_ERROR", "Malformed URI encoding in route parameter.");
    }
  }
  if (hasWildcard && lastTpl) {
    const key = lastTpl.length > 1 ? lastTpl.slice(1) : "*";
    const tail: string[] = [];
    for (let i = fixedLen; i < ps.length; i++) {
      try {
        tail.push(decodeURIComponent(ps[i] ?? ""));
      } catch {
        throw new ThermiteError("VALIDATION_ERROR", "Malformed URI encoding in route parameter.");
      }
    }
    out[key] = tail.join("/");
  }
  return out;
}

export function selectBestPluginEndpoint<T extends Readonly<{ fullPath: S }>>(
  endpoints: Iterable<T>,
  path: S,
  predicate?: (ep: T) => boolean,
): { ep: T; params: StrMap } | null {
  let best: {
    ep: T;
    params: StrMap;
    wildcard: boolean;
    literalCount: number;
    segmentCount: number;
  } | null = null;
  for (const ep of endpoints) {
    if (predicate && !predicate(ep)) continue;
    const params = matchPath(ep.fullPath, path);
    if (!params) continue;
    const segs = ep.fullPath.split("/").filter(Boolean);
    const wildcard = segs.length > 0 && (segs[segs.length - 1]?.startsWith("*") ?? false);
    const literalCount = segs.filter((s) => !s.startsWith(":") && !s.startsWith("*")).length;
    const segmentCount = segs.length;
    const isBetter =
      !best ||
      (best.wildcard && !wildcard) ||
      (best.wildcard === wildcard &&
        (literalCount > best.literalCount ||
          (literalCount === best.literalCount && segmentCount > best.segmentCount)));
    if (isBetter) best = { ep, params, wildcard, literalCount, segmentCount };
  }
  return best ? { ep: best.ep, params: best.params } : null;
}
function coerceQuery(def: Api.ActionDef, sp: URLSearchParams): Obj {
  const props = (Api.actionToJsonSchema(def).properties ?? {}) as Record<S, Obj>;
  const out: Obj = {};
  for (const k of new Set(sp.keys())) {
    const [vals, t] = [sp.getAll(k), props[k]?.type];
    const raw = vals[vals.length - 1] ?? "";
    if (t === "array") out[k] = vals;
    else if (t === "boolean")
      out[k] = raw === "true" || raw === "1" ? true : raw === "false" || raw === "0" ? false : raw;
    else if ((t === "integer" || t === "number") && /^-?\d+(\.\d+)?$/.test(raw)) out[k] = +raw;
    else out[k] = raw;
  }
  return out;
}
async function peekJoin(sql: PluginSql, b: Obj, nowMs: number) {
  const raw = typeof b.token === "string" ? b.token : "";
  const t = raw ? await A.peekJoinToken(sql, raw, nowMs) : null;
  if (!t) throw new ThermiteError("UNAUTHORIZED", "Join token invalid or expired.");
  const g1 = { id: `join:${t.tokenId}`, label: t.label, grantedBy: "join-token" };
  const g2 = { principalKind: "operator_token" as const, expiresAt: t.expiresAt };
  const grant = { ...g1, ...g2, capabilities: ["compute:manage" as const] };
  return { t, auth: { principalId: g1.id, grant, nowMs } satisfies Api.DoorAuth };
}

export { isDirectOwnerSessionAuth, isOwnerSessionAuth } from "@thermite/core/api";

export function toRouteAuthMeta(auth: Api.DoorAuth | null): RouteAuthMeta | undefined {
  if (!auth) return undefined;
  const role = auth.callerKind ?? auth.grant?.principalKind;
  const authMethod = auth.principalId.startsWith("token:")
    ? "bearer"
    : auth.grant?.id === "loopback-dev"
      ? "loopback"
      : auth.grant?.id.startsWith("session:")
        ? "owner_session"
        : (auth.grant?.principalKind ?? "anonymous");
  return {
    principalId: auth.principalId,
    ...(role !== undefined ? { role } : {}),
    authMethod,
    viaWebPairing: Boolean(auth.viaWebPairing),
  };
}

export type AuthorizePluginEndpointOptions = Readonly<{
  acceptJupyterToken?: boolean;
  deferScopeToHandler?: boolean;
  queryToken?: S;
  authProvider?: AuthProvider | null;
}>;

function buildAuthResolveRequest(
  req: A.RequestLike,
  nowMs: number,
  viaWebPairing: boolean,
): AuthResolveRequest {
  const headers: Record<S, S> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k.toLowerCase()] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") headers[k.toLowerCase()] = v[0];
  }
  const remoteAddress = req.socket?.remoteAddress;
  return {
    headers,
    ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    nowMs,
    ...(viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

function assertDoorAuthNotInternal(auth: Api.DoorAuth): void {
  if (auth.callerKind && isInternalPrincipal(auth.callerKind)) {
    throw new ThermiteError("FORBIDDEN", "Internal callers blocked.");
  }
}

async function authenticateWithProvider(
  req: A.RequestLike,
  sql: PluginSql,
  authOpts: A.AuthenticateOptions,
  authProvider?: AuthProvider | null,
): Promise<Api.DoorAuth> {
  A.assertNotInternalCaller(req);
  if (authProvider) {
    const nowMs = authOpts.nowMs ?? Date.now();
    const wp = [req.headers["x-thermite-web-pairing"]]
      .flat()
      .some((v) => typeof v === "string" && v.trim() !== "");
    const resolved = await authProvider.resolveSession(buildAuthResolveRequest(req, nowMs, wp));
    if (resolved) {
      assertDoorAuthNotInternal(resolved);
      return wp && !resolved.viaWebPairing ? { ...resolved, viaWebPairing: true } : resolved;
    }
  }
  return A.authenticateRequest(req, sql, authOpts);
}

function extractQueryToken(req: A.RequestLike & { readonly url?: S }, explicit?: S): S | undefined {
  if (explicit !== undefined) return explicit.trim() || undefined;
  const rawUrl = req.url;
  if (!rawUrl?.includes("?")) return undefined;
  try {
    const tok = new URL(rawUrl, "http://localhost").searchParams.get("token")?.trim();
    return tok || undefined;
  } catch {
    return undefined;
  }
}

function normalizeJupyterTokenRequest(
  req: A.RequestLike & { readonly url?: S },
  opts?: AuthorizePluginEndpointOptions,
): A.RequestLike {
  if (opts?.acceptJupyterToken !== true) return req;
  const rawAuth = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const authHdr = rawAuth?.trim();
  if (authHdr) {
    if (/^Bearer\s+/i.test(authHdr)) return req;
    const jupTok = /^token\s+(.+)$/i.exec(authHdr)?.[1]?.trim();
    if (!jupTok) return req;
    return {
      headers: { ...req.headers, authorization: `Bearer ${jupTok}` },
      socket: req.socket,
    };
  }
  const rawCookie = Array.isArray(req.headers.cookie) ? req.headers.cookie[0] : req.headers.cookie;
  if (A.parseCookies(rawCookie)[A.SESSION_COOKIE_NAME]) return req;
  const queryTok = extractQueryToken(req, opts.queryToken);
  if (!queryTok) return req;
  return {
    headers: { ...req.headers, authorization: `Bearer ${queryTok}` },
    socket: req.socket,
  };
}

export async function authorizePluginEndpoint(
  req: A.RequestLike & { readonly url?: S },
  sql: PluginSql,
  authOpts: A.AuthenticateOptions,
  endpointAuth: PluginEndpointAuth | undefined,
  pluginName?: S,
  opts?: AuthorizePluginEndpointOptions,
): Promise<Api.DoorAuth | null> {
  A.assertNotInternalCaller(req);
  if (!endpointAuth) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Plugin endpoint has no declared auth policy and is denied by default.",
    );
  }
  if (endpointAuth === "public") return null;
  const effReq = normalizeJupyterTokenRequest(req, opts);
  const auth = await authenticateWithProvider(effReq, sql, authOpts, opts?.authProvider);
  if (!auth.grant) throw new ThermiteError("UNAUTHORIZED", "Authentication required.");
  if (endpointAuth === "authenticated") return auth;
  if (endpointAuth === "owner") {
    if (!Api.isDirectOwnerSessionAuth(auth)) {
      throw new ThermiteError(
        "FORBIDDEN",
        auth.viaWebPairing
          ? "Direct owner session required (blocked via web pairing)."
          : "Owner session required.",
      );
    }
    return auth;
  }
  const mOpts = pluginName ? { installedPluginPrefixes: [pluginName] } : undefined;
  const caller = auth.callerKind ? { callerKind: auth.callerKind } : {};
  if (opts?.deferScopeToHandler === true) {
    const access = checkPolicyAccess(auth.grant, endpointAuth.capability, auth.nowMs, {
      ...mOpts,
      ...caller,
    });
    if (!access.ok) throw new ThermiteError(access.code, access.reason);
    if (
      !endpointAuth.capability.startsWith("kb:") &&
      access.grant.scope?.collectionIds !== undefined &&
      access.grant.scope.runIds === undefined &&
      access.grant.scope.campaignIds === undefined
    ) {
      throw new ThermiteError(
        "FORBIDDEN",
        "Collection-scoped grant cannot access non-KB capabilities.",
      );
    }
    return auth;
  }
  const dec = evaluatePolicy(
    auth.grant,
    { capability: endpointAuth.capability, principalId: auth.principalId, ...caller },
    auth.nowMs,
    mOpts,
  );
  if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
  return auth;
}
export function createRestHandler(opts: RestHandlerOptions) {
  const { door, sql, pluginHost, natsUrl, wsFallbackUrl } = opts;
  const now = opts.now ?? Date.now;
  const authOpts = () => ({ noAuthLoopback: opts.noAuthLoopback, nowMs: now() });
  const sec = (r: IncomingMessage) => r.headers["x-forwarded-proto"] === "https";
  const ca = opts.busCaPem ? { busCaPem: opts.busCaPem } : {};
  const health = { ok: true, version: THERMITE_VERSION, natsUrl, wsFallbackUrl, ...ca };
  const signInStore =
    opts.providerStore && opts.providerModelCache
      ? {
          ...opts.providerStore,
          connectProvider: async (input: Prov.ConnectProviderInput) => {
            const p = await opts.providerStore?.connectProvider(input);
            if (!p) throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
            opts.providerModelCache?.invalidate(p.id);
            return p;
          },
        }
      : opts.providerStore;
  const authCoordinator =
    opts.providerAuthCoordinator ??
    (opts.providerStore
      ? Prov.createProviderAuthCoordinator({
          providerStore: opts.providerStore,
          modelCache: opts.providerModelCache,
          fetch: opts.oauthFetch,
          now,
        })
      : undefined);
  const providerSignIn = signInStore
    ? Prov.createProviderSignInManager({
        providerStore: signInStore,
        fetch: opts.oauthFetch,
        now,
        ...(authCoordinator ? { withRefreshLock: authCoordinator.withRefreshLock } : {}),
        onProviderUpdated: (pid) => opts.providerModelCache?.invalidate(pid),
      })
    : null;
  const readObj = async (req: IncomingMessage, maxBytes = MAX_BODY) =>
    asObj(await readJson(req, maxBytes));
  const authRequest = (req: IncomingMessage) =>
    authenticateWithProvider(req, sql, authOpts(), pluginHost?.getAuthProvider());
  const requirePolicy = async (
    req: IncomingMessage,
    capability: Capability,
    scope?: { runId?: S; campaignId?: S },
  ) => {
    const auth = await authRequest(req);
    const dec = evaluatePolicy(
      auth.grant,
      { capability, principalId: auth.principalId, ...scope },
      auth.nowMs,
    );
    if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
    return auth;
  };
  const requireOwnerSession = async (req: IncomingMessage, message: S): Promise<Api.DoorAuth> => {
    const auth = await authRequest(req);
    if (!auth.grant) throw new ThermiteError("UNAUTHORIZED", "Not authenticated.");
    if (!Api.isOwnerSessionAuth(auth)) throw new ThermiteError("FORBIDDEN", message);
    return auth;
  };
  const recordAudit = async (action: S, capability: Capability, auth: Api.DoorAuth) => {
    if (!auth.grant) return;
    await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok) VALUES (${new Date(auth.nowMs).toISOString()},${action},${capability},${auth.principalId},${auth.grant.principalKind},${auth.grant.id},TRUE)`;
  };
  const liveHub = createRunLiveHub(opts.bus);
  let providersCatalogCache: { json: S; artifact: Ptl.SerializedJsonArtifact } | null = null;
  const getProvidersCatalogArtifact = (out: unknown): Ptl.SerializedJsonArtifact => {
    const json = JSON.stringify(out);
    if (providersCatalogCache && providersCatalogCache.json === json) {
      return providersCatalogCache.artifact;
    }
    const artifact = buildJsonArtifactFromText(json);
    providersCatalogCache = { json, artifact };
    return artifact;
  };
  const resolveOwnerProfile = async (
    req: IncomingMessage,
  ): Promise<{ auth: Api.DoorAuth; profile: A.OwnerProfile }> => {
    const auth = await requireOwnerSession(req, "Owner session required.");
    const profile =
      auth.grant && auth.grant.grantedBy !== "loopback"
        ? await A.getOwnerProfile(sql, auth.grant.grantedBy)
        : await A.getFirstOwnerProfile(sql);
    if (!profile) throw new ThermiteError("NOT_FOUND", "No owner account configured.");
    return { auth, profile };
  };

  return async function handleRest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\"))
      return false;
    const url = new URL(rawUrl, "http://localhost");
    const [p, key] = [url.pathname, `${method} ${url.pathname}`];
    const send = (st: number, body: unknown, h?: StrMap): true => {
      if (body === null) {
        return writeEncodedResponse(req, res, { status: st, body: null, headers: h, path: p });
      }
      return writeEncodedResponse(req, res, {
        status: st,
        body: JSON.stringify(body),
        headers: h,
        defaultContentType: "application/json",
        path: p,
        alwaysVary: true,
      });
    };
    const sendSignInHtml = (st: number, html: S): true => {
      res.writeHead(st, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end(html);
      return true;
    };
    const sendPortal = (r: Ptl.PortalResponse): true => {
      if (r.etag && etagMatches(req.headers["if-none-match"], r.etag)) {
        return writeEncodedResponse(req, res, {
          status: 304,
          body: null,
          headers: {
            etag: r.etag,
            "cache-control": r.cacheControl,
            "x-content-type-options": "nosniff",
            ...(isCompressibleContentType(r.contentType, p) ? { vary: "Accept-Encoding" } : {}),
          },
          path: p,
        });
      }
      return writeEncodedResponse(req, res, {
        status: r.status,
        body: r.body,
        headers: {
          "content-type": r.contentType,
          "cache-control": r.cacheControl,
          "x-content-type-options": "nosniff",
          ...(r.etag ? { etag: r.etag } : {}),
        },
        precompressed: r.precompressed,
        path: p,
      });
    };
    const sendJsonArtifact = (artifact: Ptl.SerializedJsonArtifact, cacheControl: S): true => {
      if (etagMatches(req.headers["if-none-match"], artifact.etag)) {
        return writeEncodedResponse(req, res, {
          status: 304,
          body: null,
          headers: {
            etag: artifact.etag,
            "cache-control": cacheControl,
            vary: "Accept-Encoding",
            "x-content-type-options": "nosniff",
          },
          path: p,
        });
      }
      return writeEncodedResponse(req, res, {
        status: 200,
        body: artifact.raw,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": cacheControl,
          etag: artifact.etag,
          "x-content-type-options": "nosniff",
        },
        precompressed: artifact,
        path: p,
        alwaysVary: true,
      });
    };
    try {
      if (key !== "POST /mcp") A.assertNotInternalCaller(req);
      if (key === "GET /" || key === "GET /index.html") {
        const activeTheme = await Ptl.resolveActiveTheme(sql, pluginHost);
        return sendPortal(Ptl.renderAppPage(opts.portalDistDir, activeTheme));
      }
      if (method === "GET" && isSpaRoute(p))
        return send(302, null, { location: `/#${p}${url.search}` });
      if (key === "GET /docs" || key === "GET /docs/") {
        const activeTheme = await Ptl.resolveActiveTheme(sql, pluginHost);
        return sendPortal(Ptl.renderApiPortalPage(opts.portalDistDir, activeTheme));
      }
      if (key === "GET /docs/favicon.svg" || key === "GET /favicon.svg") {
        const fav = Ptl.readPortalFavicon(opts.portalDistDir);
        if (fav) return sendPortal(fav);
      }
      if (method === "GET" && (p.startsWith("/docs/assets/") || p.startsWith("/assets/"))) {
        const rawName = p.slice(p.startsWith("/docs/assets/") ? 13 : 8);
        const asset = Ptl.readPortalAsset(rawName, opts.portalDistDir);
        return asset
          ? sendPortal(asset)
          : send(404, { error: { code: "NOT_FOUND", message: "Asset not found.", status: 404 } });
      }
      const portalShot = method === "GET" ? matchPath("/docs/screenshots/:name", p) : null;
      if (portalShot) {
        const shot = Ptl.readPortalScreenshot(portalShot.name ?? "", opts.portalScreenshotsDir);
        if (!shot) {
          return send(404, {
            error: { code: "NOT_FOUND", message: "Screenshot not found.", status: 404 },
          });
        }
        const rawInm = req.headers["if-none-match"];
        const inmHeader = Array.isArray(rawInm) ? rawInm.join(",") : (rawInm ?? "");
        const matchedEtag =
          Boolean(shot.etag) &&
          inmHeader
            .split(",")
            .map((tag) => tag.trim().replace(/^W\//, ""))
            .some((tag) => tag === "*" || tag === shot.etag);
        if (matchedEtag && shot.etag) {
          res.writeHead(304, {
            etag: shot.etag,
            "cache-control": shot.cacheControl,
            "x-content-type-options": "nosniff",
          });
          res.end();
          return true;
        }
        return sendPortal(shot);
      }
      if (key === "GET /v1/openapi.json") {
        return sendJsonArtifact(Ptl.getCachedOpenApiArtifact(door.listActions()), "no-cache");
      }
      if (key === "GET /v1/catalog.json") {
        return sendJsonArtifact(Ptl.getCachedApiCatalogArtifact(door.listActions()), "no-cache");
      }
      if (key === "GET /v1/dev/demo-tokens" && opts.devDemoTokens)
        return send(200, opts.devDemoTokens(), { "cache-control": "no-store" });
      if (key === "GET /v1/health") return send(200, health);
      const tryAuthProviderRoute = async (): Promise<
        | { readonly handled: true }
        | { readonly handled: false; readonly body?: unknown; readonly bodyRead: boolean }
      > => {
        const authProvider = pluginHost?.getAuthProvider();
        if (!authProvider?.handleAuthRoute) return { handled: false, bodyRead: false };
        const ac = new AbortController();
        res.on("close", () => ac.abort());
        const needBody = method !== "GET" && method !== "HEAD";
        const body = needBody ? await readJson(req) : undefined;
        const [headers, query] = [flatHeaders(req), Object.fromEntries(url.searchParams)];
        const out = await authProvider.handleAuthRoute({
          method,
          path: p,
          headers,
          query,
          body,
          signal: ac.signal,
        });
        if (!out) return { handled: false, body, bodyRead: needBody };
        if (typeof out.body !== "string" && !(out.body instanceof Uint8Array)) {
          send(out.status, out.body ?? null, out.headers);
        } else {
          res.writeHead(out.status, out.headers);
          res.end(out.body);
        }
        return { handled: true };
      };
      if (key === "GET /v1/auth/status") {
        const authProvider = pluginHost?.getAuthProvider() ?? null;
        const multiUserAuth = pluginHost?.hasMultiUserAuth() ?? false;
        let hasOwner = (await sql`SELECT 1 FROM thermite_owners LIMIT 1`).length > 0;
        let auth: Api.DoorAuth | null = null;
        const currentAuthOpts = authOpts();
        try {
          auth = await authenticateWithProvider(req, sql, currentAuthOpts, authProvider);
        } catch (err) {
          if (!isThermiteError(err) || err.code !== "UNAUTHORIZED") throw err;
        }
        const ok = Boolean(auth?.grant);
        const profile =
          Api.isOwnerSessionAuth(auth) && auth?.grant
            ? auth.grant.grantedBy !== "loopback"
              ? await A.getOwnerProfile(sql, auth.grant.grantedBy)
              : await A.getFirstOwnerProfile(sql)
            : null;
        const wp = [req.headers["x-thermite-web-pairing"]]
          .flat()
          .some((v) => typeof v === "string" && v.trim() !== "");
        const statusExt = authProvider?.getStatusExtension
          ? await authProvider.getStatusExtension(
              buildAuthResolveRequest(req, currentAuthOpts.nowMs, wp),
              ok ? auth : null,
            )
          : null;
        if (typeof statusExt?.hasOwner === "boolean") hasOwner = statusExt.hasOwner;
        const u =
          statusExt?.username ??
          profile?.username ??
          (ok && auth?.principalId.startsWith("owner:") ? auth.principalId.slice(6) : "");
        const displayName = statusExt?.displayName ?? profile?.displayName ?? undefined;
        const avatarUrl = statusExt?.avatarUrl ?? profile?.avatarUrl ?? undefined;
        const body = {
          ...(statusExt?.extra ?? {}),
          hasOwner,
          authenticated: ok,
          ...(u ? { username: u } : {}),
          ...(displayName ? { displayName } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(ok && auth ? { principalId: auth.principalId } : {}),
          noAuthLoopback: Boolean(opts.noAuthLoopback),
          multiUserAuth,
        };
        return send(200, body, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/auth/bootstrap" || key === "POST /v1/auth/login") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        const b = delegated.bodyRead ? asObj(delegated.body) : await readObj(req);
        const [u, pw, boot] = [str(b.username ?? ""), str(b.password ?? ""), key.endsWith("p")];
        if (boot) await A.bootstrapOwner(sql, u, pw);
        const s = await A.loginOwner(sql, u, pw, { secure: sec(req), nowMs: now() });
        const { ownerId, username, expiresAt } = s;
        return send(boot ? 201 : 200, { ownerId, username, expiresAt }, { "set-cookie": s.cookie });
      }
      if (key === "POST /v1/auth/logout") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        await A.logoutOwner(sql, A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE_NAME] ?? "");
        return send(200, { ok: true }, { "set-cookie": A.clearSessionCookie(sec(req)) });
      }
      if (key === "GET /v1/auth/me") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        const a = await authRequest(req);
        if (!a.grant) throw new ThermiteError("UNAUTHORIZED", "Not authenticated.");
        return send(200, { principalId: a.principalId, grant: a.grant });
      }
      if (key === "GET /v1/auth/profile") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        const { profile } = await resolveOwnerProfile(req);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "PATCH /v1/auth/profile") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        const { auth, profile: current } = await resolveOwnerProfile(req);
        const parsed = UPDATE_OWNER_PROFILE_SCHEMA.safeParse(
          delegated.bodyRead ? delegated.body : await readJson(req),
        );
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid owner profile payload.", {
            issues: parsed.error.issues,
          });
        const profile = await A.updateOwnerProfile(sql, current.ownerId, parsed.data);
        await recordAudit("auth.profile_update", "settings:write", auth);
        return send(200, { profile }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/auth/password") {
        const delegated = await tryAuthProviderRoute();
        if (delegated.handled) return true;
        const { auth, profile: current } = await resolveOwnerProfile(req);
        const parsed = CHANGE_OWNER_PASSWORD_SCHEMA.safeParse(
          delegated.bodyRead ? delegated.body : await readJson(req),
        );
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid password change payload.", {
            issues: parsed.error.issues,
          });
        const sessionToken = A.parseCookies(req.headers.cookie)[A.SESSION_COOKIE_NAME] || undefined;
        const out = await A.changeOwnerPassword(
          sql,
          current.ownerId,
          parsed.data.currentPassword,
          parsed.data.newPassword,
          sessionToken,
        );
        await recordAudit("auth.password_change", "settings:write", auth);
        return send(200, out, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/providers") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to connect a model provider.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = Ptl.CONNECT_PROVIDER_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider payload.", {
            issues: parsed.error.issues,
          });
        const { fields, modelIds, contextWindow, config, ...b } = parsed.data;
        const cleanModels = modelIds?.map((m) => m.trim()).filter(Boolean);
        const hasExtraConfig =
          config !== undefined ||
          fields !== undefined ||
          Boolean(cleanModels?.length) ||
          typeof contextWindow === "number";
        const mergedConfig = hasExtraConfig
          ? {
              ...(fields ? { ...fields } : {}),
              ...(cleanModels?.length ? { modelIds: cleanModels } : {}),
              ...(typeof contextWindow === "number" ? { contextWindow } : {}),
              ...(config ?? {}),
            }
          : undefined;
        const entry = Prov.getProviderCatalogEntry(b.kind);
        if (entry && optStr(b.baseUrl))
          assertSafeProviderUrl(b.baseUrl ?? "", (b.authKind ?? entry.authKind) === "local_http");
        const provider = await opts.providerStore.connectProvider({
          ...b,
          ...(mergedConfig ? { config: mergedConfig } : {}),
        });
        opts.providerModelCache?.invalidate(provider.id);
        await recordAudit("providers.connect", "settings:write", auth);
        return send(200, { provider });
      }
      if (key === "POST /v1/providers/signin/start") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to start provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = START_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in payload.", {
            issues: parsed.error.issues,
          });
        const signIn = await providerSignIn.start(parsed.data);
        await recordAudit("providers.signin_start", "settings:write", auth);
        return send(200, { signIn }, { "cache-control": "no-store" });
      }
      if (key === "GET /v1/providers/signin/callback") {
        if (!providerSignIn) return sendSignInHtml(503, SIGNIN_CALLBACK_ERR_HTML);
        const result = await providerSignIn.handleCallback(url.searchParams);
        return sendSignInHtml(
          result.ok ? 200 : 400,
          result.ok ? SIGNIN_CALLBACK_OK_HTML : SIGNIN_CALLBACK_ERR_HTML,
        );
      }
      const pollSignIn = method === "GET" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (pollSignIn) {
        await requireOwnerSession(req, "Owner session required to poll provider sign-in.");
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const out = await providerSignIn.poll(pollSignIn.id ?? "");
        return send(200, out, { "cache-control": "no-store" });
      }
      const finishSignIn =
        method === "POST" ? matchPath("/v1/providers/signin/:id/finish", p) : null;
      if (finishSignIn) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to finish provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = FINISH_SIGNIN_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider sign-in finish payload.", {
            issues: parsed.error.issues,
          });
        const out = await providerSignIn.finish(finishSignIn.id ?? "", parsed.data.code);
        await recordAudit("providers.signin_finish", "settings:write", auth);
        return send(200, out, { "cache-control": "no-store" });
      }
      const cancelSignIn = method === "DELETE" ? matchPath("/v1/providers/signin/:id", p) : null;
      if (cancelSignIn) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to cancel provider sign-in.",
        );
        if (!providerSignIn)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        providerSignIn.cancel(cancelSignIn.id ?? "");
        await recordAudit("providers.signin_cancel", "settings:write", auth);
        return send(200, { cancelled: true }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/providers/test") {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to test provider credentials.",
        );
        const parsed = TEST_PROVIDER_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider test payload.", {
            issues: parsed.error.issues,
          });
        const b = parsed.data;
        const [providerId, baseUrl, apiKey, accessToken] = [
          optStr(b.providerId),
          optStr(b.baseUrl),
          optStr(b.apiKey),
          optStr(b.accessToken),
        ];
        const inp: TestProviderInput = {
          kind: (b.kind ?? "").trim(),
          ...(providerId ? { providerId } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(accessToken ? { accessToken } : {}),
        };
        const out = opts.testProvider
          ? await opts.testProvider(inp)
          : await defaultTestProvider(
              inp,
              opts.providerStore,
              opts.resolveProviderHost,
              authCoordinator,
              opts.providerModelCache,
              opts.oauthFetch,
            );
        await recordAudit("providers.test", "settings:write", auth);
        return send(200, out);
      }
      const updProvCreds =
        method === "PATCH" ? matchPath("/v1/providers/:providerId/credentials", p) : null;
      if (updProvCreds) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to update provider credentials.",
        );
        const store = opts.providerStore;
        if (!store) throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = UPDATE_PROVIDER_CREDENTIALS_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider credentials payload.", {
            issues: parsed.error.issues,
          });
        const providerId = updProvCreds.providerId ?? "";
        const existing = await store.getProvider(providerId);
        if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${providerId}" not found.`);
        if (existing.authKind === "chatgpt_plan" || existing.authKind === "grok_plan") {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Provider "${existing.name}" uses OAuth sign-in. Use Sign in again to refresh credentials.`,
          );
        }
        const nextCreds: Record<S, S> = {};
        if (existing.authKind === "service_account") {
          if (!parsed.data.serviceAccount) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              "Service-account providers require serviceAccount JSON credentials.",
            );
          }
          Prov.parseServiceAccount(parsed.data.serviceAccount);
          nextCreds.serviceAccount = parsed.data.serviceAccount;
        } else {
          if (!parsed.data.apiKey) {
            throw new ThermiteError("VALIDATION_ERROR", "apiKey is required.");
          }
          nextCreds.apiKey = parsed.data.apiKey;
        }
        const applyUpdate = async () => {
          await store.updateCredentials(providerId, nextCreds, {
            replace: true,
            clearAuthError: true,
            nowMs: auth.nowMs,
          });
          opts.providerModelCache?.invalidate(providerId);
          return (await store.getProvider(providerId)) ?? existing;
        };
        const provider = authCoordinator
          ? await authCoordinator.withRefreshLock(providerId, applyUpdate)
          : await applyUpdate();
        const defaultId = await store.getWorkspaceDefaultProviderId();
        const authSummary = authCoordinator
          ? await authCoordinator.summarizeAuth(provider)
          : undefined;
        await recordAudit("providers.credentials_update", "settings:write", auth);
        return send(
          200,
          {
            provider: {
              ...provider,
              isDefault: provider.enabled && defaultId === provider.id,
              ...(authSummary
                ? {
                    authStatus: authSummary.authStatus,
                    ...(authSummary.tokenExpiresAt
                      ? { tokenExpiresAt: authSummary.tokenExpiresAt }
                      : {}),
                    canRefresh: authSummary.canRefresh,
                    ...(authSummary.authCheckedAt
                      ? { authCheckedAt: authSummary.authCheckedAt }
                      : {}),
                  }
                : {}),
            },
          },
          { "cache-control": "no-store" },
        );
      }
      const updProvEp =
        method === "PATCH" ? matchPath("/v1/providers/:providerId/endpoint", p) : null;
      if (updProvEp) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to update a provider endpoint.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const parsed = UPDATE_PROVIDER_ENDPOINT_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success)
          throw new ThermiteError("VALIDATION_ERROR", "Invalid provider endpoint payload.", {
            issues: parsed.error.issues,
          });
        const providerId = updProvEp.providerId ?? "";
        const existing = await opts.providerStore.getProvider(providerId);
        if (!existing) throw new ThermiteError("NOT_FOUND", `Provider "${providerId}" not found.`);
        const allowLan = existing.authKind === "local_http";
        const trimmed = parsed.data.baseUrl.trim();
        const safeUrl = trimmed ? assertSafeProviderUrl(trimmed, allowLan) : "";
        const provider = await opts.providerStore.updateProviderBaseUrl(providerId, safeUrl);
        opts.providerModelCache?.invalidate(providerId);
        const defaultId = await opts.providerStore.getWorkspaceDefaultProviderId();
        await recordAudit("providers.endpoint_update", "settings:write", auth);
        return send(
          200,
          {
            provider: {
              ...provider,
              isDefault: provider.enabled && defaultId === provider.id,
            },
          },
          { "cache-control": "no-store" },
        );
      }
      const delProv = method === "DELETE" ? matchPath("/v1/providers/:providerId", p) : null;
      if (delProv) {
        const auth = await requireOwnerSession(
          req,
          "Owner session required to remove a model provider.",
        );
        if (!opts.providerStore)
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        const providerId = delProv.providerId ?? "";
        await opts.providerStore.removeProvider(providerId);
        opts.providerModelCache?.invalidate(providerId);
        await recordAudit("providers.remove", "settings:write", auth);
        return send(200, { providerId, removed: true });
      }
      if (key === "GET /v1/git/credentials") {
        await requireOwnerSession(req, "Owner session required.");
        const credentials = opts.gitCredentialStore
          ? await opts.gitCredentialStore.listSummaries()
          : [];
        return send(200, { credentials }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/git/credentials") {
        const auth = await requireOwnerSession(req, "Owner session required.");
        if (!opts.gitCredentialStore) {
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        }
        const parsed = Ptl.CREATE_GIT_CREDENTIAL_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid Git credential payload.", {
            issues: parsed.error.issues,
          });
        }
        const credential = await opts.gitCredentialStore.create(parsed.data);
        await recordAudit("git.credentials_create", "settings:write", auth);
        return send(201, { credential }, { "cache-control": "no-store" });
      }
      if (key === "POST /v1/git/credentials/test") {
        const auth = await requireOwnerSession(req, "Owner session required.");
        const parsed = Ptl.TEST_GIT_CREDENTIAL_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid Git credential test payload.", {
            issues: parsed.error.issues,
          });
        }
        const b = parsed.data;
        const validated = validateSafeRepoUrl(b.repoUrl);
        if (!validated.ok) {
          throw new ThermiteError("VALIDATION_ERROR", validated.error);
        }
        if (validated.parsed.transport === "local") {
          await assertSafeLocalGitPath(b.repoUrl, {
            dataDir: opts.dataDir?.trim() || process.env.THERMITE_DATA_DIR?.trim() || "",
          });
        }
        const credId = optStr(b.credentialId);
        const inlineToken = optStr(b.token);
        const inlineKey =
          typeof b.privateKey === "string" && b.privateKey.trim() ? b.privateKey : undefined;
        let authCtx: GitAuthContext | null = null;
        if (inlineToken || inlineKey) {
          if (b.kind === "ssh_key" || inlineKey) {
            if (!inlineKey) {
              throw new ThermiteError(
                "VALIDATION_ERROR",
                "privateKey is required for SSH key test.",
              );
            }
            authCtx = {
              kind: "ssh_key",
              host: validated.parsed.host,
              forge: b.forge ?? null,
              privateKey: inlineKey,
              ...(b.passphrase ? { passphrase: b.passphrase } : {}),
              ...(b.knownHosts ? { knownHosts: b.knownHosts } : {}),
            };
          } else {
            const username =
              optStr(b.username) ??
              (b.forge === "gitlab" || validated.parsed.host === "gitlab.com"
                ? "oauth2"
                : "x-access-token");
            authCtx = {
              kind: "https_pat",
              host: validated.parsed.host,
              forge: b.forge ?? null,
              username,
              token: inlineToken ?? "",
            };
          }
        } else if (credId) {
          if (!opts.gitCredentialStore) {
            throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
          }
          const summary = await opts.gitCredentialStore.getSummary(credId);
          if (!summary) {
            throw new ThermiteError("NOT_FOUND", `Git credential "${credId}" not found.`);
          }
          const matched = matchGitCredential(validated.parsed, [summary], credId);
          if (matched.error) {
            throw new ThermiteError("VALIDATION_ERROR", matched.error);
          }
          authCtx = await opts.gitCredentialStore.resolveAuthById(credId);
        } else if (opts.gitCredentialStore) {
          authCtx = await opts.gitCredentialStore.resolveAuth(b.repoUrl, null);
        }
        const out = await testGitConnection(b.repoUrl, authCtx, {
          allowLoopback: opts.allowLoopbackGit,
          resolveHost: opts.resolveGitHost ?? opts.resolveProviderHost,
          ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
        });
        await recordAudit("git.credentials_test", "settings:write", auth);
        return send(200, out, { "cache-control": "no-store" });
      }
      const updGitCred =
        method === "PATCH" ? matchPath("/v1/git/credentials/:credentialId", p) : null;
      if (updGitCred) {
        const auth = await requireOwnerSession(req, "Owner session required.");
        if (!opts.gitCredentialStore) {
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        }
        const parsed = Ptl.UPDATE_GIT_CREDENTIAL_SCHEMA.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new ThermiteError("VALIDATION_ERROR", "Invalid Git credential update payload.", {
            issues: parsed.error.issues,
          });
        }
        const credentialId = updGitCred.credentialId ?? "";
        const credential = await opts.gitCredentialStore.update(credentialId, parsed.data);
        await recordAudit("git.credentials_update", "settings:write", auth);
        return send(200, { credential }, { "cache-control": "no-store" });
      }
      const delGitCred =
        method === "DELETE" ? matchPath("/v1/git/credentials/:credentialId", p) : null;
      if (delGitCred) {
        const auth = await requireOwnerSession(req, "Owner session required.");
        if (!opts.gitCredentialStore) {
          throw new ThermiteError("INTERNAL", "Secrets store is not configured.");
        }
        const credentialId = delGitCred.credentialId ?? "";
        await opts.gitCredentialStore.remove(credentialId);
        await recordAudit("git.credentials_delete", "settings:write", auth);
        return send(200, { deleted: true, id: credentialId }, { "cache-control": "no-store" });
      }
      const liveMatch = method === "GET" ? matchPath("/v1/runs/:runId/live", p) : null;
      if (liveMatch) {
        const runId = liveMatch.runId ?? "";
        await requirePolicy(req, "runs:read", { runId });
        const sinceSeq = parseSinceSeq(req, url.searchParams);
        return await streamRunLive(req, res, runId, liveHub, opts.liveBuffer, sinceSeq);
      }
      if (key === "GET /v1/logs/live") {
        const auth = await authRequest(req);
        const access = checkPolicyAccess(auth.grant, "runs:read", auth.nowMs, {
          ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
        });
        if (!access.ok) throw new ThermiteError(access.code, access.reason);
        const filter = parseLogsLiveFilter(url.searchParams);
        const grant = access.grant;
        if (grant.scope?.runIds || grant.scope?.campaignIds) {
          const reqRunIds = filter.include.get("runId");
          if (reqRunIds) {
            for (const rid of reqRunIds) {
              const run = opts.record?.getState().runs[rid];
              const dec = evaluatePolicy(
                grant,
                {
                  capability: "runs:read",
                  principalId: auth.principalId,
                  ...(auth.callerKind ? { callerKind: auth.callerKind } : {}),
                  runId: rid,
                  ...(run ? { campaignId: run.campaignId } : {}),
                },
                auth.nowMs,
              );
              if (!dec.ok) throw new ThermiteError(dec.code, dec.reason);
            }
          }
          const reqCampIds = filter.include.get("campaignId");
          if (reqCampIds && grant.scope.campaignIds) {
            for (const cid of reqCampIds) {
              if (!grant.scope.campaignIds.includes(cid)) {
                throw new ThermiteError("FORBIDDEN", "Campaign out of scope.");
              }
            }
          }
        }
        return streamLogsLive(req, res, {
          grant,
          callerKind: auth.callerKind,
          now,
          filter,
          record: opts.record,
          logIngestWriter: opts.logIngestWriter,
          llmExchangeStore: opts.llmExchangeStore,
          subscribeLiveDomainEvents: opts.subscribeLiveDomainEvents,
        });
      }
      if (key === "POST /v1/explorer/export") {
        const rawBody = await readJson(req);
        const allowBulkExport = Boolean(
          pluginHost?.getPlugin("distill-sft") ||
            pluginHost?.hasProvidedCapability("explorer.bulk_export"),
        );
        return await handleExplorerExport(req, res, {
          sql,
          authOpts: authOpts(),
          rawBody,
          record: opts.record,
          telemetryStore: opts.telemetryStore,
          getObservabilitySettings: opts.getObservabilitySettings,
          getPricingSettings: opts.getPricingSettings,
          now,
          allowBulkExport,
          ...(opts.exportMaxBytes !== undefined ? { maxBytes: opts.exportMaxBytes } : {}),
        });
      }
      if (key === "POST /v1/machines/preflight") {
        const { t } = await peekJoin(sql, await readObj(req), now());
        return send(200, { valid: true, label: t.label, expiresAt: t.expiresAt });
      }
      const putJobArt = method === "PUT" ? matchPath("/v1/jobs/:jobId/artifacts/:name", p) : null;
      if (putJobArt) {
        const rawAuth = Array.isArray(req.headers.authorization)
          ? req.headers.authorization[0]
          : req.headers.authorization;
        const authHdr = rawAuth?.trim() ?? "";
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHdr);
        const token = bearerMatch?.[1]?.trim() ?? "";
        if (!token) throw new ThermiteError("UNAUTHORIZED", "Bearer job token required.");
        if (token.startsWith("thm_tok_") || token.startsWith("thm_sess_")) {
          throw new ThermiteError(
            "FORBIDDEN",
            "API and session tokens cannot upload job artifacts; use a scoped job token.",
          );
        }
        if (!opts.jobTokens || !opts.record || !opts.attemptArtifacts) {
          throw new ThermiteError("INTERNAL", "Attempt artifact upload is not configured.");
        }
        const jobId = putJobArt.jobId ?? "";
        const name = putJobArt.name ?? "";
        const tokenInfo = opts.jobTokens.validateForJob(token, jobId);
        if (!tokenInfo || tokenInfo.hidden) {
          throw new ThermiteError("FORBIDDEN", "Invalid, expired, or mismatched job token.");
        }
        const job = opts.record.getState().jobs[jobId];
        if (!job) throw new ThermiteError("NOT_FOUND", `Job "${jobId}" not found.`);
        if (job.status === "finished") {
          throw new ThermiteError("FORBIDDEN", `Job "${jobId}" is already finished.`);
        }
        if (job.machineId !== tokenInfo.machineId) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Job token machineId does not match dispatched job.",
          );
        }
        const jobRoleOk =
          job.kind !== "worker_preview" &&
          (job.executionRole === "judge" || job.executionRole === "clean_room");
        const tokenRoleOk =
          tokenInfo.executionRole === "judge" || tokenInfo.executionRole === "clean_room";
        if (!jobRoleOk || !tokenRoleOk) {
          throw new ThermiteError(
            "FORBIDDEN",
            "Attempt artifact upload is restricted to judge and clean_room jobs.",
          );
        }
        if (!job.runId || !job.attemptId) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Attempt artifact upload requires an attempt-scoped job.",
          );
        }
        if (!Api.isValidAttemptArtifactName(name)) {
          throw new ThermiteError("VALIDATION_ERROR", `Invalid artifact filename "${name}".`);
        }
        const rawSha = Array.isArray(req.headers["x-thermite-sha256"])
          ? req.headers["x-thermite-sha256"][0]
          : req.headers["x-thermite-sha256"];
        const expectedSha256 = typeof rawSha === "string" ? rawSha.trim().toLowerCase() : "";
        if (!Api.ATTEMPT_ARTIFACT_SHA256_RE.test(expectedSha256)) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Missing or invalid X-Thermite-Sha256 header.",
          );
        }
        const rawMime = Array.isArray(req.headers["content-type"])
          ? req.headers["content-type"][0]
          : req.headers["content-type"];
        const bodyBuf = await readRawBody(req, Api.MAX_ATTEMPT_ARTIFACT_FILE_BYTES);
        const stored = await opts.attemptArtifacts.storeUpload({
          runId: job.runId,
          attemptId: job.attemptId,
          jobId,
          name,
          expectedSha256,
          ...(typeof rawMime === "string" ? { mime: rawMime } : {}),
          data: bodyBuf,
        });
        return send(201, {
          runId: stored.runId,
          attemptId: stored.attemptId,
          jobId: stored.jobId,
          name: stored.name,
          sha256: stored.sha256,
          bytes: stored.bytes,
          mime: stored.mime,
          createdAt: stored.createdAt,
        });
      }
      if (key === "POST /mcp") {
        try {
          const a = await authRequest(req);
          if (!a.grant) throw new ThermiteError("UNAUTHORIZED", "Auth required.");
          const r = await handleMcpRpc(await readJson(req), door, a);
          return send(r.status, r.body);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Internal error.";
          const e = isThermiteError(err) ? err : new ThermiteError("INTERNAL", msg);
          const c = MCP_ERR[e.code] ?? -32603;
          return send(e.status, rpcError(null, c, e.message, e.toJSON(), e.status).body);
        }
      }
      let best: { action: Api.ActionDef; params: StrMap; n: number } | null = null;
      for (const action of door.listActions()) {
        const params = action.http.method === method ? matchPath(action.http.path, p) : null;
        if (!params) continue;
        const n = action.http.path.split("/").filter((s) => s && !s.startsWith(":")).length;
        if (!best || n > best.n) best = { action, params, n };
      }
      if (best) {
        const rawAuth = await authRequest(req);
        const body =
          method === "GET" ? {} : await readObj(req, best.action.http.maxBodyBytes ?? MAX_BODY);
        let auth = rawAuth;
        if (best.action.name === "machines.enroll" && !rawAuth.grant) {
          const base = (await peekJoin(sql, body, rawAuth.nowMs)).auth;
          auth = rawAuth.viaWebPairing ? { ...base, viaWebPairing: true } : base;
        }
        const inp = stripLegacyActionInput(best.action.name, {
          ...coerceQuery(best.action, url.searchParams),
          ...body,
          ...best.params,
        });
        const out = await door.execute(best.action.name, inp, auth);
        if (
          best.action.name === "settings.update" ||
          best.action.name === "plugins.set_enabled" ||
          best.action.name === "plugins.install" ||
          best.action.name === "plugins.uninstall"
        ) {
          Ptl.invalidateActiveThemeCache(sql);
        }
        if (best.action.name === "providers.catalog") {
          return sendJsonArtifact(getProvidersCatalogArtifact(out), "private, max-age=300");
        }
        if (best.action.name === "attempts.artifact_get") {
          const art = out as Api.OutputOf<"attempts.artifact_get">;
          const etag = `"${art.sha256}"`;
          const cacheControl = "private, max-age=31536000, immutable";
          if (etagMatches(req.headers["if-none-match"], etag)) {
            res.writeHead(304, {
              etag,
              "cache-control": cacheControl,
              "x-thermite-sha256": art.sha256,
            });
            res.end();
            return true;
          }
          const wantJson =
            url.searchParams.get("format") === "json" ||
            req.headers["x-thermite-artifact-format"] === "json";
          if (wantJson) {
            return send(200, art, {
              etag,
              "cache-control": cacheControl,
              "x-thermite-sha256": art.sha256,
            });
          }
          const raw = Buffer.from(art.contentBase64, "base64");
          return writeEncodedResponse(req, res, {
            status: 200,
            body: raw,
            headers: {
              "content-type": art.mime,
              etag,
              "cache-control": cacheControl,
              "x-thermite-sha256": art.sha256,
              "x-content-type-options": "nosniff",
            },
            path: art.name,
          });
        }
        const status = best.action.http.status ?? 200;
        const headers = best.action.http.cacheControl
          ? { "cache-control": best.action.http.cacheControl }
          : undefined;
        return send(status, out, headers);
      }
      if (pluginHost && p.startsWith("/v1/plugins/")) {
        const matched = selectBestPluginEndpoint(
          pluginHost.routes.values(),
          p,
          (ep) => ep.method === method,
        );
        if (matched) {
          const { ep, params } = matched;
          const sendJupyterErr = (err: unknown) => {
            const msg = err instanceof Error ? err.message : "Internal error.";
            const e = isThermiteError(err)
              ? err
              : err instanceof z.ZodError
                ? new ThermiteError("VALIDATION_ERROR", "Validation failed.", {
                    issues: err.issues,
                  })
                : new ThermiteError("INTERNAL", msg);
            return send(e.status, {
              message: e.message,
              reason: e.code,
              error: e.toJSON(),
            });
          };
          const queryToken = url.searchParams.get("token") ?? undefined;
          let pluginAuth: Awaited<ReturnType<typeof authorizePluginEndpoint>>;
          try {
            pluginAuth = await authorizePluginEndpoint(
              req,
              sql,
              authOpts(),
              ep.auth,
              ep.pluginName,
              {
                acceptJupyterToken: ep.acceptJupyterToken === true,
                deferScopeToHandler: ep.deferScopeToHandler === true,
                ...(queryToken !== undefined ? { queryToken } : {}),
                authProvider: pluginHost?.getAuthProvider() ?? null,
              },
            );
          } catch (authErr) {
            if (ep.acceptJupyterToken === true) return sendJupyterErr(authErr);
            throw authErr;
          }
          const ac = new AbortController();
          res.on("close", () => ac.abort());
          const isThermyUpload =
            ep.pluginName === "thermy" && method === "POST" && ep.path === "/library/upload";
          const maxBodyBytes =
            ep.acceptJupyterToken === true
              ? MAX_JUPYTER_BODY
              : isThermyUpload
                ? MAX_THERMY_UPLOAD_BODY
                : MAX_BODY;
          let body: unknown;
          try {
            body =
              method === "GET" || method === "HEAD" ? undefined : await readJson(req, maxBodyBytes);
          } catch (bodyErr) {
            if (ep.acceptJupyterToken === true) return sendJupyterErr(bodyErr);
            throw bodyErr;
          }
          const [headers, query] = [flatHeaders(req), Object.fromEntries(url.searchParams)];
          const { signal } = ac;
          const isMutating =
            method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
          const shouldAudit =
            Boolean(pluginAuth?.grant) &&
            (ep.auth === "owner" ||
              (isMutating && typeof ep.auth === "object" && ep.auth !== null));
          const writePluginAudit = async (status: number, ok: boolean, errorCode?: S) => {
            if (!shouldAudit || !pluginAuth?.grant) return;
            const authLabel =
              ep.auth === "owner"
                ? "owner"
                : typeof ep.auth === "object" && ep.auth !== null
                  ? ep.auth.capability
                  : String(ep.auth ?? "unknown");
            const scope = {
              actor: pluginAuth.principalId,
              method,
              path: p,
              status,
              pluginName: ep.pluginName,
              auth: authLabel,
            };
            await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date(pluginAuth.nowMs).toISOString()},${`plugin.route.${ep.pluginName}`},${authLabel},${pluginAuth.principalId},${pluginAuth.grant.principalKind},${pluginAuth.grant.id},${ok},${errorCode ?? null},${JSON.stringify(scope)}::jsonb)`;
          };
          let out: Awaited<ReturnType<typeof ep.handler>>;
          try {
            const routeAuth = toRouteAuthMeta(pluginAuth);
            out = await ep.handler({
              method,
              path: p,
              headers,
              query,
              params,
              body,
              signal,
              ...(routeAuth ? { auth: routeAuth } : {}),
              ...(pluginAuth?.grant ? { grant: pluginAuth.grant } : {}),
            });
          } catch (handlerErr) {
            const errStatus = isThermiteError(handlerErr) ? handlerErr.status : 500;
            const errCode = isThermiteError(handlerErr) ? handlerErr.code : "INTERNAL";
            await writePluginAudit(errStatus, false, errCode).catch(() => {});
            if (ep.acceptJupyterToken === true) return sendJupyterErr(handlerErr);
            throw handlerErr;
          }
          await writePluginAudit(out.status, out.status < 400);
          if (out.body instanceof ReadableStream) {
            res.writeHead(out.status, out.headers);
            res.flushHeaders?.();
            const reader = (out.body as ReadableStream<Uint8Array>).getReader();
            const abortRead = () => {
              void reader.cancel().catch(() => undefined);
            };
            res.once("close", abortRead);
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done || res.writableEnded || res.destroyed) break;
                if (value && value.byteLength > 0) {
                  if (res.writableLength > SSE_BACKPRESSURE_CLOSE_BYTES) {
                    abortRead();
                    res.destroy();
                    break;
                  }
                  if (!res.write(value)) {
                    await waitForDrainOrClose(res);
                  }
                }
              }
            } catch {
              // Ignore stream read errors on client disconnect.
            } finally {
              res.off("close", abortRead);
              reader.releaseLock();
              if (!res.writableEnded && !res.destroyed) res.end();
            }
            return true;
          }
          if (typeof out.body !== "string" && !(out.body instanceof Uint8Array))
            return send(out.status, out.body ?? null, out.headers);
          return writeEncodedResponse(req, res, {
            status: out.status,
            body: out.body,
            headers: out.headers,
            path: p,
          });
        }
      }
      return false;
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return true;
      }
      const msg = err instanceof Error ? err.message : "Internal error.";
      const e = isThermiteError(err)
        ? err
        : err instanceof z.ZodError
          ? new ThermiteError("VALIDATION_ERROR", "Validation failed.", { issues: err.issues })
          : new ThermiteError("INTERNAL", msg);
      return send(e.status, { error: e.toJSON() });
    }
  };
}
