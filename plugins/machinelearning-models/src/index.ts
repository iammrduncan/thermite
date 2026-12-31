import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ArtifactStorageTarget } from "@thermite/core/machine";
import type { PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import type { PolicyGrant } from "@thermite/core/policy";
import { registerModelActions } from "./actions.ts";
import { registerMlBootstrapExtension } from "./bootstrap.ts";
import {
  createPrepTokenStore,
  type IssuedPrepToken,
  PREP_TOKEN_HMAC_SECRET_KEY,
  type PrepTokenScope,
  registerBrokerRoutes,
} from "./broker.ts";
import { COMMIT_SHA_RE, type HfClientOptions } from "./hf-client.ts";
import type { ResolveHost } from "./ssrf.ts";
import {
  createMlModelStore,
  DEFAULT_ML_SETTINGS,
  type MlModelStore,
  type MlPluginSettings,
} from "./store.ts";

export * from "./actions.ts";
export * from "./bootstrap.ts";
export * from "./broker.ts";
export * from "./cas-cache.ts";
export * from "./fetcher.ts";
export * from "./hf-client.ts";
export * from "./runner-adapter.ts";
export * from "./scanner.ts";
export * from "./ssrf.ts";
export * from "./store.ts";
export * from "./volume-staging.ts";

export const MACHINELEARNING_MODELS_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const UI_CLIENT_JS = readFileSync(new URL("../ui/client.mjs", import.meta.url), "utf8");

export type MachineLearningModelsPluginOptions = Readonly<{
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  hfApiBase?: string;
  allowHttp?: boolean;
  now?: () => number;
  rateLimitPerMinute?: number;
}>;

export type MachineLearningModelsProvidedApi = Readonly<{
  manifest: PluginManifest;
  store: MlModelStore;
  getSettings(): Promise<MlPluginSettings>;
  issuePrepToken(scope: PrepTokenScope, ttlMs?: number): IssuedPrepToken;
  revokePrepToken(token: string): boolean;
  revokePrepTokensForJob(jobId: string): number;
}>;

function parseDefaultsFromSettings(raw: Readonly<Record<string, string>>): MlPluginSettings {
  const parseBool = (k: string, fb: boolean) => {
    const v = raw[k]?.trim().toLowerCase();
    if (v === "true" || v === "1") return true;
    if (v === "false" || v === "0") return false;
    return fb;
  };
  const parseNum = (k: string, fb: number) => {
    const v = raw[k]?.trim();
    if (!v) return fb;
    const n = Number(v);
    return Number.isFinite(n) ? n : fb;
  };
  let scanRoots: string[] = [];
  if (raw.scanRoots?.trim()) {
    try {
      const parsed = JSON.parse(raw.scanRoots);
      if (Array.isArray(parsed)) {
        scanRoots = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      scanRoots = [];
    }
  }
  return {
    showNavItem: parseBool("showNavItem", DEFAULT_ML_SETTINGS.showNavItem),
    defaultStorageTarget:
      raw.defaultStorageTarget?.trim() === "runner_host" ? "runner_host" : "container_volume",
    maxArtifactCacheGb: parseNum("maxArtifactCacheGb", DEFAULT_ML_SETTINGS.maxArtifactCacheGb),
    minFreeDiskGb: parseNum("minFreeDiskGb", DEFAULT_ML_SETTINGS.minFreeDiskGb),
    requireSha256: parseBool("requireSha256", DEFAULT_ML_SETTINGS.requireSha256),
    autoDiscoverHeartbeat: parseBool(
      "autoDiscoverHeartbeat",
      DEFAULT_ML_SETTINGS.autoDiscoverHeartbeat,
    ),
    scanRoots,
  };
}

export function createMachineLearningModelsPlugin(opts?: MachineLearningModelsPluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = async (t: PluginApi) => {
    const store = createMlModelStore(t.sql);
    await store.init();

    const defaultSettings = parseDefaultsFromSettings(t.settings);
    let hmacKeyHex = await t.secrets.get(PREP_TOKEN_HMAC_SECRET_KEY);
    if (!hmacKeyHex || !/^[a-f0-9]{64}$/i.test(hmacKeyHex.trim())) {
      hmacKeyHex = randomBytes(32).toString("hex");
      await t.secrets.set(PREP_TOKEN_HMAC_SECRET_KEY, hmacKeyHex);
    }
    const prepTokens = createPrepTokenStore({
      now: opts?.now,
      rateLimitPerMinute: opts?.rateLimitPerMinute,
      hmacKey: Buffer.from(hmacKeyHex.trim(), "hex"),
    });
    const hfClientOpts: HfClientOptions = {
      fetch: opts?.fetch,
      resolveHost: opts?.resolveHost,
      apiBase: opts?.hfApiBase,
      allowHttp: opts?.allowHttp,
    };
    const getHfToken = async (): Promise<string | null> => t.secrets.get("hf_token");

    // Browser-executable zero-bare-import ESM module served at /v1/plugins/machinelearning-models/ui.js
    t.route(
      "GET",
      "/ui.js",
      () => ({
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
        body: UI_CLIENT_JS,
      }),
      { auth: "public" },
    );

    registerBrokerRoutes(t, {
      store,
      prepTokens,
      defaultSettings,
      fetch: opts?.fetch,
      resolveHost: opts?.resolveHost,
      hfApiBase: opts?.hfApiBase,
      allowHttp: opts?.allowHttp,
    });

    type LiveMachineSnapshot = Readonly<{
      machineId: string;
      runtimeCapabilities?: Readonly<{ artifactStorage?: ArtifactStorageTarget }>;
      artifacts?: readonly Readonly<{
        name: string;
        available: boolean;
        provider?: string;
        source?: string;
        storageTarget?: ArtifactStorageTarget;
        storage?: ArtifactStorageTarget;
        digest?: string;
        sizeBytes?: number;
        activeRuns?: number;
        format?: string;
        hasPickleWeights?: boolean;
        verifiedAt?: string;
      }>[];
    }>;

    const WARMING_STALE_MS = 65 * 60_000;
    const nowMs = opts?.now ?? Date.now;
    const nowIso = () => (opts?.now ? new Date(opts.now()).toISOString() : undefined);
    const pendingPrewarmJobs = new Map<string, { machineId: string; slug: string }>();

    const syncMachineArtifacts = async (machine: LiveMachineSnapshot): Promise<void> => {
      const mlArtifacts = (machine.artifacts ?? []).filter(
        (a) => a.provider === "machinelearning-models" || a.name.startsWith("ml/"),
      );
      const storageTarget = machine.runtimeCapabilities?.artifactStorage ?? "container_volume";
      const seenSlugs: string[] = [];
      for (const art of mlArtifacts) {
        seenSlugs.push(art.name);
        await store.upsertMachinePresence({
          machineId: machine.machineId,
          slug: art.name,
          source: art.source === "local" ? "local" : "cached",
          storageTarget: art.storageTarget ?? art.storage ?? storageTarget,
          status: art.available ? "verified" : "stale",
          digest: art.digest,
          sizeBytes: art.sizeBytes ?? 0,
          activeRunCount: art.activeRuns ?? 0,
          format: art.format,
          hasPickleWeights: Boolean(art.hasPickleWeights),
          lastVerifiedAt: art.verifiedAt,
          lastSeenAt: nowIso(),
        });
      }
      // Preserve existing cached entries when a restarted runner emits an empty first heartbeat
      // (audit alignment HIGH-07 / MED-08).
      await store.removeStaleMachinePresence(machine.machineId, seenSlugs, {
        preserveCachedWhenEmpty: true,
      });
      const cutoffIso = new Date(nowMs() - WARMING_STALE_MS).toISOString();
      await store.clearExpiredWarmingPresence(machine.machineId, cutoffIso, seenSlugs);
    };

    const reconcileLiveMachines = async (callerGrant?: PolicyGrant): Promise<void> => {
      const currentSettings = await store.getSettings(defaultSettings);
      if (!currentSettings.autoDiscoverHeartbeat) return;
      let res: { machines?: readonly LiveMachineSnapshot[] } | null = null;
      try {
        res = await t.callAction("machines.list", {});
      } catch {
        if (!callerGrant) {
          // Plugin startup without a pluginGrant or before Door is initialized: skip silently;
          // subsequent ml.models.list / machine.heartbeat calls will reconcile live presence.
          return;
        }
        try {
          res = await t.callAction("machines.list", {}, callerGrant);
        } catch {
          // Caller lacks compute:read or host cannot verify grant: keep stored presence intact.
          return;
        }
      }
      for (const machine of res?.machines ?? []) {
        await syncMachineArtifacts(machine);
      }
    };

    registerModelActions(t, {
      store,
      prepTokens,
      getHfToken,
      hfClientOpts,
      reconcileMachines: reconcileLiveMachines,
      trackPrewarmJob: (jobId, machineId, slug) => {
        pendingPrewarmJobs.set(jobId, { machineId, slug });
      },
      now: opts?.now,
    });

    registerMlBootstrapExtension(t, {
      store,
      getHfToken,
      hfClientOpts,
    });

    // Register generic ArtifactPrepTokenProvider so Control mints & revokes job-scoped
    // thm_ml_* tokens automatically for experiment & prepare_runtime jobs mounting ML artifacts.
    t.registerArtifactPrepTokenProvider("machinelearning-models", {
      async issue({ jobId, machineId, mounts, ttlMs }) {
        const mlMounts = mounts.filter(
          (m) =>
            m.provider === "machinelearning-models" ||
            m.artifact.startsWith("ml/") ||
            Boolean(m.source?.startsWith("hf:") || m.source?.startsWith("huggingface:")),
        );
        if (mlMounts.length === 0) return null;
        const artifactSlugs: string[] = [];
        const commitShas: string[] = [];
        for (const m of mlMounts) {
          artifactSlugs.push(m.artifact);
          const rev = m.revision?.trim().toLowerCase();
          if (rev && COMMIT_SHA_RE.test(rev)) {
            commitShas.push(rev);
          } else {
            const pinned = await store.getModelBySlug(m.artifact).catch(() => null);
            const pinnedRev = pinned?.model.revision?.trim().toLowerCase();
            if (pinnedRev && COMMIT_SHA_RE.test(pinnedRev)) {
              commitShas.push(pinnedRev);
            }
          }
        }
        return prepTokens.issue({ jobId, machineId, artifactSlugs, commitShas }, ttlMs).token;
      },
      async revokeByJob(jobId) {
        prepTokens.revokeByJob(jobId);
      },
    });

    // Event-driven presence sync from machine heartbeats (zero background timers!).
    t.onEvent("machine.heartbeat", async (ev) => {
      const currentSettings = await store.getSettings(defaultSettings);
      if (!currentSettings.autoDiscoverHeartbeat) return;
      await syncMachineArtifacts(ev);
    });

    // Drop orphaned per-machine model presence rows when a retired machine is deleted.
    t.onEvent("machine.deleted", async (ev) => {
      for (const [jobId, pending] of pendingPrewarmJobs.entries()) {
        if (pending.machineId === ev.machineId) {
          pendingPrewarmJobs.delete(jobId);
        }
      }
      await store.deleteMachinePresence(ev.machineId);
    });

    // Revoke job-scoped prep tokens and clear failed/timed-out warming rows on job finish.
    t.onEvent("job.finished", async (ev) => {
      prepTokens.revokeByJob(ev.jobId);
      const pending = pendingPrewarmJobs.get(ev.jobId);
      if (pending) {
        pendingPrewarmJobs.delete(ev.jobId);
        if (ev.outcome !== "ok") {
          await store.clearWarmingPresence(pending.machineId, pending.slug);
        }
      }
    });

    // Best-effort initial presence reconciliation on plugin startup (no background timers).
    await reconcileLiveMachines();

    const providedApi: MachineLearningModelsProvidedApi = {
      manifest: MACHINELEARNING_MODELS_MANIFEST,
      store,
      getSettings: () => store.getSettings(defaultSettings),
      issuePrepToken: (scope, ttlMs) => prepTokens.issue(scope, ttlMs),
      revokePrepToken: (token) => prepTokens.revoke(token),
      revokePrepTokensForJob: (jobId) => prepTokens.revokeByJob(jobId),
    };
    t.provide(providedApi);

    return () => {
      pendingPrewarmJobs.clear();
      prepTokens.clear();
    };
  };

  return { manifest: MACHINELEARNING_MODELS_MANIFEST, setup };
}

export const createPlugin = createMachineLearningModelsPlugin;
export default createMachineLearningModelsPlugin;
