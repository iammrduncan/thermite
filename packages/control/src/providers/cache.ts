import {
  getProviderCatalogEntry,
  type ProbeOptions,
  type ProbeProviderModelsResult,
  type ProviderModelInfo,
  type ProviderProbeSpec,
  probeProviderModels,
} from "./catalog.ts";
import { isHttpUnauthorizedError, type ProviderAuthCoordinator } from "./refresh.ts";
import type { ResolveProviderHost } from "./ssrf.ts";
import type { ProviderCredentials, ProviderRecord } from "./store.ts";

type S = string;
type R<T> = Readonly<T>;
export const DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MODEL_CACHE_ERROR_TTL_MS = 15 * 1000;
export type ProviderModelsSource = "live" | "cache" | "stale" | "static";
export type ProviderModelsResult = R<{
  providerId: S;
  models: readonly ProviderModelInfo[];
  source: ProviderModelsSource;
  cachedAt: S;
  stale?: boolean;
  warning?: S;
}>;
export type ProviderModelProbeFn = (
  spec: ProviderProbeSpec,
  opts?: ProbeOptions,
) => Promise<ProbeProviderModelsResult>;
type Co1 = { successTtlMs?: number; errorTtlMs?: number; now?: () => number };
type Co2 = { fetch?: typeof fetch; resolveHost?: ResolveProviderHost; timeoutMs?: number };
export type ProviderModelCacheOptions = R<Co1 & Co2>;
type Go1 = {
  refresh?: boolean;
  probeFn?: ProviderModelProbeFn;
  signal?: AbortSignal;
  authCoordinator?: ProviderAuthCoordinator;
};
export type GetProviderModelsOptions = R<Go1 & Co2>;
export type ProviderModelCache = R<{
  getModels(
    provider: ProviderRecord,
    resolveCredentials: (providerId: S) => Promise<ProviderCredentials>,
    opts?: GetProviderModelsOptions,
  ): Promise<ProviderModelsResult>;
  peekModels(providerId: S): readonly ProviderModelInfo[] | undefined;
  invalidate(providerId: S): void;
  invalidateAll(): void;
}>;
type CacheEntry = {
  liveModels?: readonly ProviderModelInfo[];
  liveAt?: number;
  errorAt?: number;
  errorWarning?: S;
};
const MAX_WARNING_LEN = 200;
const FALLBACK_WARNING = "Could not fetch live models from provider.";
const iso = (ts: number) => new Date(ts).toISOString();
const cfgCw = (cfg: R<Record<S, unknown>>) =>
  typeof cfg.contextWindow === "number" &&
  Number.isInteger(cfg.contextWindow) &&
  cfg.contextWindow > 0
    ? cfg.contextWindow
    : undefined;

function pinnedIds(p: ProviderRecord): S[] {
  const out: S[] = [];
  const add = (v: unknown) => {
    const id = typeof v === "string" ? v.trim() : "";
    if (id && !out.includes(id)) out.push(id);
  };
  add(p.config.defaultModel);
  if (Array.isArray(p.config.modelIds)) for (const m of p.config.modelIds) add(m);
  return out;
}

function mergeModels(
  base: readonly ProviderModelInfo[],
  p: ProviderRecord,
  includeCatalog: boolean,
) {
  const out = [...base];
  const seen = new Set(out.map((m) => m.id));
  const cw = cfgCw(p.config);
  const add = (id: S, applyCw: boolean) => {
    const t = id.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push({ id: t, ...(applyCw && cw ? { contextWindow: cw } : {}) });
  };
  for (const id of pinnedIds(p)) add(id, true);
  if (includeCatalog)
    for (const id of getProviderCatalogEntry(p.kind)?.defaultModels ?? []) add(id, false);
  return out;
}

export function sanitizeProviderWarning(err: unknown, creds?: ProviderCredentials): S {
  let msg = err instanceof Error ? err.message : String(err ?? "");
  for (const s of [creds?.apiKey, creds?.accessToken, creds?.refreshToken, creds?.serviceAccount]) {
    if (typeof s === "string" && s.length >= 4) msg = msg.split(s).join("[redacted]");
  }
  msg = msg
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|x-api-key|token|secret)\s*[:=]\s*["']?[^\s"',;]+/gi,
      "$1=[redacted]",
    )
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g, "[redacted]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[bp]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g,
      "[redacted]",
    )
    .replace(/https?:\/\/[^/\s@]+@/gi, "https://[redacted]@")
    .replace(/\s+/g, " ")
    .trim();
  if (!msg) return FALLBACK_WARNING;
  return msg.length > MAX_WARNING_LEN ? `${msg.slice(0, MAX_WARNING_LEN - 1)}…` : msg;
}

export function createProviderModelCache(
  cacheOpts?: ProviderModelCacheOptions,
): ProviderModelCache {
  const successTtlMs = cacheOpts?.successTtlMs ?? DEFAULT_MODEL_CACHE_SUCCESS_TTL_MS;
  const errorTtlMs = cacheOpts?.errorTtlMs ?? DEFAULT_MODEL_CACHE_ERROR_TTL_MS;
  const now = cacheOpts?.now ?? (() => Date.now());
  const entries = new Map<S, CacheEntry>();
  const epochs = new Map<S, number>();
  let globalEpoch = 0;
  const curEpoch = (id: S) => `${globalEpoch}:${epochs.get(id) ?? 0}`;
  const fallback = (
    p: ProviderRecord,
    e: CacheEntry | undefined,
    at: number,
    warning: S,
  ): ProviderModelsResult =>
    e?.liveModels?.length
      ? {
          providerId: p.id,
          models: mergeModels(e.liveModels, p, false),
          source: "stale",
          cachedAt: iso(e.liveAt ?? at),
          stale: true,
          warning,
        }
      : {
          providerId: p.id,
          models: mergeModels([], p, true),
          source: "static",
          cachedAt: iso(at),
          stale: true,
          warning,
        };

  return {
    async getModels(p, resolveCredentials, opts) {
      const t = now();
      const cat = getProviderCatalogEntry(p.kind);
      if (cat?.models === "typed" || cat?.models === "none")
        return {
          providerId: p.id,
          models: mergeModels([], p, true),
          source: "static",
          cachedAt: iso(t),
        };
      const entry = entries.get(p.id);
      if (!opts?.refresh && entry) {
        if (entry.errorAt !== undefined) {
          if (t - entry.errorAt < errorTtlMs)
            return fallback(p, entry, entry.errorAt, entry.errorWarning ?? FALLBACK_WARNING);
        } else if (
          entry.liveModels !== undefined &&
          entry.liveAt !== undefined &&
          t - entry.liveAt < successTtlMs
        )
          return {
            providerId: p.id,
            models: mergeModels(entry.liveModels, p, false),
            source: "cache",
            cachedAt: iso(entry.liveAt),
          };
      }
      const startEpoch = curEpoch(p.id);
      let creds: ProviderCredentials | undefined;
      const auth = opts?.authCoordinator;
      const fetchImpl = opts?.fetch ?? cacheOpts?.fetch;
      const resolveHost = opts?.resolveHost ?? cacheOpts?.resolveHost;
      const timeoutMs = opts?.timeoutMs ?? cacheOpts?.timeoutMs;
      const probeWith = (c: ProviderCredentials) => {
        const spec: ProviderProbeSpec = {
          kind: p.kind,
          authKind: p.authKind,
          apiShape: p.apiShape,
          ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
          ...(Object.keys(p.headers).length ? { headers: p.headers } : {}),
          ...(c.apiKey ? { apiKey: c.apiKey } : {}),
          ...(c.accessToken ? { accessToken: c.accessToken } : {}),
          ...(c.accountId ? { accountId: c.accountId } : {}),
        };
        return (opts?.probeFn ?? probeProviderModels)(spec, {
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
          ...(resolveHost ? { resolveHost } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
      };
      try {
        if (auth) {
          const fresh = await auth.resolveFreshCredentials(p, {
            ...(fetchImpl ? { fetch: fetchImpl } : {}),
            ...(opts?.signal ? { signal: opts.signal } : {}),
          });
          creds = fresh.creds;
        } else {
          creds = await resolveCredentials(p.id);
        }
        let probed: ProbeProviderModelsResult;
        try {
          probed = await probeWith(creds);
        } catch (probeErr) {
          if (auth && isHttpUnauthorizedError(probeErr) && auth.canRefresh(p, creds)) {
            const retried = await auth.resolveFreshCredentials(p, {
              forceRefresh: true,
              failedAccessToken: creds.accessToken,
              ...(fetchImpl ? { fetch: fetchImpl } : {}),
              ...(opts?.signal ? { signal: opts.signal } : {}),
            });
            creds = retried.creds;
            probed = await probeWith(creds);
          } else {
            throw probeErr;
          }
        }
        await auth?.recordSuccess(p.id);
        const doneAt = now();
        if (curEpoch(p.id) === startEpoch)
          entries.set(p.id, { liveModels: probed.models, liveAt: doneAt });
        return {
          providerId: p.id,
          models: mergeModels(probed.models, p, false),
          source: "live",
          cachedAt: iso(doneAt),
        };
      } catch (err) {
        await auth?.recordFailure(p.id, err, creds);
        const [failAt, warning] = [now(), sanitizeProviderWarning(err, creds)];
        const next: CacheEntry = {
          ...(entry?.liveModels !== undefined
            ? { liveModels: entry.liveModels, liveAt: entry.liveAt }
            : {}),
          errorAt: failAt,
          errorWarning: warning,
        };
        if (curEpoch(p.id) === startEpoch) entries.set(p.id, next);
        return fallback(p, next, failAt, warning);
      }
    },
    peekModels(id) {
      const live = entries.get(id)?.liveModels;
      return live ? [...live] : undefined;
    },
    invalidate(id) {
      entries.delete(id);
      epochs.set(id, (epochs.get(id) ?? 0) + 1);
    },
    invalidateAll() {
      entries.clear();
      epochs.clear();
      globalEpoch += 1;
    },
  };
}
