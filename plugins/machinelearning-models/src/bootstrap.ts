import { isValidRuntimeMountTarget } from "@thermite/core/api";
import type { CampaignRuntimeMount } from "@thermite/core/machine";
import type { BootstrapExtension, BootstrapExtensionTool, PluginApi } from "@thermite/core/plugin";
import {
  type HfClientOptions,
  parseHfSource,
  resolveDirectUrlModel,
  resolveHfModel,
  slugifyModel,
} from "./hf-client.ts";
import { assertValidSlug, redactSecrets } from "./ssrf.ts";
import type { MlModelStore } from "./store.ts";

export type MlBootstrapOptions = Readonly<{
  store: MlModelStore;
  getHfToken: () => Promise<string | null>;
  hfClientOpts?: HfClientOptions;
}>;

export function createMlBootstrapExtension(opts: MlBootstrapOptions): BootstrapExtension {
  const resolveTool: BootstrapExtensionTool = {
    name: "ml_resolve_hf_model",
    description:
      "Read-only lookup of a Hugging Face model repo or direct HTTPS weight URL. Returns pinned commitSha, file sizes, SHA-256 digests, format, pickle advisory, and a recommended runtime.mounts[] entry without downloading weights.",
    idempotent: true,
    writes: false,
    inputSchema: {
      type: "object",
      properties: {
        repoId: {
          type: "string",
          description: "Hugging Face repo ID (e.g. Qwen/Qwen2.5-7B-Instruct-GGUF) or HF URL",
        },
        revision: {
          type: "string",
          description: "Branch, tag, or 40-char commit SHA (default: main)",
        },
        url: { type: "string", description: "Direct HTTPS weight URL (alternative to repoId)" },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional file globs to filter weights (e.g. ['*Q4_K_M*.gguf', 'config.json'])",
        },
      },
    },
    async execute(rawInput) {
      const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<
        string,
        unknown
      >;
      const rawRepo = typeof input.repoId === "string" ? input.repoId.trim() : "";
      const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
      const rawRev = typeof input.revision === "string" ? input.revision.trim() : undefined;
      const files = Array.isArray(input.files)
        ? input.files.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;

      if (rawRepo) {
        const parsed = parseHfSource(rawRepo);
        const repoId = parsed?.repoId ?? rawRepo;
        const revision = rawRev ?? parsed?.revision ?? "main";
        const token = await opts.getHfToken();
        const meta = await resolveHfModel({ repoId, revision, files, token }, opts.hfClientOpts);
        return {
          slug: meta.suggestedSlug,
          source: `hf:${meta.repoId}`,
          revision: meta.commitSha,
          digest: meta.manifestDigest,
          format: meta.format,
          hasPickleWeights: meta.hasPickleWeights,
          gated: meta.gated,
          tokenConfigured: meta.tokenConfigured,
          license: meta.license ?? null,
          totalBytes: meta.totalBytes,
          fileCount: meta.files.length,
          files: meta.files.slice(0, 64),
          recommendedMount: {
            artifact: meta.suggestedSlug,
            target: meta.suggestedTarget,
            env: "MODEL_PATH",
            provider: "machinelearning-models",
            source: `hf:${meta.repoId}`,
            revision: meta.commitSha,
            digest: meta.manifestDigest,
            ...(files && files.length > 0 ? { files } : {}),
          },
        };
      }

      if (rawUrl) {
        const meta = await resolveDirectUrlModel({ url: rawUrl }, opts.hfClientOpts);
        return {
          slug: meta.suggestedSlug,
          source: `url:${meta.sourceUrl}`,
          digest: meta.manifestDigest,
          format: meta.format,
          hasPickleWeights: meta.hasPickleWeights,
          totalBytes: meta.totalBytes,
          files: meta.files,
          recommendedMount: {
            artifact: meta.suggestedSlug,
            target: meta.suggestedTarget,
            env: "MODEL_PATH",
            provider: "machinelearning-models",
            source: `url:${meta.sourceUrl}`,
            digest: meta.manifestDigest,
          },
        };
      }

      throw new Error("Provide either repoId or url to ml_resolve_hf_model.");
    },
  };

  const listTool: BootstrapExtensionTool = {
    name: "ml_list_available_models",
    description:
      "Read-only list of pinned Hugging Face/URL models and discovered runner-local models available for runtime.mounts[]. Never exposes raw host paths or secrets.",
    idempotent: true,
    writes: false,
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional search filter on slug, repoId, or format" },
        machineId: {
          type: "string",
          description: "Optional machineId to filter models present on that runner",
        },
      },
    },
    async execute(rawInput) {
      const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<
        string,
        unknown
      >;
      const q = typeof input.q === "string" ? input.q : undefined;
      const machineId = typeof input.machineId === "string" ? input.machineId : undefined;
      const res = await opts.store.listModels({ q, machineId, limit: 50 });
      return {
        items: res.items.map((m) => ({
          slug: m.slug,
          sourceKind: m.sourceKind,
          repoId: m.repoId ?? null,
          revision: m.revision ?? null,
          digest: m.manifestDigest,
          format: m.format,
          hasPickleWeights: m.hasPickleWeights,
          totalBytes: m.totalBytes,
          defaultTarget: m.defaultTarget,
          defaultEnv: m.defaultEnv,
          machines: m.machines.map((p) => ({
            machineId: p.machineId,
            source: p.source,
            storageTarget: p.storageTarget,
            status: p.status,
          })),
        })),
        cacheSummary: res.cacheSummary,
      };
    },
  };

  return {
    id: "machinelearning-models",
    getPromptSection() {
      return [
        "## ML Model Artifacts (`machinelearning-models` plugin)",
        "- When the user's objective mentions a Hugging Face model URL/repo or target weights, call `ml_resolve_hf_model` (or `ml_list_available_models` for already-pinned/local models) to obtain an immutable 40-char `revision` (`commitSha`) and `digest`.",
        '- Emit pinned read-only mounts in `runtime.mounts[]` with `provider: "machinelearning-models"`, `source: "hf:<org>/<repo>"` (or `url:https://...`), `revision`, `digest`, `target: "/models/<alias>"`, and `env: "MODEL_PATH"`.',
        "- Never put Hugging Face tokens or raw runner host paths inside `campaign.yaml`; target weights are staged offline as `:ro` mounts with `HF_HUB_OFFLINE=1`.",
      ].join("\n");
    },
    getTools() {
      return [resolveTool, listTool];
    },
    async normalizeProposedMount(mount: CampaignRuntimeMount): Promise<CampaignRuntimeMount> {
      const isMlMount =
        mount.provider === "machinelearning-models" ||
        mount.target.startsWith("/models/") ||
        Boolean(
          mount.source &&
            (mount.source.startsWith("hf:") ||
              mount.source.startsWith("huggingface:") ||
              mount.source.includes("huggingface.co/")),
        );
      if (!isMlMount) return mount;

      const parsedHf = mount.source ? parseHfSource(mount.source) : null;
      const normalizedSource = parsedHf
        ? `hf:${parsedHf.repoId}`
        : mount.source
          ? redactSecrets(mount.source.trim())
          : undefined;

      let artifact = mount.artifact;
      try {
        artifact = assertValidSlug(artifact);
      } catch {
        artifact = slugifyModel(parsedHf?.repoId ?? artifact);
      }

      const existing = await opts.store.getModelBySlug(artifact).catch(() => null);
      const rawTarget = mount.target.trim();
      const target = isValidRuntimeMountTarget(rawTarget, ["/models/"])
        ? rawTarget
        : (existing?.model.defaultTarget ?? `/models/${artifact.replace(/^ml\/(?:local\/)?/, "")}`);

      const revision = mount.revision ?? parsedHf?.revision ?? existing?.model.revision;
      const digest = mount.digest ?? existing?.model.manifestDigest;
      const env = mount.env ?? existing?.model.defaultEnv ?? "MODEL_PATH";

      return {
        ...mount,
        artifact,
        target,
        env,
        provider: "machinelearning-models",
        ...(normalizedSource ? { source: normalizedSource } : {}),
        ...(revision ? { revision } : {}),
        ...(digest ? { digest } : {}),
      };
    },
  };
}

export function registerMlBootstrapExtension(t: PluginApi, opts: MlBootstrapOptions): void {
  t.registerBootstrapExtension(createMlBootstrapExtension(opts));
}
