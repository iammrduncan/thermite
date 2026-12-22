import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import {
  AGENT_EXTENSION_CONFIGURABLE_ROLES,
  type AgentExtensionConfigurableRole,
  type CampaignExtensionOverride,
  MAX_SKILL_PACKAGE_BYTES,
  roleAllowsExternalTools,
  roleAllowsSecretOrStdioTools,
} from "@thermite/core/plugin";
import { type ResolveHost, readResponseBytesBounded, safeHttpsFetch } from "./ssrf.ts";
import type { SkillsMcpEntryKind, SkillsMcpEntryRecord } from "./store.ts";
import {
  ingestSkillFilesJson,
  MAX_SKILL_ZIP_BYTES,
  type ParsedSkillPackage,
  parseSkillZipBuffer,
} from "./zip.ts";

export type StarterSkillPackSpec = Readonly<{
  id: string;
  name: string;
  description: string;
  source: string;
  defaultRoles: readonly AgentExtensionConfigurableRole[];
  parsed: ParsedSkillPackage;
}>;

export type FetchRemoteSkillOptions = Readonly<{
  isOfflineMode: () => Promise<boolean> | boolean;
  baseFetch?: typeof fetch;
  resolveHost?: ResolveHost;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

const VALID_ROLE_SET: ReadonlySet<string> = new Set(AGENT_EXTENSION_CONFIGURABLE_ROLES);
const SKILLS_SH_RE = /^skills\.sh\/([a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+)$/;

const CUDA_PTX_MD = readFileSync(
  new URL("../packs/cuda-ptx-checklist.md", import.meta.url),
  "utf8",
);
const BENCH_RIGOR_MD = readFileSync(
  new URL("../packs/statistical-benchmark-rigor.md", import.meta.url),
  "utf8",
);

const CUDA_REFERENCE_MD = [
  "# CUDA / PTX Quick Hardware Bounds Reference",
  "",
  "- Warp width: 32 lanes (coalesced 128-byte cache lines = 32 x 4-byte floats).",
  "- Shared memory banks: 32 banks x 4 bytes; pad row stride by +1 (4B) or XOR swizzle.",
  "- Always confirm register count and local memory spills via `ptxas --verbose`.",
  "- Static reference file only (never executed).",
].join("\n");

const BENCH_REFERENCE_MD = [
  "# Paired AB/BA Block Template (Static Reference)",
  "",
  "Recommended paired trial schedule:",
  "1. Warmup: discard initial N iterations until JIT/clocks stabilize.",
  "2. Interleaved blocks: run `[A, B, B, A]` across K independent blocks.",
  "3. Report median paired ratio, bootstrap 95% CI, and sample count K.",
  "- Static reference file only (never executed).",
].join("\n");

let cachedStarterPacks: readonly StarterSkillPackSpec[] | null = null;

/** Returns the built-in curated static UTF-8 starter skill packs with canonical SHA-256 manifests. */
export function loadBuiltInStarterPacks(): readonly StarterSkillPackSpec[] {
  if (cachedStarterPacks) return cachedStarterPacks;
  cachedStarterPacks = Object.freeze([
    Object.freeze({
      id: "skill-cuda-ptx-checklist",
      name: "cuda-ptx-checklist",
      description:
        "Occupancy, shared-memory bank-conflict, coalescing, and warp-specialization checklist for CUDA/PTX kernels.",
      source: "Built-in starter pack",
      defaultRoles: Object.freeze(["worker_code", "teacher", "reviewer"] as const),
      parsed: ingestSkillFilesJson([
        { path: "SKILL.md", contentUtf8: CUDA_PTX_MD },
        { path: "references/hardware-bounds.md", contentUtf8: CUDA_REFERENCE_MD },
      ]),
    }),
    Object.freeze({
      id: "skill-statistical-benchmark-rigor",
      name: "statistical-benchmark-rigor",
      description:
        "A/A baseline calibration, paired AB/BA variance checks, bootstrap CIs, and guard separation guidelines.",
      source: "Built-in starter pack",
      defaultRoles: Object.freeze([
        "worker_code",
        "worker_research",
        "teacher",
        "reviewer",
        "auditor",
      ] as const),
      parsed: ingestSkillFilesJson([
        { path: "SKILL.md", contentUtf8: BENCH_RIGOR_MD },
        { path: "references/paired-ab-ba.md", contentUtf8: BENCH_REFERENCE_MD },
      ]),
    }),
  ]);
  return cachedStarterPacks;
}

/** Returns whether a role is structurally permitted to bind an entry of `(kind, usesSecrets)`. */
export function isRoleAllowedForEntry(
  kind: SkillsMcpEntryKind,
  usesSecrets: boolean,
  role: AgentExtensionConfigurableRole,
): boolean {
  if (kind === "web_search") return false;
  if (kind === "skill_package") return true;
  if (!roleAllowsExternalTools(role)) return false;
  if ((kind === "stdio_mcp" || usesSecrets) && !roleAllowsSecretOrStdioTools(role)) {
    return false;
  }
  return true;
}

/**
 * Validates requested role bindings against the Core Trust-Wall.
 * Throws `400 VALIDATION_ERROR` when attempting to bind MCP tools to walled roles
 * (`worker_code`, `reviewer`, `auditor`), `combiner`, or `stdio_mcp`/secret tools to `worker_research`.
 */
export function validateEntryRoles(
  kind: SkillsMcpEntryKind,
  usesSecrets: boolean,
  rawRoles: readonly string[],
): readonly AgentExtensionConfigurableRole[] {
  const out: AgentExtensionConfigurableRole[] = [];
  const seen = new Set<AgentExtensionConfigurableRole>();
  for (const raw of rawRoles) {
    if (raw === "combiner") {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Role "combiner" is structurally denied and cannot receive extensions.',
      );
    }
    if (!VALID_ROLE_SET.has(raw)) {
      throw new ThermiteError("VALIDATION_ERROR", `Unknown agent role "${raw}".`);
    }
    const role = raw as AgentExtensionConfigurableRole;
    if (!isRoleAllowedForEntry(kind, usesSecrets, role)) {
      if (kind === "stdio_mcp" || usesSecrets) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `Role "${role}" cannot be bound to ${kind === "stdio_mcp" ? "stdio_mcp" : "secret-authenticated"} entries (only "teacher" is permitted).`,
        );
      }
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Role "${role}" is structurally air-gapped from external ${kind} tools.`,
      );
    }
    if (!seen.has(role)) {
      seen.add(role);
      out.push(role);
    }
  }
  return Object.freeze(out);
}

/**
 * Resolves the effective enabled state of every entry for a specific agent role after merging
 * workspace defaults with an optional campaign `manifest.extensions["skills-mcp"]` override.
 * Always clamps strictly to the Trust-Wall.
 */
export function resolveEffectiveEntriesForRole(
  entries: readonly SkillsMcpEntryRecord[],
  role: AgentExtensionConfigurableRole,
  override?: CampaignExtensionOverride,
): readonly SkillsMcpEntryRecord[] {
  if (override?.enabled === false) return [];
  const inheritDefaults = override?.inheritWorkspaceDefaults !== false;
  const disabledIds = new Set(override?.disabledIds ?? []);
  const enabledIds = new Set(override?.enabledIds ?? []);
  const roleOverrides = override?.roleOverrides ?? {};

  const out: SkillsMcpEntryRecord[] = [];
  for (const entry of entries) {
    if (!entry.enabled) continue;
    if (!isRoleAllowedForEntry(entry.kind, entry.usesSecrets, role)) continue;
    if (disabledIds.has(entry.id)) continue;

    // Support both roleOverrides[entryId][role] and roleOverrides[role][entryId] layouts cleanly.
    const byEntry = roleOverrides[entry.id]?.[role];
    const byRole = roleOverrides[role]?.[entry.id];
    const explicit = byEntry !== undefined ? byEntry : byRole;

    let active: boolean;
    if (explicit !== undefined) {
      active = explicit;
    } else if (enabledIds.has(entry.id)) {
      active = true;
    } else if (inheritDefaults) {
      active = entry.roles.includes(role);
    } else {
      active = false;
    }

    if (active) out.push(entry);
  }
  return Object.freeze(out);
}

/** Computes a per-role effective summary across all 5 configurable roles for preview/UI. */
export function resolveEffectiveMatrix(
  entries: readonly SkillsMcpEntryRecord[],
  override?: CampaignExtensionOverride,
): Readonly<Record<AgentExtensionConfigurableRole, readonly string[]>> {
  const result = {} as Record<AgentExtensionConfigurableRole, readonly string[]>;
  for (const role of AGENT_EXTENSION_CONFIGURABLE_ROLES) {
    result[role] = resolveEffectiveEntriesForRole(entries, role, override).map((e) => e.id);
  }
  return Object.freeze(result);
}

function normalizeRemoteSkillSourceUrl(source: string): string {
  const trimmed = source.trim();
  const skillsMatch = SKILLS_SH_RE.exec(trimmed);
  if (skillsMatch?.[1]) {
    return `https://skills.sh/${skillsMatch[1]}`;
  }
  return trimmed;
}

/**
 * Fetches a remote static skill package (`.zip`, JSON `{ files }`, or raw `SKILL.md`) over
 * SSRF-safe HTTPS honoring `isOfflineMode()` (`0` outbound fetches when offline).
 */
export async function fetchRemoteSkillPackage(
  rawSource: string,
  opts: FetchRemoteSkillOptions,
): Promise<Readonly<{ source: string; parsed: ParsedSkillPackage }>> {
  if (await opts.isOfflineMode()) {
    throw new ThermiteError(
      "FORBIDDEN",
      "Offline mode is active; remote skill installation is blocked.",
    );
  }
  const targetUrl = normalizeRemoteSkillSourceUrl(rawSource);
  const res = await safeHttpsFetch(
    targetUrl,
    {
      method: "GET",
      headers: { accept: "application/zip, application/json, text/markdown, text/plain" },
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    {
      baseFetch: opts.baseFetch,
      resolveHost: opts.resolveHost,
      timeoutMs: opts.timeoutMs,
    },
  );
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw new ThermiteError("INTERNAL", `Remote skill source returned HTTP ${res.status}.`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const isZipHint =
    contentType.includes("application/zip") ||
    contentType.includes("application/octet-stream") ||
    targetUrl.toLowerCase().endsWith(".zip");
  const bytes = await readResponseBytesBounded(
    res,
    isZipHint ? MAX_SKILL_ZIP_BYTES : MAX_SKILL_PACKAGE_BYTES,
    "Remote skill package",
  );

  // Detect ZIP magic bytes (`PK\x03\x04`)
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    return Object.freeze({ source: targetUrl, parsed: parseSkillZipBuffer(bytes) });
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "Remote skill payload is neither a valid ZIP archive nor UTF-8 text.",
    );
  }

  if (contentType.includes("application/json") || text.trimStart().startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      parsedJson = null;
    }
    if (
      parsedJson &&
      typeof parsedJson === "object" &&
      !Array.isArray(parsedJson) &&
      Array.isArray((parsedJson as Record<string, unknown>).files)
    ) {
      const files = (parsedJson as { files: unknown[] }).files
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
        .map((f) => ({
          path: String(f.path ?? ""),
          contentUtf8: String(f.contentUtf8 ?? ""),
        }));
      return Object.freeze({ source: targetUrl, parsed: ingestSkillFilesJson(files) });
    }
  }

  return Object.freeze({
    source: targetUrl,
    parsed: ingestSkillFilesJson([{ path: "SKILL.md", contentUtf8: text }]),
  });
}
