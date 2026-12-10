export const ATTEMPT_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const ATTEMPT_ARTIFACT_SHA256_RE = /^[a-f0-9]{64}$/;
export const MAX_ATTEMPT_ARTIFACT_FILES = 16 as const;
export const MAX_ATTEMPT_ARTIFACT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_DYNAMIC_HIDDEN_FILES_BYTES = 256 * 1024; // 256 KiB
export const DYNAMIC_HIDDEN_MOUNT_AT = "/judge-hidden/dynamic" as const;

const HIDDEN_FEEDBACK_CATEGORY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}$/;

export function isValidAttemptArtifactName(name: string): boolean {
  if (typeof name !== "string") return false;
  if (!ATTEMPT_ARTIFACT_NAME_RE.test(name)) return false;
  return name !== "." && name !== "..";
}

export function inferAttemptArtifactMime(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".gz")) return "application/gzip";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * Sanitizes an optional non-leaking category string emitted by a dynamic hidden judge
 * (`hidden_feedback_category` or `feedback_category`). Rejects multiline strings,
 * JSON/bracket payloads, or oversized labels so hidden parameters cannot leak to workers.
 */
export function sanitizeHiddenFeedbackCategory(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  if (!HIDDEN_FEEDBACK_CATEGORY_RE.test(trimmed)) return undefined;
  return trimmed;
}
