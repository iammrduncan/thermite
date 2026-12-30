import { randomBytes } from "node:crypto";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import { DEFAULT_PREWARM_TIMEOUT_MS, PREP_TOKEN_GRACE_MS } from "@thermite/core/machine";
import type { PluginApi } from "@thermite/core/plugin";
import type { PolicyGrant } from "@thermite/core/policy";
import { z } from "zod";
import type { PrepTokenStore } from "./broker.ts";
import {
  type HfClientOptions,
  parseHfSource,
  type ResolvedModelMetadata,
  resolveDirectUrlModel,
  resolveHfModel,
} from "./hf-client.ts";
import { assertValidSlug, redactSecrets } from "./ssrf.ts";
import type { MlModelRecord, MlModelStore } from "./store.ts";

const toModelOut = (m: MlModelRecord) => ({
  ...m,
  fileGlobs: [...m.fileGlobs],
});

const THERMY_EXPOSED_ACTIONS = new Set([
  "ml.models.pin",
  "ml.models.unpin",
  "ml.models.prewarm",
  "ml.models.verify",
  "ml.models.prune",
  "ml.models.scan",
]);

function withThermyOptIn<T extends ReturnType<typeof definePluginAction>>(binding: T): T {
  if (!THERMY_EXPOSED_ACTIONS.has(binding.def.name)) return binding;
  const def = { ...binding.def, thermy: { exposed: true } as const };
  return { ...binding, def };
}

const Z = z.string();
const NN = z.number().int().nonnegative();

const ModelFormatSchema = z.enum([
  "gguf",
  "safetensors",
  "mlx",
  "tffp6",
  "pickle_legacy",
  "mixed",
  "unknown",
]);

const ModelFileOutSchema = z.object({
  path: Z,
  sizeBytes: NN,
  sha256: Z.nullable(),
  isLfs: z.boolean(),
});

const MachinePresenceOutSchema = z.object({
  machineId: Z,
  slug: Z,
  source: z.enum(["cached", "local"]),
  storageTarget: z.enum(["container_volume", "runner_host"]),
  status: z.enum(["verified", "warming", "stale", "error"]),
  digest: Z.optional(),
  sizeBytes: NN,
  activeRunCount: NN,
  format: Z.optional(),
  hasPickleWeights: z.boolean(),
  lastVerifiedAt: Z.optional(),
  lastSeenAt: Z,
  errorDetail: Z.optional(),
});

const ModelOutSchema = z.object({
  id: Z,
  slug: Z,
  sourceKind: z.enum(["huggingface", "url", "local"]),
  repoId: Z.optional(),
  sourceUrl: Z.optional(),
  revision: Z.optional(),
  manifestDigest: Z,
  format: ModelFormatSchema,
  hasPickleWeights: z.boolean(),
  gated: z.boolean(),
  license: Z.optional(),
  totalBytes: NN,
  fileCount: NN,
  fileGlobs: z.array(Z),
  defaultTarget: Z,
  defaultEnv: Z,
  pinned: z.boolean(),
  createdAt: Z,
  updatedAt: Z,
});

const ListItemOutSchema = ModelOutSchema.extend({
  machines: z.array(MachinePresenceOutSchema),
  activeRunCount: NN,
});

const CacheSummarySchema = z.object({
  totalModels: NN,
  pinnedCount: NN,
  localCount: NN,
  totalCachedBytes: NN,
  activeRunCount: NN,
});

export type ModelActionsOptions = Readonly<{
  store: MlModelStore;
  prepTokens: PrepTokenStore;
  getHfToken: () => Promise<string | null>;
  hfClientOpts?: HfClientOptions;
  reconcileMachines?: (callerGrant?: PolicyGrant) => Promise<void>;
  trackPrewarmJob?: (jobId: string, machineId: string, slug: string) => void;
  now?: () => number;
}>;

export function registerModelActions(t: PluginApi, opts: ModelActionsOptions): void {
  const { store, prepTokens, getHfToken, hfClientOpts, reconcileMachines, trackPrewarmJob, now } =
    opts;
  const nowIso = () => (now ? new Date(now()).toISOString() : undefined);

  async function dispatchPrewarm(spec: {
    jobId: string;
    machineId: string;
    slug: string;
    source?: string;
    revision?: string;
    digest: string;
    files: readonly string[];
    totalBytes: number;
    format: string;
    hasPickleWeights: boolean;
    idempotencyKey?: string;
  }): Promise<string> {
    const prewarmTimeoutMs = DEFAULT_PREWARM_TIMEOUT_MS;
    const issued = spec.revision
      ? prepTokens.issue(
          {
            jobId: spec.jobId,
            machineId: spec.machineId,
            artifactSlugs: [spec.slug],
            commitShas: [spec.revision],
          },
          prewarmTimeoutMs + PREP_TOKEN_GRACE_MS,
        )
      : undefined;
    let res: Awaited<ReturnType<PluginApi["dispatchMachineArtifactOp"]>>;
    try {
      res = await t.dispatchMachineArtifactOp({
        jobId: spec.jobId,
        machineId: spec.machineId,
        op: "prewarm",
        timeoutMs: prewarmTimeoutMs,
        params: {
          slug: spec.slug,
          ...(spec.source ? { source: spec.source } : {}),
          ...(spec.revision ? { revision: spec.revision } : {}),
          digest: spec.digest,
          files: spec.files,
        },
        ...(issued ? { prepToken: issued.token } : {}),
        ...(spec.idempotencyKey ? { idempotencyKey: spec.idempotencyKey } : {}),
      });
    } catch (err) {
      prepTokens.revokeByJob(spec.jobId);
      await store.clearWarmingPresence(spec.machineId, spec.slug);
      throw err;
    }
    if (res.outcome && res.outcome !== "ok") {
      prepTokens.revokeByJob(res.jobId);
      await store.clearWarmingPresence(spec.machineId, spec.slug);
    } else {
      if (!res.outcome) trackPrewarmJob?.(res.jobId, spec.machineId, spec.slug);
      await store.upsertMachinePresence({
        machineId: spec.machineId,
        slug: spec.slug,
        source: "cached",
        storageTarget: "container_volume",
        status: "warming",
        digest: spec.digest,
        sizeBytes: spec.totalBytes,
        format: spec.format,
        hasPickleWeights: spec.hasPickleWeights,
        lastSeenAt: nowIso(),
      });
    }
    return res.jobId;
  }

  t.registerActions(
    [
      // 1. ml.models.list
      definePluginAction(
        {
          name: "ml.models.list",
          summary: "List pinned Hugging Face/URL ML models and discovered runner-local models.",
          capability: "machinelearning-models:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/ml/models" },
          input: z.object({
            source: z.enum(["huggingface", "url", "local"]).optional(),
            machineId: Z.min(1).max(128).optional(),
            q: Z.max(200).optional(),
            activeOnly: z.boolean().optional(),
            limit: z.number().int().min(1).max(200).optional(),
            cursor: Z.max(64).optional(),
          }),
          output: z.object({
            items: z.array(ListItemOutSchema),
            nextCursor: Z.optional(),
            cacheSummary: CacheSummarySchema,
          }),
        },
        async (inp, ctx) => {
          await reconcileMachines?.(ctx.grant);
          const res = await store.listModels({
            source: inp.source,
            machineId: inp.machineId,
            q: inp.q,
            activeOnly: inp.activeOnly,
            limit: inp.limit,
            cursor: inp.cursor,
          });
          return {
            items: res.items.map((item) => ({
              ...toModelOut(item),
              machines: [...item.machines],
              activeRunCount: item.activeRunCount,
            })),
            ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
            cacheSummary: res.cacheSummary,
          };
        },
      ),

      // 2. ml.models.get
      definePluginAction(
        {
          name: "ml.models.get",
          summary:
            "Get details, file checksums, per-machine presence, and manifest preview for an ML model.",
          capability: "machinelearning-models:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/ml/models/:slug" },
          input: z.object({ slug: Z.min(1).max(128) }),
          output: z.object({
            model: ModelOutSchema,
            files: z.array(ModelFileOutSchema),
            machines: z.array(MachinePresenceOutSchema),
            manifestPreview: z.record(Z, z.unknown()),
          }),
        },
        async (inp, ctx) => {
          const slug = assertValidSlug(inp.slug);
          await reconcileMachines?.(ctx.grant);
          const found = await store.getModelBySlug(slug);
          if (!found) {
            throw new ThermiteError("NOT_FOUND", `ML model "${slug}" not found.`);
          }
          return {
            model: toModelOut(found.model),
            files: found.files.map((f) => ({
              path: f.path,
              sizeBytes: f.sizeBytes,
              sha256: f.sha256,
              isLfs: f.isLfs,
            })),
            machines: [...found.machines],
            manifestPreview: { ...found.manifestPreview },
          };
        },
      ),

      // 3. ml.models.resolve
      definePluginAction(
        {
          name: "ml.models.resolve",
          summary:
            "Resolve Hugging Face repo or direct HTTPS URL metadata (commitSha, SHA-256, size, format) without downloading weights.",
          capability: "machinelearning-models:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "POST", path: "/v1/ml/models/resolve" },
          input: z.object({
            sourceKind: z.enum(["huggingface", "url"]),
            repoId: Z.min(1).max(256).optional(),
            revision: Z.min(1).max(128).optional(),
            url: Z.min(1).max(2048).optional(),
            files: z.array(Z.min(1).max(256)).max(64).optional(),
          }),
          output: z.object({
            commitSha: Z.optional(),
            gated: z.boolean(),
            tokenConfigured: z.boolean(),
            format: ModelFormatSchema,
            hasPickleWeights: z.boolean(),
            license: Z.optional(),
            totalBytes: NN,
            manifestDigest: Z,
            suggestedSlug: Z,
            suggestedTarget: Z,
            files: z.array(ModelFileOutSchema),
          }),
        },
        async (inp) => {
          if (inp.sourceKind === "huggingface") {
            const rawRepo = inp.repoId?.trim() ?? "";
            const parsed = parseHfSource(rawRepo);
            const repoId = parsed?.repoId ?? rawRepo;
            if (!repoId)
              throw new ThermiteError(
                "VALIDATION_ERROR",
                "repoId is required for Hugging Face resolution.",
              );
            const token = await getHfToken();
            const meta = await resolveHfModel(
              {
                repoId,
                revision: inp.revision ?? parsed?.revision ?? "main",
                files: inp.files,
                token,
              },
              hfClientOpts,
            );
            return {
              ...(meta.commitSha ? { commitSha: meta.commitSha } : {}),
              gated: meta.gated,
              tokenConfigured: meta.tokenConfigured,
              format: meta.format,
              hasPickleWeights: meta.hasPickleWeights,
              ...(meta.license ? { license: meta.license } : {}),
              totalBytes: meta.totalBytes,
              manifestDigest: meta.manifestDigest,
              suggestedSlug: meta.suggestedSlug,
              suggestedTarget: meta.suggestedTarget,
              files: [...meta.files],
            };
          }
          if (!inp.url?.trim()) {
            throw new ThermiteError(
              "VALIDATION_ERROR",
              "url is required for direct URL resolution.",
            );
          }
          const meta = await resolveDirectUrlModel({ url: inp.url }, hfClientOpts);
          return {
            gated: false,
            tokenConfigured: false,
            format: meta.format,
            hasPickleWeights: meta.hasPickleWeights,
            totalBytes: meta.totalBytes,
            manifestDigest: meta.manifestDigest,
            suggestedSlug: meta.suggestedSlug,
            suggestedTarget: meta.suggestedTarget,
            files: [...meta.files],
          };
        },
      ),

      // 4. ml.models.pin
      definePluginAction(
        {
          name: "ml.models.pin",
          summary:
            "Pin a Hugging Face repo (at immutable commitSha) or direct HTTPS weight URL into the ML model catalog and optionally pre-warm runners.",
          capability: "machinelearning-models:write",
          idempotent: true,
          http: { method: "POST", path: "/v1/ml/models/pin", status: 201 },
          input: z.object({
            slug: Z.min(1).max(128).optional(),
            sourceKind: z.enum(["huggingface", "url"]),
            repoId: Z.min(1).max(256).optional(),
            revision: Z.min(1).max(128).optional(),
            url: Z.min(1).max(2048).optional(),
            files: z.array(Z.min(1).max(256)).max(64).optional(),
            expectedSha256: Z.regex(/^[a-fA-F0-9]{64}$/).optional(),
            defaultEnv: Z.regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
            prewarmMachineIds: z.array(Z.min(1).max(128)).max(32).optional(),
            idempotencyKey: Z.min(1).max(128).optional(),
          }),
          output: z.object({
            model: ModelOutSchema,
            files: z.array(ModelFileOutSchema),
            prewarmJobIds: z.array(Z),
          }),
        },
        async (inp) => {
          if (inp.idempotencyKey) {
            const existing = await store.getModelByIdempotencyKey(inp.idempotencyKey);
            if (existing) {
              return {
                model: toModelOut(existing.model),
                files: existing.files.map((f) => ({
                  path: f.path,
                  sizeBytes: f.sizeBytes,
                  sha256: f.sha256,
                  isLfs: f.isLfs,
                })),
                prewarmJobIds: [],
              };
            }
          }

          let resolved: ResolvedModelMetadata;
          if (inp.sourceKind === "huggingface") {
            const rawRepo = inp.repoId?.trim() ?? "";
            const parsed = parseHfSource(rawRepo);
            const repoId = parsed?.repoId ?? rawRepo;
            if (!repoId)
              throw new ThermiteError(
                "VALIDATION_ERROR",
                "repoId is required to pin a Hugging Face model.",
              );
            const token = await getHfToken();
            resolved = await resolveHfModel(
              {
                repoId,
                revision: inp.revision ?? parsed?.revision ?? "main",
                files: inp.files,
                token,
              },
              hfClientOpts,
            );
          } else {
            if (!inp.url?.trim())
              throw new ThermiteError(
                "VALIDATION_ERROR",
                "url is required to pin a direct URL model.",
              );
            resolved = await resolveDirectUrlModel(
              { url: inp.url, expectedSha256: inp.expectedSha256 },
              hfClientOpts,
            );
          }

          const slug = assertValidSlug(inp.slug ?? resolved.suggestedSlug);
          const defaultTarget = `/models/${slug.replace(/^ml\//, "")}`;
          const saved = await store.upsertModel(
            {
              slug,
              sourceKind: resolved.sourceKind,
              repoId: resolved.repoId,
              sourceUrl: resolved.sourceUrl,
              revision: resolved.commitSha ?? resolved.revision,
              manifestDigest: resolved.manifestDigest,
              format: resolved.format,
              hasPickleWeights: resolved.hasPickleWeights,
              gated: resolved.gated,
              license: resolved.license,
              totalBytes: resolved.totalBytes,
              fileGlobs: inp.files ?? [],
              defaultTarget,
              defaultEnv: inp.defaultEnv ?? "MODEL_PATH",
              pinned: true,
              idempotencyKey: inp.idempotencyKey,
            },
            resolved.files,
          );

          const prewarmJobIds: string[] = [];
          for (const machineId of inp.prewarmMachineIds ?? []) {
            const jobId = `artifact_op:machinelearning-models:prewarm:${randomBytes(6).toString("hex")}`;
            const dispatchedId = await dispatchPrewarm({
              jobId,
              machineId,
              slug,
              source: resolved.repoId ? `hf:${resolved.repoId}` : `url:${resolved.sourceUrl}`,
              revision: resolved.commitSha ?? resolved.revision,
              digest: resolved.manifestDigest,
              files: inp.files ?? [],
              totalBytes: resolved.totalBytes,
              format: resolved.format,
              hasPickleWeights: resolved.hasPickleWeights,
            });
            prewarmJobIds.push(dispatchedId);
          }

          return {
            model: toModelOut(saved.model),
            files: saved.files.map((f) => ({
              path: f.path,
              sizeBytes: f.sizeBytes,
              sha256: f.sha256,
              isLfs: f.isLfs,
            })),
            prewarmJobIds,
          };
        },
      ),

      // 5. ml.models.unpin
      definePluginAction(
        {
          name: "ml.models.unpin",
          summary:
            "Unpin an ML model from the catalog and optionally request runner cache pruning (blocked when active runs hold refs).",
          capability: "machinelearning-models:write",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "DELETE", path: "/v1/ml/models/:slug" },
          input: z.object({
            slug: Z.min(1).max(128),
            pruneMachines: z.boolean().optional(),
          }),
          output: z.object({
            unpinned: z.literal(true),
            blockedByActiveRuns: z.array(Z).optional(),
          }),
        },
        async (inp) => {
          const slug = assertValidSlug(inp.slug);
          const existing = await store.getModelBySlug(slug);
          if (!existing) {
            throw new ThermiteError("NOT_FOUND", `ML model "${slug}" not found.`);
          }
          const activeMachines = existing.machines
            .filter((m) => m.activeRunCount > 0)
            .map((m) => m.machineId);

          if (inp.pruneMachines && activeMachines.length > 0) {
            return { unpinned: true as const, blockedByActiveRuns: activeMachines };
          }

          await store.deleteModel(slug);

          if (inp.pruneMachines) {
            for (const m of existing.machines) {
              if (m.activeRunCount > 0) continue;
              await t
                .dispatchMachineArtifactOp({
                  machineId: m.machineId,
                  op: "prune",
                  params: { slug },
                })
                .catch((err) => {
                  t.log(
                    redactSecrets(
                      `[machinelearning-models] prune dispatch skipped for ${m.machineId}: ${err instanceof Error ? err.message : String(err)}`,
                    ),
                  );
                });
            }
          }

          return {
            unpinned: true as const,
            ...(activeMachines.length > 0 ? { blockedByActiveRuns: activeMachines } : {}),
          };
        },
      ),

      // 6. ml.models.prewarm
      definePluginAction(
        {
          name: "ml.models.prewarm",
          summary:
            "Dispatch artifact_op prewarm jobs to stage & verify a pinned ML model onto target machines.",
          capability: "machinelearning-models:manage",
          idempotent: true,
          http: { method: "POST", path: "/v1/ml/models/:slug/prewarm" },
          input: z.object({
            slug: Z.min(1).max(128),
            machineIds: z.array(Z.min(1).max(128)).min(1).max(32),
            idempotencyKey: Z.min(1).max(128).optional(),
          }),
          output: z.object({
            jobs: z.array(z.object({ machineId: Z, jobId: Z })),
          }),
        },
        async (inp, ctx) => {
          const slug = assertValidSlug(inp.slug);
          await reconcileMachines?.(ctx.grant);
          const found = await store.getModelBySlug(slug);
          if (!found) throw new ThermiteError("NOT_FOUND", `ML model "${slug}" not found.`);
          const jobs: { machineId: string; jobId: string }[] = [];
          const source = found.model.repoId
            ? `hf:${found.model.repoId}`
            : found.model.sourceUrl
              ? `url:${found.model.sourceUrl}`
              : undefined;
          for (const machineId of inp.machineIds) {
            const idemKey = inp.idempotencyKey ? `${inp.idempotencyKey}:${machineId}` : undefined;
            const jobId = idemKey
              ? `artifact_op:machinelearning-models:prewarm:${idemKey}`
              : `artifact_op:machinelearning-models:prewarm:${randomBytes(6).toString("hex")}`;
            const dispatchedId = await dispatchPrewarm({
              jobId,
              machineId,
              slug,
              source,
              revision: found.model.revision,
              digest: found.model.manifestDigest,
              files: found.model.fileGlobs,
              totalBytes: found.model.totalBytes,
              format: found.model.format,
              hasPickleWeights: found.model.hasPickleWeights,
              idempotencyKey: idemKey,
            });
            jobs.push({ machineId, jobId: dispatchedId });
          }
          return { jobs };
        },
      ),

      // 7. ml.models.verify
      definePluginAction(
        {
          name: "ml.models.verify",
          summary:
            "Dispatch artifact_op verify job to re-check SHA-256 integrity of a staged ML model on a machine.",
          capability: "machinelearning-models:manage",
          idempotent: true,
          http: { method: "POST", path: "/v1/ml/models/:slug/verify" },
          input: z.object({
            slug: Z.min(1).max(128),
            machineId: Z.min(1).max(128),
          }),
          output: z.object({ jobId: Z }),
          extractScope: (inp) => ({ machineId: inp.machineId }),
        },
        async (inp) => {
          const slug = assertValidSlug(inp.slug);
          const res = await t.dispatchMachineArtifactOp({
            machineId: inp.machineId,
            op: "verify",
            params: { slug },
          });
          return { jobId: res.jobId };
        },
      ),

      // 8. ml.models.prune
      definePluginAction(
        {
          name: "ml.models.prune",
          summary:
            "Dispatch artifact_op prune job to reclaim unused ML model cache on a machine (skips active runs).",
          capability: "machinelearning-models:manage",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "POST", path: "/v1/ml/cache/prune" },
          input: z.object({
            machineId: Z.min(1).max(128),
            slug: Z.min(1).max(128).optional(),
            maxCacheGb: z.number().finite().min(0).max(100_000).optional(),
            all: z.boolean().optional(),
          }),
          output: z.object({
            jobId: Z,
            skippedActiveSlugs: z.array(Z).optional(),
          }),
          extractScope: (inp) => ({ machineId: inp.machineId }),
        },
        async (inp) => {
          const slug = inp.slug ? assertValidSlug(inp.slug) : undefined;
          const present = await store.listMachinePresence(inp.machineId);
          const skippedActiveSlugs = present
            .filter((p) => p.activeRunCount > 0 && (!slug || p.slug === slug))
            .map((p) => p.slug);

          const res = await t.dispatchMachineArtifactOp({
            machineId: inp.machineId,
            op: "prune",
            params: {
              ...(slug ? { slug } : {}),
              ...(inp.maxCacheGb !== undefined ? { maxCacheGb: inp.maxCacheGb } : {}),
              ...(inp.all !== undefined ? { all: inp.all } : {}),
            },
          });
          return {
            jobId: res.jobId,
            ...(skippedActiveSlugs.length > 0 ? { skippedActiveSlugs } : {}),
          };
        },
      ),

      // 9. ml.models.scan
      definePluginAction(
        {
          name: "ml.models.scan",
          summary:
            "Trigger an immediate bounded local disk scan (runner_host) or volume inventory refresh (container_volume) on a machine.",
          capability: "machinelearning-models:manage",
          idempotent: true,
          http: { method: "POST", path: "/v1/ml/machines/:machineId/scan" },
          input: z.object({
            machineId: Z.min(1).max(128),
          }),
          output: z.object({ jobId: Z }),
          extractScope: (inp) => ({ machineId: inp.machineId }),
        },
        async (inp) => {
          const res = await t.dispatchMachineArtifactOp({
            machineId: inp.machineId,
            op: "scan",
            params: {},
          });
          return { jobId: res.jobId };
        },
      ),
    ].map(withThermyOptIn),
  );
}
