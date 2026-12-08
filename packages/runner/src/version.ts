import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { THERMITE_VERSION } from "@thermite/core";

const DEFAULT_PACKAGE_JSON_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../package.json",
);
export const MAX_RUNNER_VERSION_LENGTH = 64;

/**
 * Normalizes a runner version string (trimmed, non-empty, <= 64 chars, no control chars)
 * or returns undefined when invalid/empty.
 */
export function normalizeRunnerVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RUNNER_VERSION_LENGTH || /[\r\n\0]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Reads the runner semver from `packages/runner/package.json` (or an explicit path in tests),
 * falling back to `@thermite/core`'s `THERMITE_VERSION` only if unavailable or invalid.
 */
export function readRunnerVersion(packageJsonPath = DEFAULT_PACKAGE_JSON_PATH): string {
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fromPkg = normalizeRunnerVersion((parsed as { version?: unknown }).version);
      if (fromPkg) return fromPkg;
    }
  } catch {
    // Fall back to workspace THERMITE_VERSION when package.json cannot be read.
  }
  return THERMITE_VERSION;
}

export const RUNNER_VERSION: string = readRunnerVersion();
