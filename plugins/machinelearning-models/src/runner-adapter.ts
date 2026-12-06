import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidSafeVolumeName } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { ArtifactStorageTarget } from "@thermite/core/machine";
import type {
  PreparedRuntimeArtifact,
  RuntimeArtifactCacheStats,
  RuntimeArtifactInfo,
  RuntimeArtifactPrepareContext,
  RuntimeArtifactPrepareRequest,
  RuntimeArtifactProvider,
  RuntimeArtifactPruneOptions,
  RuntimeArtifactPruneResult,
  RuntimeArtifactVolumeStageSpec,
} from "@thermite/core/plugin";
import { type ArtifactManifestFile, createCasCache } from "./cas-cache.ts";
import { downloadFileWithVerify, type ResolvedDownloadSource } from "./fetcher.ts";
import {
  computeManifestDigest,
  HF_API_BASE,
  parseHfSource,
  type ResolvedModelMetadata,
  resolveDirectUrlModel,
  resolveHfModel,
} from "./hf-client.ts";
import { type ResolvedLocalArtifact, scanLocalModels } from "./scanner.ts";
import {
  assertSafeRelPath,
  assertValidSlug,
  type ResolveHost,
  redactSecrets,
  TRUSTED_HF_CDN_HOSTS,
} from "./ssrf.ts";
import {
  createVolumeInventory,
  ML_VOLUME_DISCOVERY_FILTER,
  type OciVolumeInfo,
  parseTrackedVolumeFromOci,
  stageArtifactIntoVolume,
  volumeNameForDigest,
} from "./volume-staging.ts";

export const MAX_HEARTBEAT_ARTIFACTS = 200;
export const DEFAULT_LIST_REFRESH_TTL_MS = 60_000;

export type RunnerArtifactProviderContext = Readonly<{
  workRoot?: string;
  artifactCacheDir?: string;
  machineId?: string;
  controlUrl?: string;
  storageTarget?: ArtifactStorageTarget;
  wallBoundary?: string;
  maxArtifactCacheGb?: number;
  minFreeDiskGb?: number;
  requireSha256?: boolean;
  scanRoots?: readonly string[];
  includeDefaultHfHome?: boolean;
  includeDefaultOllama?: boolean;
  refreshTtlMs?: number;
  helperImage?: string;
  settings?: Readonly<Record<string, unknown>>;
  policy?: Readonly<Record<string, unknown>>;
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  allowHttp?: boolean;
  hfApiBase?: string;
  stageIntoVolume?: (opts: RuntimeArtifactVolumeStageSpec) => Promise<void>;
  removeVolume?: (volumeName: string) => Promise<void>;
  listVolumes?: (
    filterLabels?: Readonly<Record<string, string>>,
  ) => Promise<readonly OciVolumeInfo[]>;
  now?: () => number;
}>;

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      }
    } catch {
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function parseBoolSetting(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const low = raw.trim().toLowerCase();
    if (low === "true" || low === "1") return true;
    if (low === "false" || low === "0") return false;
  }
  return fallback;
}

function parseNumSetting(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function pickControlUrl(runnerUrl?: string, reqUrl?: string): string | undefined {
  const own = runnerUrl?.trim();
  if (own) return own;
  const fallback = reqUrl?.trim();
  return fallback || undefined;
}

function encodeRelPath(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function formatFetchError(prefix: string, err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  let extra = "";
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    extra =
      typeof code === "string" && !cause.message.includes(code)
        ? `${code}: ${cause.message}`
        : cause.message;
  } else if (cause !== undefined && cause !== null) {
    extra = String(cause);
  }
  const detail = extra && extra !== base ? `${base} (${extra})` : base;
  return redactSecrets(`${prefix}: ${detail}`);
}

export function createRunnerArtifactProvider(
  ctx: RunnerArtifactProviderContext = {},
): RuntimeArtifactProvider {
  const now = ctx.now ?? Date.now;
  const settings = ctx.settings ?? {};
  let storageTarget: ArtifactStorageTarget =
    ctx.storageTarget ??
    (settings.defaultStorageTarget === "runner_host" ? "runner_host" : "container_volume");
  const maxArtifactCacheGb =
    ctx.maxArtifactCacheGb ?? parseNumSetting(settings.maxArtifactCacheGb, 200);
  const minFreeDiskGb = ctx.minFreeDiskGb ?? parseNumSetting(settings.minFreeDiskGb, 10);
  const requireSha256 = ctx.requireSha256 ?? parseBoolSetting(settings.requireSha256, true);
  const scanRoots = ctx.scanRoots ?? parseStringArray(settings.scanRoots);
  const refreshTtlMs = Math.max(1_000, ctx.refreshTtlMs ?? DEFAULT_LIST_REFRESH_TTL_MS);

  const cacheDir =
    ctx.artifactCacheDir ??
    join(ctx.workRoot ?? join(tmpdir(), "thermite-runner"), "artifacts", "machinelearning-models");

  const cas = createCasCache({
    cacheDir,
    maxCacheGb: maxArtifactCacheGb,
    minFreeDiskGb,
    now,
  });
  const volumes = createVolumeInventory({ maxCacheGb: maxArtifactCacheGb, now });

  let localArtifacts: readonly RuntimeArtifactInfo[] = [];
  let localResolvedPaths: ReadonlyMap<string, ResolvedLocalArtifact> = new Map();
  let cachedList: readonly RuntimeArtifactInfo[] = [];
  let lastRefreshMs = 0;
  let refreshInFlight: Promise<void> | null = null;
  let volumesDiscovered = false;
  let volumeDiscoveryInFlight: Promise<void> | null = null;

  async function ensureVolumesDiscovered(force = false): Promise<void> {
    if (storageTarget !== "container_volume" || typeof ctx.listVolumes !== "function") {
      volumesDiscovered = true;
      return;
    }
    if (!force && volumesDiscovered) return;
    if (!force && volumeDiscoveryInFlight) return volumeDiscoveryInFlight;
    const task = (async () => {
      try {
        const listed = await ctx.listVolumes?.(ML_VOLUME_DISCOVERY_FILTER);
        if (listed && listed.length > 0) {
          const ts = now();
          const parsed = listed
            .map((v) => parseTrackedVolumeFromOci(v, ts))
            .filter((rec): rec is NonNullable<typeof rec> => rec !== null);
          if (parsed.length > 0) volumes.hydrate(parsed);
        }
      } catch {
        // Best-effort discovery: never crash runner startup if OCI engine is momentarily busy.
      } finally {
        volumesDiscovered = true;
      }
    })().finally(() => {
      if (volumeDiscoveryInFlight === task) volumeDiscoveryInFlight = null;
    });
    volumeDiscoveryInFlight = task;
    return task;
  }

  function prioritizeAndCap(items: readonly RuntimeArtifactInfo[]): readonly RuntimeArtifactInfo[] {
    const byName = new Map<string, RuntimeArtifactInfo>();
    for (const item of items) {
      const prev = byName.get(item.name);
      if (!prev || item.source === "cached") byName.set(item.name, item);
    }
    const sorted = [...byName.values()].sort((a, b) => {
      const aActive = (a.activeRuns ?? 0) > 0 ? 1 : 0;
      const bActive = (b.activeRuns ?? 0) > 0 ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aPinned = a.tags?.includes("pinned") ? 1 : 0;
      const bPinned = b.tags?.includes("pinned") ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0);
    });
    return sorted.slice(0, MAX_HEARTBEAT_ARTIFACTS);
  }

  async function rebuildCache(doDiskScan: boolean): Promise<readonly RuntimeArtifactInfo[]> {
    if (storageTarget === "container_volume") {
      // Zero host-FS reads or scanRoots in container_volume mode; rediscover OCI volumes on boot/scan!
      await ensureVolumesDiscovered(doDiskScan);
      cachedList = prioritizeAndCap(volumes.listArtifacts());
      lastRefreshMs = now();
      return cachedList;
    }

    const cached = await cas.listCachedArtifacts();
    if (
      doDiskScan &&
      (scanRoots.length > 0 || ctx.includeDefaultHfHome || ctx.includeDefaultOllama)
    ) {
      const scanned = await scanLocalModels({
        scanRoots,
        includeDefaultHfHome: ctx.includeDefaultHfHome,
        includeDefaultOllama: ctx.includeDefaultOllama,
      });
      localArtifacts = scanned.artifacts;
      localResolvedPaths = scanned.resolvedPaths;
    }
    cachedList = prioritizeAndCap([...cached, ...localArtifacts]);
    lastRefreshMs = now();
    return cachedList;
  }

  async function resolveManifestViaBroker(
    controlUrl: string,
    prepToken: string,
    payload: {
      jobId: string;
      machineId: string;
      slug: string;
      repoId: string;
      revision?: string;
      files?: readonly string[];
    },
  ): Promise<ResolvedModelMetadata & { gatedKnown: boolean }> {
    const baseFetch = ctx.fetch ?? fetch;
    const url = `${controlUrl.replace(/\/+$/, "")}/v1/plugins/machinelearning-models/broker/manifest`;
    let res: Response;
    try {
      res = await baseFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${prepToken}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new ThermiteError(
        "INTERNAL",
        formatFetchError("Control broker manifest fetch failed", err),
      );
    }
    if (!res.ok) {
      throw new ThermiteError(
        res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "INTERNAL",
        redactSecrets(`Control broker manifest resolve failed (HTTP ${res.status}).`),
      );
    }
    const body = (await res.json()) as {
      repoId?: string;
      revision?: string;
      commitSha?: string;
      gated?: boolean;
      format?: ResolvedModelMetadata["format"];
      hasPickleWeights?: boolean;
      totalBytes?: number;
      manifestDigest?: string;
      files?: ResolvedModelMetadata["files"];
    };
    const files = Array.isArray(body.files) ? body.files : [];
    const commitSha = body.commitSha ?? body.revision;
    const manifestDigest = body.manifestDigest ?? computeManifestDigest(files, commitSha);
    const gatedKnown = typeof body.gated === "boolean";
    return {
      sourceKind: "huggingface",
      repoId: body.repoId ?? payload.repoId,
      revision: body.revision ?? payload.revision ?? "main",
      ...(commitSha ? { commitSha } : {}),
      gated: gatedKnown ? Boolean(body.gated) : true,
      gatedKnown,
      tokenConfigured: true,
      format: body.format ?? "unknown",
      hasPickleWeights: Boolean(body.hasPickleWeights),
      totalBytes: Number(body.totalBytes ?? files.reduce((s, f) => s + f.sizeBytes, 0)),
      manifestDigest,
      suggestedSlug: payload.slug,
      suggestedTarget: `/models/${payload.slug.replace(/^ml\//, "")}`,
      files,
    };
  }

  async function resolveViaBroker(
    controlUrl: string,
    prepToken: string,
    payload: {
      jobId: string;
      machineId: string;
      slug: string;
      repoId: string;
      commitSha: string;
      path: string;
    },
  ): Promise<ResolvedDownloadSource> {
    const baseFetch = ctx.fetch ?? fetch;
    const url = `${controlUrl.replace(/\/+$/, "")}/v1/plugins/machinelearning-models/broker/resolve`;
    let res: Response;
    try {
      res = await baseFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${prepToken}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new ThermiteError(
        "INTERNAL",
        formatFetchError("Control broker resolve fetch failed", err),
      );
    }
    if (!res.ok) {
      throw new ThermiteError(
        res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "INTERNAL",
        redactSecrets(`Control broker resolve failed (HTTP ${res.status}).`),
      );
    }
    const body = (await res.json()) as {
      mode?: string;
      url?: string;
      contentBase64?: string;
      sha256?: string;
    };
    if (body.mode === "redirect" && typeof body.url === "string") {
      return { mode: "redirect", url: body.url };
    }
    if (body.mode === "inline" && typeof body.contentBase64 === "string") {
      return {
        mode: "inline",
        content: new Uint8Array(Buffer.from(body.contentBase64, "base64")),
        ...(body.sha256 ? { sha256: body.sha256 } : {}),
      };
    }
    throw new ThermiteError("INTERNAL", "Control broker returned unrecognized resolve payload.");
  }

  async function probePublicHfFile(url: string, signal?: AbortSignal): Promise<boolean> {
    const baseFetch = ctx.fetch ?? fetch;
    try {
      const res = await baseFetch(url, {
        method: "HEAD",
        redirect: "manual",
        signal,
      });
      void res.body?.cancel().catch(() => undefined);
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    }
  }

  const provider: RuntimeArtifactProvider = {
    id: "machinelearning-models",
    version: "1.0.0",
    schemes: ["hf", "huggingface", "https"],
    mountPrefixes: ["/models/"],
    storageTargets: ["container_volume", "runner_host"],

    async listArtifacts(): Promise<readonly RuntimeArtifactInfo[]> {
      // On first boot in container_volume mode, await single-flight OCI volume rediscovery
      // so the very first heartbeat reports previously staged volumes.
      if (storageTarget === "container_volume" && !volumesDiscovered) {
        await ensureVolumesDiscovered(false);
        cachedList = prioritizeAndCap(volumes.listArtifacts());
        lastRefreshMs = now();
        return cachedList;
      }
      // Strictly < 5 ms fast in-memory return; async background refresh on TTL expiry.
      if (now() - lastRefreshMs >= refreshTtlMs && !refreshInFlight) {
        refreshInFlight = rebuildCache(true)
          .catch(() => undefined)
          .then(() => {
            refreshInFlight = null;
          });
      }
      return cachedList;
    },

    async resolveArtifact(
      name: string,
    ): Promise<Readonly<{ hostPath: string; kind: "file" | "dir" }> | null> {
      const validSlug = assertValidSlug(name);
      if (storageTarget === "container_volume") {
        // container_volume mode never exposes raw host paths.
        return null;
      }
      const cached = await cas.getSnapshot(validSlug);
      if (cached) {
        await cas.touchSnapshot(validSlug);
        return { hostPath: cached.hostPath, kind: "dir" };
      }
      const local = localResolvedPaths.get(validSlug);
      return local ?? null;
    },

    async prepareArtifact(
      req: RuntimeArtifactPrepareRequest,
      prepCtx: RuntimeArtifactPrepareContext,
    ): Promise<PreparedRuntimeArtifact | null> {
      const slug = assertValidSlug(req.mount.artifact);
      const effectiveStorage = req.storageTarget ?? storageTarget;
      const baseEnv: Record<string, string> = {
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        ...(req.mount.env ? { [req.mount.env]: req.mount.target } : {}),
      };

      const emitProgress = (
        stage: "pending" | "downloading" | "verifying" | "cached" | "failed",
        bytesDone: number,
        bytesTotal: number,
        extra?: { rateBps?: number; digest?: string; detail?: string },
      ) => {
        if (prepCtx.onProgress) {
          prepCtx.onProgress({
            artifact: slug,
            stage,
            bytesDone,
            bytesTotal,
            ...(extra?.rateBps !== undefined ? { rateBps: extra.rateBps } : {}),
            ...(extra?.digest ? { digest: extra.digest } : {}),
            ...(extra?.detail ? { detail: redactSecrets(extra.detail) } : {}),
          });
        } else {
          prepCtx.onLine?.(
            `[prepare_runtime] stage=prepare_artifacts artifact=${slug} provider=machinelearning-models artifactStage=${stage} storageTarget=${effectiveStorage} bytesDone=${bytesDone} bytesTotal=${bytesTotal}${extra?.rateBps !== undefined ? ` rateBps=${extra.rateBps}` : ""}${extra?.digest ? ` digest=${extra.digest}` : ""}`,
          );
        }
      };

      // 1. Check local / cached fast-path first
      if (effectiveStorage === "runner_host") {
        const existingSnap = await cas.getSnapshot(slug);
        if (existingSnap && (!req.mount.digest || existingSnap.entry.digest === req.mount.digest)) {
          await cas.touchSnapshot(slug);
          const release = cas.acquireRef(slug, existingSnap.entry.digest);
          emitProgress("cached", existingSnap.entry.sizeBytes, existingSnap.entry.sizeBytes, {
            digest: existingSnap.entry.digest,
          });
          await rebuildCache(false);
          return {
            kind: "dir",
            hostPath: existingSnap.hostPath,
            digest: existingSnap.entry.digest,
            ...(existingSnap.entry.revision ? { revision: existingSnap.entry.revision } : {}),
            cacheHit: true,
            env: baseEnv,
            release: async () => {
              await release();
              await rebuildCache(false);
            },
          };
        }
        const local = localResolvedPaths.get(slug);
        if (local && !req.mount.source) {
          emitProgress("cached", 0, 0);
          return {
            kind: local.kind,
            hostPath: local.hostPath,
            cacheHit: true,
            env: baseEnv,
            release: async () => {},
          };
        }
      } else {
        await ensureVolumesDiscovered(false);
        const existingVol = volumes.get(slug);
        if (existingVol && (!req.mount.digest || existingVol.digest === req.mount.digest)) {
          const release = volumes.acquireRef(slug, existingVol.volumeName);
          emitProgress("cached", existingVol.sizeBytes, existingVol.sizeBytes, {
            digest: existingVol.digest,
          });
          await rebuildCache(false);
          return {
            kind: "volume",
            volumeName: existingVol.volumeName,
            digest: existingVol.digest,
            ...(existingVol.revision ? { revision: existingVol.revision } : {}),
            cacheHit: true,
            env: baseEnv,
            release: async () => {
              await release();
              await rebuildCache(false);
            },
          };
        }
      }

      // 2. Resolve source metadata (HF repo or direct HTTPS URL)
      const source = req.mount.source?.trim();
      if (!source) {
        return null;
      }

      emitProgress("pending", 0, 0);
      const hfParsed = parseHfSource(source);
      const directUrl = source.startsWith("url:")
        ? source.slice(4).trim()
        : source.startsWith("https://") && !hfParsed
          ? source
          : undefined;

      const hfBase = (ctx.hfApiBase ?? HF_API_BASE).replace(/\/+$/, "");
      const controlUrlForManifest = pickControlUrl(ctx.controlUrl, req.controlUrl);
      let resolved: ResolvedModelMetadata;
      let manifestGatedKnown = true;
      if (hfParsed && req.prepToken && controlUrlForManifest) {
        const brokerResolved = await resolveManifestViaBroker(
          controlUrlForManifest,
          req.prepToken,
          {
            jobId: req.jobId,
            machineId: ctx.machineId ?? "",
            slug,
            repoId: hfParsed.repoId,
            revision: req.mount.revision ?? hfParsed.revision ?? "main",
            ...(req.mount.files && req.mount.files.length > 0 ? { files: req.mount.files } : {}),
          },
        );
        resolved = brokerResolved;
        manifestGatedKnown = brokerResolved.gatedKnown;
      } else if (hfParsed) {
        resolved = await resolveHfModel(
          {
            repoId: hfParsed.repoId,
            revision: req.mount.revision ?? hfParsed.revision ?? "main",
            files: req.mount.files,
          },
          {
            fetch: ctx.fetch,
            resolveHost: ctx.resolveHost,
            apiBase: hfBase,
            allowHttp: ctx.allowHttp,
          },
        );
      } else if (directUrl) {
        const expectedSha = req.mount.digest?.startsWith("sha256:")
          ? req.mount.digest.slice(7)
          : undefined;
        resolved = await resolveDirectUrlModel(
          { url: directUrl, ...(expectedSha ? { expectedSha256: expectedSha } : {}) },
          { fetch: ctx.fetch, resolveHost: ctx.resolveHost, allowHttp: ctx.allowHttp },
        );
      } else {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Unsupported model source "${redactSecrets(source)}".`,
        );
      }

      const targetDigest = req.mount.digest ?? resolved.manifestDigest;
      const totalBytes = resolved.totalBytes;

      // 3A. container_volume staging path
      if (effectiveStorage === "container_volume") {
        const stageFn = prepCtx.stageIntoVolume ?? ctx.stageIntoVolume;
        const volumeName = volumeNameForDigest(targetDigest);
        if (!isValidSafeVolumeName(volumeName)) {
          throw new ThermiteError("VALIDATION_ERROR", `Unsafe volume name "${volumeName}".`);
        }

        let stageFiles: Array<{
          path: string;
          sizeBytes: number;
          sha256: string | null;
          directUrl?: string;
          inlineBase64?: string;
        }> = resolved.files.map((f) => {
          const safePath = assertSafeRelPath(f.path);
          return {
            path: safePath,
            sizeBytes: f.sizeBytes,
            sha256: f.sha256,
            ...(resolved.sourceKind === "url" && resolved.sourceUrl
              ? { directUrl: resolved.sourceUrl }
              : resolved.repoId && resolved.commitSha
                ? {
                    directUrl: `${hfBase}/${resolved.repoId}/resolve/${resolved.commitSha}/${encodeRelPath(safePath)}`,
                  }
                : {}),
          };
        });

        let useBrokerResolve = false;
        const canUseBroker = Boolean(
          resolved.sourceKind === "huggingface" &&
            req.prepToken &&
            controlUrlForManifest &&
            resolved.repoId &&
            resolved.commitSha,
        );
        if (canUseBroker) {
          let isGated = resolved.gated;
          if (!manifestGatedKnown && stageFiles[0]?.directUrl) {
            const isPublic = await probePublicHfFile(stageFiles[0].directUrl, prepCtx.signal);
            if (isPublic) isGated = false;
          }
          if (isGated) {
            if (manifestGatedKnown) {
              // Pre-resolve gated files on the runner host so the ephemeral helper container
              // never needs Tailscale MagicDNS / P2P loopback access to Control.
              const resolvedStageFiles = [...stageFiles];
              const concurrency = 4;
              let cursor = 0;
              const workers = Array.from(
                { length: Math.min(concurrency, resolvedStageFiles.length) },
                async () => {
                  while (cursor < resolvedStageFiles.length) {
                    const idx = cursor++;
                    const entry = resolvedStageFiles[idx];
                    if (!entry) continue;
                    const src = await resolveViaBroker(
                      controlUrlForManifest as string,
                      req.prepToken as string,
                      {
                        jobId: req.jobId,
                        machineId: ctx.machineId ?? "",
                        slug,
                        repoId: resolved.repoId as string,
                        commitSha: resolved.commitSha as string,
                        path: entry.path,
                      },
                    );
                    if (src.mode === "redirect") {
                      resolvedStageFiles[idx] = { ...entry, directUrl: src.url };
                    } else {
                      resolvedStageFiles[idx] = {
                        ...entry,
                        directUrl: undefined,
                        inlineBase64: Buffer.from(src.content).toString("base64"),
                        ...(src.sha256 && !entry.sha256 ? { sha256: src.sha256 } : {}),
                      };
                    }
                  }
                },
              );
              await Promise.all(workers);
              stageFiles = resolvedStageFiles;
            } else {
              // Legacy fallback when broker/manifest omitted gated flag and unauthenticated probe failed
              useBrokerResolve = true;
            }
          }
        }

        emitProgress("downloading", 0, totalBytes, { digest: targetDigest });
        await stageArtifactIntoVolume(
          req,
          { ...prepCtx, stageIntoVolume: stageFn },
          {
            slug,
            digest: targetDigest,
            sourceKind: resolved.sourceKind,
            repoId: resolved.repoId,
            sourceUrl: resolved.sourceUrl,
            revision: resolved.revision,
            commitSha: resolved.commitSha,
            format: resolved.format,
            hasPickleWeights: resolved.hasPickleWeights,
            requireSha256,
            helperImage: ctx.helperImage,
            useBrokerResolve,
            ...(controlUrlForManifest ? { controlUrl: controlUrlForManifest } : {}),
            files: stageFiles,
          },
          ctx.machineId,
        );
        emitProgress("verifying", totalBytes, totalBytes, { digest: targetDigest });
        volumes.record({
          slug,
          volumeName,
          digest: targetDigest,
          revision: resolved.commitSha ?? resolved.revision,
          format: resolved.format,
          hasPickleWeights: resolved.hasPickleWeights,
          sizeBytes: totalBytes,
          pinned: false,
          verifiedAt: new Date(now()).toISOString(),
          lastUsedAt: now(),
        });
        const release = volumes.acquireRef(slug, volumeName);
        emitProgress("cached", totalBytes, totalBytes, { digest: targetDigest });
        await rebuildCache(false);
        return {
          kind: "volume",
          volumeName,
          digest: targetDigest,
          ...(resolved.commitSha ? { revision: resolved.commitSha } : {}),
          cacheHit: false,
          env: baseEnv,
          release: async () => {
            await release();
            await rebuildCache(false);
          },
        };
      }

      // 3B. runner_host CAS staging path
      await cas.checkFreeDiskSpace(totalBytes);
      let completedBytes = 0;
      const verifiedFiles: ArtifactManifestFile[] = [];

      for (const file of resolved.files) {
        const safeRel = assertSafeRelPath(file.path);
        const alreadyCached = file.sha256 ? await cas.hasBlob(file.sha256) : false;
        if (alreadyCached && file.sha256) {
          completedBytes += file.sizeBytes;
          verifiedFiles.push({ path: safeRel, sizeBytes: file.sizeBytes, sha256: file.sha256 });
          continue;
        }
        const partPath = cas.makeStagingPartPath(req.jobId, safeRel);
        const controlUrl = pickControlUrl(ctx.controlUrl, req.controlUrl);
        const useBroker = Boolean(
          req.prepToken &&
            controlUrl &&
            resolved.sourceKind === "huggingface" &&
            resolved.repoId &&
            resolved.commitSha,
        );
        const directFileUrl =
          resolved.sourceKind === "url"
            ? resolved.sourceUrl
            : `${hfBase}/${resolved.repoId}/resolve/${resolved.commitSha}/${safeRel}`;

        const dl = await downloadFileWithVerify({
          ...(useBroker
            ? {
                resolveSource: () =>
                  resolveViaBroker(controlUrl as string, req.prepToken as string, {
                    jobId: req.jobId,
                    machineId: ctx.machineId ?? "",
                    slug,
                    repoId: resolved.repoId as string,
                    commitSha: resolved.commitSha as string,
                    path: safeRel,
                  }),
              }
            : { url: directFileUrl }),
          destPartPath: partPath,
          expectedSha256: file.sha256 ?? undefined,
          expectedSize: file.sizeBytes > 0 ? file.sizeBytes : undefined,
          requireSha256: requireSha256 && Boolean(file.sha256),
          signal: prepCtx.signal,
          fetch: ctx.fetch,
          resolveHost: ctx.resolveHost,
          allowHttp: ctx.allowHttp,
          redirectAllowHosts:
            resolved.sourceKind === "huggingface" ? TRUSTED_HF_CDN_HOSTS : undefined,
          onProgress: (p) => {
            emitProgress("downloading", completedBytes + p.bytesDownloaded, totalBytes, {
              rateBps: p.bytesPerSec,
            });
          },
        });
        emitProgress("verifying", completedBytes + dl.sizeBytes, totalBytes);
        await cas.commitBlobFromPart(partPath, dl.sha256);
        completedBytes += dl.sizeBytes;
        verifiedFiles.push({ path: safeRel, sizeBytes: dl.sizeBytes, sha256: dl.sha256 });
      }

      const finalDigest =
        req.mount.digest ??
        computeManifestDigest(verifiedFiles, resolved.commitSha ?? resolved.revision) ??
        `sha256:${createHash("sha256").update(slug).digest("hex")}`;

      const { hostPath } = await cas.materializeSnapshot({
        slug,
        digest: finalDigest,
        sourceKind: resolved.sourceKind,
        repoId: resolved.repoId,
        sourceUrl: resolved.sourceUrl,
        revision: resolved.revision,
        commitSha: resolved.commitSha,
        format: resolved.format,
        hasPickleWeights: resolved.hasPickleWeights,
        files: verifiedFiles,
      });

      const release = cas.acquireRef(slug, finalDigest);
      emitProgress("cached", completedBytes, totalBytes || completedBytes, { digest: finalDigest });
      await rebuildCache(false);

      return {
        kind: "dir",
        hostPath,
        digest: finalDigest,
        ...(resolved.commitSha ? { revision: resolved.commitSha } : {}),
        cacheHit: false,
        env: baseEnv,
        release: async () => {
          await release();
          await rebuildCache(false);
        },
      };
    },

    async pruneCache(pruneOpts?: RuntimeArtifactPruneOptions): Promise<RuntimeArtifactPruneResult> {
      const removeVol = pruneOpts?.removeVolume ?? ctx.removeVolume;
      if (storageTarget === "container_volume") {
        await ensureVolumesDiscovered(false);
      }
      const result =
        storageTarget === "container_volume"
          ? await volumes.prune(removeVol, pruneOpts)
          : await cas.prune(pruneOpts);
      await rebuildCache(false);
      return result;
    },

    async setStorageTarget(next: ArtifactStorageTarget): Promise<void> {
      storageTarget = next;
      if (next === "container_volume") {
        localArtifacts = [];
        localResolvedPaths = new Map();
      }
      await rebuildCache(next === "runner_host");
    },

    async getCacheStats(): Promise<RuntimeArtifactCacheStats> {
      return storageTarget === "container_volume" ? volumes.getCacheStats() : cas.getCacheStats();
    },

    async scan(): Promise<readonly RuntimeArtifactInfo[]> {
      return rebuildCache(true);
    },

    ...(ctx.stageIntoVolume ? { stageIntoVolume: ctx.stageIntoVolume } : {}),
    ...(ctx.removeVolume ? { removeVolume: ctx.removeVolume } : {}),
  };

  return provider;
}

export const createArtifactProvider = createRunnerArtifactProvider;
export const createMachineLearningModelsArtifactProvider = createRunnerArtifactProvider;
export default createRunnerArtifactProvider;
