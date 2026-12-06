import type { CampaignRuntimeMount } from "@thermite/core/machine";
import {
  organizeModelFiles,
  registerMachineLearningModelsUi as registerClientUi,
} from "./client.mjs";

export { organizeModelFiles };

export const ML_MODELS_PLUGIN_NAME = "machinelearning-models" as const;
export const ML_MODELS_TAB_ID = "ml-models" as const;
export const ML_MODELS_SETUP_SLOT_ID = "machinelearning-models" as const;
export const ML_MODELS_UI_ENTRY = "/v1/plugins/machinelearning-models/ui.js" as const;

export const ML_MODELS_UI_SLOTS = [
  "nav.item",
  "runtime.artifacts",
  "compute.machine.summary",
  "compute.machine.detail",
  "setup.section",
] as const;

export type MlModelsUiSlot = (typeof ML_MODELS_UI_SLOTS)[number];

export const ML_MODELS_ENDPOINTS = Object.freeze({
  list: "/v1/ml/models",
  get: (slug: string) => `/v1/ml/models/${encodeURIComponent(slug)}`,
  resolve: "/v1/ml/models/resolve",
  pin: "/v1/ml/models/pin",
  unpin: (slug: string) => `/v1/ml/models/${encodeURIComponent(slug)}`,
  prewarm: (slug: string) => `/v1/ml/models/${encodeURIComponent(slug)}/prewarm`,
  verify: (slug: string) => `/v1/ml/models/${encodeURIComponent(slug)}/verify`,
  prune: "/v1/ml/cache/prune",
  scan: (machineId: string) => `/v1/ml/machines/${encodeURIComponent(machineId)}/scan`,
  token: "/v1/plugins/machinelearning-models/token",
  tokenTest: "/v1/plugins/machinelearning-models/token/test",
  settings: "/v1/plugins/machinelearning-models/settings",
  brokerResolve: "/v1/plugins/machinelearning-models/broker/resolve",
});

export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

export function buildMlMountSpec(
  input: Readonly<{
    slug: string;
    target?: string;
    env?: string;
    source: string;
    revision?: string;
    digest?: string;
    files?: readonly string[];
    optional?: boolean;
  }>,
): CampaignRuntimeMount {
  return {
    artifact: input.slug,
    target: input.target ?? `/models/${input.slug.replace(/^ml\/(?:local\/)?/, "")}`,
    env: input.env ?? "MODEL_PATH",
    provider: ML_MODELS_PLUGIN_NAME,
    source: input.source,
    ...(input.revision ? { revision: input.revision } : {}),
    ...(input.digest ? { digest: input.digest } : {}),
    ...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
    ...(input.optional !== undefined ? { optional: input.optional } : {}),
  };
}

export function registerMachineLearningModelsUi(runtime?: unknown): () => void {
  return registerClientUi(runtime);
}
