import { randomUUID } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import { createAnthropicMessagesFetch } from "@thermite/harness-libfx";
import type { ProviderAuthCoordinator } from "../../../providers/refresh.ts";
import { assertSafePublicHttpsUrl, type ResolveProviderHost } from "../../../providers/ssrf.ts";
import type { ProviderRecord, ProviderStore } from "../../../providers/store.ts";
import type { LlmExchangeStore } from "../../../telemetry/llm-store.ts";

export const THERMY_LLM_BRIDGE_HOST = "thermy-bridge.thermite.internal" as const;
export const THERMY_LLM_BRIDGE_ORIGIN = `https://${THERMY_LLM_BRIDGE_HOST}` as const;
export const THERMY_MANAGED_SENTINEL_KEY = "thermite-managed-in-memory" as const;

export function buildThermyProviderBaseUrl(providerId: string): string {
  return `${THERMY_LLM_BRIDGE_ORIGIN}/provider/${encodeURIComponent(providerId)}`;
}

export type ThermyLlmBridgeOptions = Readonly<{
  providerStore: ProviderStore;
  authCoordinator?: ProviderAuthCoordinator;
  llmStore?: LlmExchangeStore;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveProviderHost;
  getEffort?: () => string | undefined;
  now?: () => number;
  onLog?: (msg: string) => void;
}>;

const PROVIDER_PATH_RE = /^\/provider\/([^/]+)(\/.*)?$/;

function parseBridgeTarget(rawUrl: string): { providerId: string; suffix: string } | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.hostname !== THERMY_LLM_BRIDGE_HOST) return null;
  const match = PROVIDER_PATH_RE.exec(parsed.pathname);
  if (!match?.[1]) return null;
  return {
    providerId: decodeURIComponent(match[1]),
    suffix: `${match[2] ?? ""}${parsed.search}`,
  };
}

function defaultBaseUrlForKind(provider: ProviderRecord): string {
  if (provider.baseUrl?.trim()) return provider.baseUrl.replace(/\/+$/, "");
  switch (provider.kind) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "openai":
      return "https://api.openai.com/v1";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta/openai";
    default:
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Provider "${provider.id}" (${provider.kind}) has no baseUrl configured.`,
      );
  }
}

function extractModelId(init?: RequestInit): string {
  if (typeof init?.body !== "string") return "unknown";
  try {
    const parsed = JSON.parse(init.body) as { model?: unknown };
    return typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim()
      : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Creates an in-memory `fetch` interceptor passed to `createFxbot({ fetch })`.
 *
 * - Routes requests targeting `https://thermy-bridge.thermite.internal/provider/<id>/...`
 *   directly through Control's `ProviderAuthCoordinator`, `createAnthropicMessagesFetch`
 *   (prompt caching + extended thinking), and `thermite_llm_requests` (`role: "thermy"`).
 * - Stores ZERO real API keys or OAuth refresh tokens in `thermy_fxbot`.
 * - Enforces Control's strict public-IP SSRF check on any non-bridge outbound URL.
 */
export function createThermyLlmFetch(opts: ThermyLlmBridgeOptions): typeof fetch {
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const now = opts.now ?? (() => Date.now());

  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    const bridge = parseBridgeTarget(rawUrl);
    if (!bridge) {
      // Any non-bridge outbound fetch (e.g. remote HTTP/SSE MCP server) must pass SSRF checks.
      const safeUrl = await assertSafePublicHttpsUrl(rawUrl, {
        allowLoopback: false,
        ...(opts.resolveHost ? { resolveHost: opts.resolveHost } : {}),
      });
      return baseFetch(safeUrl, init);
    }

    const provider = await opts.providerStore.getProvider(bridge.providerId);
    if (!provider?.enabled) {
      throw new ThermiteError(
        "NOT_FOUND",
        `Thermy provider "${bridge.providerId}" is not configured or disabled.`,
      );
    }

    const realBase = defaultBaseUrlForKind(provider);
    const targetUrl = `${realBase}${bridge.suffix}`;
    const modelId = extractModelId(init);
    const startedAtMs = now();
    const requestId = `thermy_${randomUUID().slice(0, 16)}`;

    const executeWithAuth = async (forceRefresh: boolean): Promise<Response> => {
      const creds = opts.authCoordinator
        ? (await opts.authCoordinator.resolveFreshCredentials(provider, { forceRefresh })).creds
        : await opts.providerStore.resolveCredentials(provider.id);

      const headers = new Headers(init?.headers);
      // Strip any sentinel placeholder header set by fxbot.
      headers.delete("authorization");
      headers.delete("x-api-key");

      for (const [k, v] of Object.entries(provider.headers)) {
        headers.set(k, v);
      }

      const token = creds.accessToken ?? creds.apiKey;
      if (provider.apiShape === "anthropic_messages") {
        if (creds.apiKey) {
          headers.set("x-api-key", creds.apiKey);
        } else if (creds.accessToken) {
          headers.set("authorization", `Bearer ${creds.accessToken}`);
        }
        if (!headers.has("anthropic-version")) {
          headers.set("anthropic-version", "2023-06-01");
        }
      } else if (token) {
        headers.set("authorization", `Bearer ${token}`);
      }

      const nextInit: RequestInit = { ...init, headers };
      if (provider.apiShape === "anthropic_messages") {
        const effort = opts.getEffort?.();
        const anthFetch = createAnthropicMessagesFetch((u, i) => baseFetch(u, i), {
          ...(effort ? { effort } : {}),
          ...(opts.onLog ? { onError: opts.onLog } : {}),
        });
        return anthFetch(targetUrl, nextInit);
      }

      return baseFetch(targetUrl, nextInit);
    };

    let response: Response;
    let retryAttempt = 0;
    let errorMessage: string | null = null;
    try {
      response = await executeWithAuth(false);
      if (
        (response.status === 401 || response.status === 403) &&
        opts.authCoordinator &&
        provider.authKind !== "api_key"
      ) {
        retryAttempt = 1;
        await response.body?.cancel().catch(() => undefined);
        response = await executeWithAuth(true);
      }
      if (response.ok) {
        await opts.authCoordinator?.recordSuccess(provider.id).catch(() => undefined);
      } else {
        errorMessage = `HTTP ${response.status}`;
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      await opts.authCoordinator?.recordFailure(provider.id, err).catch(() => undefined);
      opts.llmStore?.record({
        requestId,
        runId: "thermy",
        role: "thermy",
        sessionId: "thermy",
        providerId: provider.id,
        modelId,
        apiShape: provider.apiShape,
        purpose: "thermy",
        retryAttempt,
        httpStatus: null,
        startedAtMs,
        ttftMs: null,
        durationMs: Math.max(0, now() - startedAtMs),
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        stopReason: null,
        errorMessage,
        requestBody: null,
        responseBody: null,
      });
      throw err;
    }

    opts.llmStore?.record({
      requestId,
      runId: "thermy",
      role: "thermy",
      sessionId: "thermy",
      providerId: provider.id,
      modelId,
      apiShape: provider.apiShape,
      purpose: "thermy",
      retryAttempt,
      httpStatus: response.status,
      startedAtMs,
      ttftMs: null,
      durationMs: Math.max(0, now() - startedAtMs),
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      stopReason: null,
      errorMessage,
      requestBody: null,
      responseBody: null,
    });

    return response;
  };
}
