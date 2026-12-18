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
  type PendingVolumeStagingEntry,
  parseTrackedVolumeFromOci,
  readVolumeStagingJournal,
  stageArtifactIntoVolume,
  volumeNameForDigest,
  writeVolumeStagingJournal,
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
  const journalPath =
    ctx.artifactCacheDir || ctx.workRoot ? join(cacheDir, "volume-staging-journal.json") : null;
  const unverifiedVolumes = new Map<string, PendingVolumeStagingEntry>();
  const activeStagingVolumes = new Set<string>();
  let journalLoaded = !journalPath;
  let journalLoadPromise: Promise<void> | null = null;
  let journalWriteChain: Promise<void> = Promise.resolve();

  async function ensureJournalLoaded(): Promise<void> {
    if (journalLoaded || !journalPath) return;
    if (journalLoadPromise) return journalLoadPromise;
    const task = (async () => {
      const persisted = await readVolumeStagingJournal(journalPath);
      for (const [volName, entry] of persisted.entries()) {
        if (!unverifiedVolumes.has(volName)) {
          unverifiedVolumes.set(volName, entry);
        }
      }
      journalLoaded = true;
    })().finally(() => {
      if (journalLoadPromise === task) journalLoadPromise = null;
    });
    journalLoadPromise = task;
    return task;
  }

  function persistJournal(): Promise<void> {
    if (!journalPath) return Promise.resolve();
    const snapshot = new Map(unverifiedVolumes);
    const run = journalWriteChain.then(
      () => writeVolumeStagingJournal(journalPath, snapshot),
      () => writeVolumeStagingJournal(journalPath, snapshot),
    );
    journalWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function markVolumeStaging(
    volumeName: string,
    slug: string,
    digest: string,
  ): Promise<void> {
    await ensureJournalLoaded();
    activeStagingVolumes.add(volumeName);
    unverifiedVolumes.set(volumeName, {
      slug,
      digest,
      startedAt: new Date(now()).toISOString(),
    });
    if (volumes.get(slug)?.volumeName === volumeName) {
      volumes.remove(slug);
    }
    await persistJournal().catch(() => undefined);
  }

  async function clearVolumeJournalEntry(volumeName: string): Promise<void> {
    unverifiedVolumes.delete(volumeName);
    await persistJournal().catch(() => undefined);
  }

  function releaseVolumeStagingFailed(volumeName: string): void {
    activeStagingVolumes.delete(volumeName);
  }

  type ProgressEvent = Readonly<{
    stage: "pending" | "downloading" | "verifying" | "cached" | "failed";
    bytesDone: number;
    bytesTotal: number;
    rateBps?: number;
    digest?: string;
    detail?: string;
  }>;

  type FlightResult =
    | Readonly<{
        kind: "volume";
        volumeName: string;
        digest: string;
        revision?: string;
        totalBytes: number;
      }>
    | Readonly<{
        kind: "dir";
        hostPath: string;
        digest: string;
        revision?: string;
        totalBytes: number;
      }>;

  const RETRY_WAIT = Symbol("RETRY_WAIT");
  type WaiterOutcome = PreparedRuntimeArtifact | typeof RETRY_WAIT;

  type FlightWaiter = {
    readonly signal: AbortSignal;
    readonly emitProgress: (ev: ProgressEvent) => void;
    readonly baseEnv: Record<string, string>;
    readonly requestedDigest?: string;
    readonly resolve: (outcome: WaiterOutcome) => void;
    readonly reject: (err: unknown) => void;
    done: boolean;
    cleanup: () => void;
  };

  type InFlightPrepare = {
    readonly key: string;
    readonly storageTarget: ArtifactStorageTarget;
    readonly slug: string;
    readonly requestedDigest?: string;
    readonly controller: AbortController;
    readonly ownerSignal: AbortSignal;
    readonly waiters: Set<FlightWaiter>;
    ownerAborted: boolean;
    readonly settled: Promise<void>;
  };

  const inFlightPrepares = new Map<string, InFlightPrepare>();

  function makeAbortError(signal: AbortSignal): Error {
    const reason = signal.reason;
    if (reason instanceof Error) return reason;
    if (typeof reason === "string" && reason.trim()) return new Error(reason);
    return new Error("Artifact prepare aborted.");
  }

  function makeEmitProgress(
    slug: string,
    effectiveStorage: ArtifactStorageTarget,
    pCtx: RuntimeArtifactPrepareContext,
  ): (ev: ProgressEvent) => void {
    return (ev) => {
      if (pCtx.onProgress) {
        pCtx.onProgress({
          artifact: slug,
          stage: ev.stage,
          bytesDone: ev.bytesDone,
          bytesTotal: ev.bytesTotal,
          ...(ev.rateBps !== undefined ? { rateBps: ev.rateBps } : {}),
          ...(ev.digest ? { digest: ev.digest } : {}),
          ...(ev.detail ? { detail: redactSecrets(ev.detail) } : {}),
        });
      } else {
        pCtx.onLine?.(
          `[prepare_runtime] stage=prepare_artifacts artifact=${slug} provider=machinelearning-models artifactStage=${ev.stage} storageTarget=${effectiveStorage} bytesDone=${ev.bytesDone} bytesTotal=${ev.bytesTotal}${ev.rateBps !== undefined ? ` rateBps=${ev.rateBps}` : ""}${ev.digest ? ` digest=${ev.digest}` : ""}`,
        );
      }
    };
  }

  function waitForSettled(settled: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(makeAbortError(signal));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(makeAbortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      void settled.finally(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(makeAbortError(signal));
        else resolve();
      });
    });
  }

  function attachFlightWaiter(
    flight: InFlightPrepare,
    signal: AbortSignal,
    emitProgress: (ev: ProgressEvent) => void,
    baseEnv: Record<string, string>,
    requestedDigest?: string,
  ): Promise<WaiterOutcome> {
    if (signal.aborted) return Promise.reject(makeAbortError(signal));
    return new Promise<WaiterOutcome>((resolve, reject) => {
      const waiter: FlightWaiter = {
        signal,
        emitProgress,
        baseEnv,
        ...(requestedDigest ? { requestedDigest } : {}),
        resolve,
        reject,
        done: false,
        cleanup: () => {},
      };
      const onAbort = () => {
        if (waiter.done) return;
        waiter.done = true;
        waiter.cleanup();
        flight.waiters.delete(waiter);
        if (signal === flight.ownerSignal) {
          flight.ownerAborted = true;
        }
        if (flight.waiters.size === 0 && !flight.controller.signal.aborted) {
          flight.controller.abort(signal.reason);
        }
        reject(makeAbortError(signal));
      };
      waiter.cleanup = () => {
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      flight.waiters.add(waiter);
    });
  }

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
        await ensureJournalLoaded();
        const listed = await ctx.listVolumes?.(ML_VOLUME_DISCOVERY_FILTER);
        if (listed) {
          const liveNames = new Set(listed.map((v) => v.name.trim()).filter(Boolean));
          let journalDirty = false;
          for (const volName of [...unverifiedVolumes.keys()]) {
            if (!activeStagingVolumes.has(volName) && !liveNames.has(volName)) {
              unverifiedVolumes.delete(volName);
              journalDirty = true;
            }
          }
          if (journalDirty) {
            await persistJournal().catch(() => undefined);
          }
          if (listed.length > 0) {
            const ts = now();
            const parsed = listed
              .map((v) => parseTrackedVolumeFromOci(v, ts))
              .filter(
                (rec): rec is NonNullable<typeof rec> =>
                  rec !== null &&
                  !activeStagingVolumes.has(rec.volumeName) &&
                  !unverifiedVolumes.has(rec.volumeName),
              );
            if (parsed.length > 0) volumes.hydrate(parsed);
          }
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
      const emitCallerProgress = makeEmitProgress(slug, effectiveStorage, prepCtx);
      const flightKey = `${effectiveStorage}:${slug}`;

      for (let attempt = 0; attempt < 8; attempt++) {
        if (prepCtx.signal.aborted) {
          throw makeAbortError(prepCtx.signal);
        }

        // 1. Synchronously coalesce onto an already-running single-flight prepare before any
        // async disk/volume lookup so concurrent callers register as waiters on the same tick.
        const activeFlight = inFlightPrepares.get(flightKey);
        if (activeFlight) {
          if (
            activeFlight.requestedDigest &&
            req.mount.digest &&
            activeFlight.requestedDigest !== req.mount.digest
          ) {
            await waitForSettled(activeFlight.settled, prepCtx.signal);
            continue;
          }
          const outcome = await attachFlightWaiter(
            activeFlight,
            prepCtx.signal,
            emitCallerProgress,
            baseEnv,
            req.mount.digest,
          );
          if (outcome === RETRY_WAIT) continue;
          return outcome;
        }

        // 2. Check local / cached fast-path
        if (effectiveStorage === "runner_host") {
          const existingSnap = await cas.getSnapshot(slug);
          if (
            existingSnap &&
            (!req.mount.digest || existingSnap.entry.digest === req.mount.digest)
          ) {
            await cas.touchSnapshot(slug);
            const release = cas.acquireRef(slug, existingSnap.entry.digest);
            emitCallerProgress({
              stage: "cached",
              bytesDone: existingSnap.entry.sizeBytes,
              bytesTotal: existingSnap.entry.sizeBytes,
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
            emitCallerProgress({ stage: "cached", bytesDone: 0, bytesTotal: 0 });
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
          if (
            existingVol &&
            !activeStagingVolumes.has(existingVol.volumeName) &&
            !unverifiedVolumes.has(existingVol.volumeName) &&
            (!req.mount.digest || existingVol.digest === req.mount.digest)
          ) {
            const release = volumes.acquireRef(slug, existingVol.volumeName);
            emitCallerProgress({
              stage: "cached",
              bytesDone: existingVol.sizeBytes,
              bytesTotal: existingVol.sizeBytes,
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

        // Re-check inFlightPrepares in case another caller registered while we awaited cache lookup
        const existingFlight = inFlightPrepares.get(flightKey);
        if (existingFlight) {
          if (
            existingFlight.requestedDigest &&
            req.mount.digest &&
            existingFlight.requestedDigest !== req.mount.digest
          ) {
            await waitForSettled(existingFlight.settled, prepCtx.signal);
            continue;
          }
          const outcome = await attachFlightWaiter(
            existingFlight,
            prepCtx.signal,
            emitCallerProgress,
            baseEnv,
            req.mount.digest,
          );
          if (outcome === RETRY_WAIT) continue;
          return outcome;
        }

        // 3. No cache hit and no in-flight download: require a resolvable source
        const source = req.mount.source?.trim();
        if (!source) {
          return null;
        }

        // 4. Register single-flight prepare before any async network or staging I/O
        const flightController = new AbortController();
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const flight: InFlightPrepare = {
          key: flightKey,
          storageTarget: effectiveStorage,
          slug,
          ...(req.mount.digest ? { requestedDigest: req.mount.digest } : {}),
          controller: flightController,
          ownerSignal: prepCtx.signal,
          waiters: new Set(),
          ownerAborted: false,
          settled,
        };
        inFlightPrepares.set(flightKey, flight);

        const waiterPromise = attachFlightWaiter(
          flight,
          prepCtx.signal,
          emitCallerProgress,
          baseEnv,
          req.mount.digest,
        );

        const broadcastProgress = (ev: ProgressEvent) => {
          for (const w of flight.waiters) {
            if (!w.done) w.emitProgress(ev);
          }
        };

        void (async () => {
          let stagedVolumeName: string | null = null;
          let volumeVerified = false;
          try {
            broadcastProgress({ stage: "pending", bytesDone: 0, bytesTotal: 0 });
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
                  ...(req.mount.files && req.mount.files.length > 0
                    ? { files: req.mount.files }
                    : {}),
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
            let result: FlightResult;

            // 4A. container_volume staging path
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
                  const isPublic = await probePublicHfFile(
                    stageFiles[0].directUrl,
                    flightController.signal,
                  );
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

              // Record in-flight staging BEFORE creating the OCI volume so concurrent
              // listVolumes() heartbeats or a mid-download crash never treat it as cached!
              stagedVolumeName = volumeName;
              await markVolumeStaging(volumeName, slug, targetDigest);

              broadcastProgress({
                stage: "downloading",
                bytesDone: 0,
                bytesTotal: totalBytes,
                digest: targetDigest,
              });
              await stageArtifactIntoVolume(
                req,
                {
                  ...prepCtx,
                  signal: flightController.signal,
                  stageIntoVolume: stageFn,
                },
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
              broadcastProgress({
                stage: "verifying",
                bytesDone: totalBytes,
                bytesTotal: totalBytes,
                digest: targetDigest,
              });
              // Persist journal removal BEFORE recording into volumes + clearing
              // activeStagingVolumes so there is zero await gap before waiters acquire refs.
              await clearVolumeJournalEntry(volumeName);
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
              activeStagingVolumes.delete(volumeName);
              volumeVerified = true;
              result = {
                kind: "volume",
                volumeName,
                digest: targetDigest,
                ...(resolved.commitSha ? { revision: resolved.commitSha } : {}),
                totalBytes,
              };
            } else {
              // 4B. runner_host CAS staging path
              await cas.checkFreeDiskSpace(totalBytes);
              let completedBytes = 0;
              const verifiedFiles: ArtifactManifestFile[] = [];

              for (const file of resolved.files) {
                const safeRel = assertSafeRelPath(file.path);
                const alreadyCached = file.sha256 ? await cas.hasBlob(file.sha256) : false;
                if (alreadyCached && file.sha256) {
                  completedBytes += file.sizeBytes;
                  verifiedFiles.push({
                    path: safeRel,
                    sizeBytes: file.sizeBytes,
                    sha256: file.sha256,
                  });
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
                  signal: flightController.signal,
                  fetch: ctx.fetch,
                  resolveHost: ctx.resolveHost,
                  allowHttp: ctx.allowHttp,
                  redirectAllowHosts:
                    resolved.sourceKind === "huggingface" ? TRUSTED_HF_CDN_HOSTS : undefined,
                  onProgress: (p) => {
                    broadcastProgress({
                      stage: "downloading",
                      bytesDone: completedBytes + p.bytesDownloaded,
                      bytesTotal: totalBytes,
                      rateBps: p.bytesPerSec,
                    });
                  },
                });
                broadcastProgress({
                  stage: "verifying",
                  bytesDone: completedBytes + dl.sizeBytes,
                  bytesTotal: totalBytes,
                });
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

              result = {
                kind: "dir",
                hostPath,
                digest: finalDigest,
                ...(resolved.commitSha ? { revision: resolved.commitSha } : {}),
                totalBytes: totalBytes || completedBytes,
              };
            }

            // Detach flight before notifying waiters so all surviving waiters acquire
            // independent refs synchronously and rebuildCache(false) sees the exact activeRuns count.
            if (inFlightPrepares.get(flightKey) === flight) {
              inFlightPrepares.delete(flightKey);
            }
            const activeWaiters = [...flight.waiters];
            flight.waiters.clear();
            const readyToResolve: Array<{
              waiter: FlightWaiter;
              artifact: PreparedRuntimeArtifact;
            }> = [];
            for (const w of activeWaiters) {
              if (w.done) continue;
              w.done = true;
              w.cleanup();
              if (w.signal.aborted) {
                w.reject(makeAbortError(w.signal));
                continue;
              }
              if (w.requestedDigest && w.requestedDigest !== result.digest) {
                w.resolve(RETRY_WAIT);
                continue;
              }
              const release =
                result.kind === "volume"
                  ? volumes.acquireRef(slug, result.volumeName)
                  : cas.acquireRef(slug, result.digest);
              w.emitProgress({
                stage: "cached",
                bytesDone: result.totalBytes,
                bytesTotal: result.totalBytes,
                digest: result.digest,
              });
              const artifact: PreparedRuntimeArtifact =
                result.kind === "volume"
                  ? {
                      kind: "volume",
                      volumeName: result.volumeName,
                      digest: result.digest,
                      ...(result.revision ? { revision: result.revision } : {}),
                      cacheHit: false,
                      env: w.baseEnv,
                      release: async () => {
                        await release();
                        await rebuildCache(false);
                      },
                    }
                  : {
                      kind: "dir",
                      hostPath: result.hostPath,
                      digest: result.digest,
                      ...(result.revision ? { revision: result.revision } : {}),
                      cacheHit: false,
                      env: w.baseEnv,
                      release: async () => {
                        await release();
                        await rebuildCache(false);
                      },
                    };
              readyToResolve.push({ waiter: w, artifact });
            }
            await rebuildCache(false);
            for (const { waiter, artifact } of readyToResolve) {
              waiter.resolve(artifact);
            }
          } catch (err) {
            if (stagedVolumeName && !volumeVerified) {
              releaseVolumeStagingFailed(stagedVolumeName);
            }
            if (inFlightPrepares.get(flightKey) === flight) {
              inFlightPrepares.delete(flightKey);
            }
            const activeWaiters = [...flight.waiters];
            flight.waiters.clear();
            // If the owner caller aborted (e.g. cancelling a caller-bound prepCtx.stageIntoVolume)
            // while other non-aborted waiters are still listening, let surviving waiters seamlessly
            // fail over and resume staging with their own prepCtx!
            const canFailover = flight.ownerAborted && !flightController.signal.aborted;
            for (const w of activeWaiters) {
              if (w.done) continue;
              w.done = true;
              w.cleanup();
              if (w.signal.aborted) {
                w.reject(makeAbortError(w.signal));
              } else if (canFailover) {
                w.resolve(RETRY_WAIT);
              } else {
                w.reject(err);
              }
            }
          } finally {
            resolveSettled();
          }
        })();

        const outcome = await waiterPromise;
        if (outcome === RETRY_WAIT) continue;
        return outcome;
      }

      throw new ThermiteError(
        "INTERNAL",
        `Artifact prepare for "${slug}" exceeded coalesced retry attempts.`,
      );
    },

    async pruneCache(pruneOpts?: RuntimeArtifactPruneOptions): Promise<RuntimeArtifactPruneResult> {
      const removeVol = pruneOpts?.removeVolume ?? ctx.removeVolume;
      if (storageTarget === "container_volume") {
        await ensureJournalLoaded();
        await ensureVolumesDiscovered(false);
        const base = await volumes.prune(removeVol, pruneOpts);
        const prunedRefs = [...base.prunedRefs];
        const skippedActiveRefs = [...(base.skippedActiveRefs ?? [])];
        let journalDirty = false;
        for (const [volName, entry] of [...unverifiedVolumes.entries()]) {
          const matchesTarget = pruneOpts?.slug
            ? entry.slug === pruneOpts.slug
            : Boolean(pruneOpts?.all);
          if (!matchesTarget) continue;
          if (activeStagingVolumes.has(volName)) {
            if (!skippedActiveRefs.includes(entry.slug)) {
              skippedActiveRefs.push(entry.slug);
            }
            continue;
          }
          if (removeVol) await removeVol(volName);
          unverifiedVolumes.delete(volName);
          journalDirty = true;
          if (!prunedRefs.includes(entry.slug)) {
            prunedRefs.push(entry.slug);
          }
        }
        if (journalDirty) {
          await persistJournal().catch(() => undefined);
        }
        await rebuildCache(false);
        return {
          reclaimedBytes: base.reclaimedBytes,
          cacheUsedBytes: volumes.getCacheStats().usedBytes,
          prunedRefs,
          ...(skippedActiveRefs.length > 0 ? { skippedActiveRefs } : {}),
        };
      }
      const result = await cas.prune(pruneOpts);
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
