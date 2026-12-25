import { z } from "zod";
import { compareSemver } from "./plugin/fit.ts";
import { PLUGIN_NAME_RE, SEMVER_RE } from "./plugin/manifest.ts";

export { compareSemver };

export const SYSTEM_REGISTRY_KEYS = ["templates", "plugins", "updates"] as const;
export type SystemRegistryKey = (typeof SYSTEM_REGISTRY_KEYS)[number];

export const DEFAULT_SYSTEM_REGISTRIES = Object.freeze({
  templates: "https://usethermite.com/examples/registry.json",
  plugins: "https://usethermite.com/plugins/registry.json",
  updates: "https://usethermite.com/releases.json",
} as const);

export const DEFAULT_REGISTRY_CACHE_TTL_MS = 15 * 60 * 1000;
export const MAX_REGISTRY_URL_LENGTH = 2048;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

const WHITESPACE_RE = /\s/;
const HTTP_SCHEME_RE = /^https?:\/\//i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function extractRawAuthority(urlWithScheme: string): string {
  const schemeSep = urlWithScheme.indexOf("://");
  if (schemeSep === -1) return "";
  const afterScheme = urlWithScheme.slice(schemeSep + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  return authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
}

/**
 * Validates a system registry URL:
 * - http:// or https:// scheme only
 * - non-empty host
 * - no embedded userinfo (`user:pass@`, `user@`, or bare `@` in authority)
 * - no whitespace, control characters, or authority backslashes
 */
export function isValidRegistryUrl(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > MAX_REGISTRY_URL_LENGTH) return false;
  if (WHITESPACE_RE.test(raw) || hasControlChars(raw)) return false;
  if (!HTTP_SCHEME_RE.test(raw)) return false;

  const rawAuthority = extractRawAuthority(raw);
  if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes("\\")) {
    return false;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!parsed.hostname) return false;
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    return true;
  } catch {
    return false;
  }
}

const RegistryUrlSchema = z
  .string()
  .min(1)
  .max(MAX_REGISTRY_URL_LENGTH)
  .refine(isValidRegistryUrl, {
    message:
      "Registry URL must be an http(s) URL with a non-empty host, no embedded credentials, and no whitespace or control characters.",
  });

export const RegistryEntrySettingSchema = z
  .object({
    enabled: z.boolean().describe("Enable fetching this remote registry feed."),
    url: RegistryUrlSchema.describe(
      "HTTP(S) URL for this registry JSON feed without embedded credentials.",
    ),
  })
  .strict()
  .describe("Remote registry feed toggle and URL.");
export type RegistryEntrySetting = z.output<typeof RegistryEntrySettingSchema>;

export const RegistryEntrySettingPatchSchema = z
  .object({
    enabled: z
      .boolean()
      .optional()
      .describe("Enable or disable fetching this remote registry feed."),
    url: RegistryUrlSchema.optional().describe(
      "Override the HTTP(S) URL for this registry JSON feed.",
    ),
  })
  .strict()
  .describe("Partial update to a single registry feed setting.");
export type RegistryEntrySettingPatch = z.output<typeof RegistryEntrySettingPatchSchema>;

function makeDefaultEntry(key: SystemRegistryKey): RegistryEntrySetting {
  return { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES[key] };
}

export const SystemRegistriesSettingsSchema = z
  .object({
    offlineMode: z
      .boolean()
      .default(false)
      .describe("Disable all outbound registry fetches and rely only on bundled or cached feeds."),
    templates: RegistryEntrySettingSchema.default(() => makeDefaultEntry("templates")).describe(
      "Campaign starter template registry configuration.",
    ),
    plugins: RegistryEntrySettingSchema.default(() => makeDefaultEntry("plugins")).describe(
      "Plugin catalog and update registry configuration.",
    ),
    updates: RegistryEntrySettingSchema.default(() => makeDefaultEntry("updates")).describe(
      "Control release manifest registry configuration.",
    ),
  })
  .strict()
  .describe("Control system registry and offline-mode settings.");
export type SystemRegistriesSettings = z.output<typeof SystemRegistriesSettingsSchema>;

export const SystemRegistriesSettingsPatchSchema = z
  .object({
    offlineMode: z
      .boolean()
      .optional()
      .describe("Enable or disable strict offline mode across all system registries."),
    templates: RegistryEntrySettingPatchSchema.optional().describe(
      "Partial update to the campaign templates registry setting.",
    ),
    plugins: RegistryEntrySettingPatchSchema.optional().describe(
      "Partial update to the plugins registry setting.",
    ),
    updates: RegistryEntrySettingPatchSchema.optional().describe(
      "Partial update to the Control release updates registry setting.",
    ),
  })
  .strict()
  .describe("Partial update to Control system registry and offline-mode settings.");
export type SystemRegistriesSettingsPatch = z.output<typeof SystemRegistriesSettingsPatchSchema>;

function resolveRegistryEntry(rawEntry: unknown, key: SystemRegistryKey): RegistryEntrySetting {
  const defaultUrl = DEFAULT_SYSTEM_REGISTRIES[key];
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return { enabled: true, url: defaultUrl };
  }
  const rec = rawEntry as Record<string, unknown>;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;
  const url = typeof rec.url === "string" && isValidRegistryUrl(rec.url) ? rec.url : defaultUrl;
  return { enabled, url };
}

export function resolveSystemRegistriesSettings(raw?: unknown): SystemRegistriesSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      offlineMode: false,
      templates: makeDefaultEntry("templates"),
      plugins: makeDefaultEntry("plugins"),
      updates: makeDefaultEntry("updates"),
    };
  }
  const rec = raw as Record<string, unknown>;
  return {
    offlineMode: typeof rec.offlineMode === "boolean" ? rec.offlineMode : false,
    templates: resolveRegistryEntry(rec.templates, "templates"),
    plugins: resolveRegistryEntry(rec.plugins, "plugins"),
    updates: resolveRegistryEntry(rec.updates, "updates"),
  };
}

export function mergeSystemRegistriesSettings(
  current: SystemRegistriesSettings,
  patch: SystemRegistriesSettingsPatch,
): SystemRegistriesSettings {
  const nextEntry = (key: SystemRegistryKey): RegistryEntrySetting => {
    const base = current[key];
    const delta = patch[key];
    return {
      enabled: delta?.enabled ?? base.enabled,
      url: delta?.url ?? base.url,
    };
  };
  return {
    offlineMode: patch.offlineMode ?? current.offlineMode,
    templates: nextEntry("templates"),
    plugins: nextEntry("plugins"),
    updates: nextEntry("updates"),
  };
}

export function isSystemRegistryActive(
  settings: SystemRegistriesSettings,
  key: SystemRegistryKey,
): boolean {
  return !settings.offlineMode && settings[key].enabled;
}

export function countActiveSystemRegistries(settings: SystemRegistriesSettings): number {
  if (settings.offlineMode) return 0;
  let count = 0;
  for (const key of SYSTEM_REGISTRY_KEYS) {
    if (settings[key].enabled) count += 1;
  }
  return count;
}

const sha256Hex = z
  .string()
  .regex(SHA256_HEX_RE, "Expected 64-character lowercase hex SHA-256 digest");
const semverStr = z.string().regex(SEMVER_RE, "Expected semantic version");

export const TemplateRegistryModeSchema = z.enum(["hill_climb", "goal", "research"]);
export type TemplateRegistryMode = z.output<typeof TemplateRegistryModeSchema>;

export const TemplateRegistryEntryV1Schema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mode: TemplateRegistryModeSchema,
  categories: z.array(z.string().min(1)),
  tags: z.array(z.string().min(1)),
  summary: z.string().min(1),
  yamlUrl: z.string().min(1),
  sha256: sha256Hex,
});
export type TemplateRegistryEntryV1 = z.output<typeof TemplateRegistryEntryV1Schema>;

export const TemplatesRegistryV1Schema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().min(1),
  templates: z.array(TemplateRegistryEntryV1Schema),
});
export type TemplatesRegistryV1 = z.output<typeof TemplatesRegistryV1Schema>;

export const PLUGIN_TIERS = ["oss", "pro", "enterprise"] as const;
export const PluginTierSchema = z.enum(PLUGIN_TIERS);
export type PluginTier = z.output<typeof PluginTierSchema>;

export const COMMERCIAL_PLUGIN_TIERS = ["pro", "enterprise"] as const;
export const CommercialPluginTierSchema = z.enum(COMMERCIAL_PLUGIN_TIERS);
export type CommercialPluginTier = z.output<typeof CommercialPluginTierSchema>;

export const CommercialPluginCatalogEntryV1Schema = z.object({
  name: z.string().regex(PLUGIN_NAME_RE, "Expected valid plugin slug"),
  version: semverStr,
  description: z.string().min(1),
  tier: CommercialPluginTierSchema,
  category: z.string().min(1).optional(),
  provides: z.array(z.string().min(1)).default([]),
  needs: z.array(z.string().min(1)).default([]),
  minThermite: semverStr,
  uiSlots: z.array(z.string().min(1)).default([]),
});
export type CommercialPluginCatalogEntryV1 = z.output<typeof CommercialPluginCatalogEntryV1Schema>;

export const CommercialPluginsCatalogV1Schema = z.object({
  schemaVersion: z.literal(1),
  plugins: z.array(CommercialPluginCatalogEntryV1Schema),
});
export type CommercialPluginsCatalogV1 = z.output<typeof CommercialPluginsCatalogV1Schema>;

export const PluginRegistryEntryV1Schema = z
  .object({
    name: z.string().regex(PLUGIN_NAME_RE, "Expected valid plugin slug"),
    version: semverStr,
    description: z.string().min(1),
    license: z.string().min(1).optional(),
    bundled: z.boolean(),
    core: z.boolean().optional(),
    tier: PluginTierSchema.optional(),
    installable: z.boolean().optional(),
    category: z.string().min(1).optional(),
    provides: z.array(z.string().min(1)),
    needs: z.array(z.string().min(1)),
    minThermite: semverStr,
    defaultEnabled: z.boolean().optional(),
    uiSlots: z.array(z.string().min(1)),
    repoPath: z.string().min(1).optional(),
    tarballUrl: z.string().min(1).optional(),
    sha256: sha256Hex.optional(),
    updateSummary: z.string().min(1).max(500).optional(),
    changelogUrl: RegistryUrlSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    const isCommercial = entry.tier === "pro" || entry.tier === "enterprise";
    if (!isCommercial && !entry.repoPath) {
      ctx.addIssue({
        code: "custom",
        path: ["repoPath"],
        message: "Expected non-empty repoPath for open-source plugin registry entries",
      });
    }
  });
export type PluginRegistryEntryV1 = z.output<typeof PluginRegistryEntryV1Schema>;

export const PluginsRegistryV1Schema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().min(1),
  plugins: z.array(PluginRegistryEntryV1Schema),
});
export type PluginsRegistryV1 = z.output<typeof PluginsRegistryV1Schema>;

export const ReleaseChannelsV1Schema = z.object({
  stable: semverStr.nullable(),
  prerelease: semverStr.nullable(),
});
export type ReleaseChannelsV1 = z.output<typeof ReleaseChannelsV1Schema>;

export const ReleaseRegistryEntryV1Schema = z.object({
  version: semverStr,
  tag: z.string().min(1),
  publishedAt: z.string().min(1),
  image: z.string().min(1),
  digest: z.string().min(1).optional(),
  sourceTarballSha256: sha256Hex.optional(),
  minRunnerVersion: semverStr,
  notesUrl: z.string().min(1),
});
export type ReleaseRegistryEntryV1 = z.output<typeof ReleaseRegistryEntryV1Schema>;

export const ReleasesRegistryV1Schema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().min(1),
  latest: semverStr,
  channels: ReleaseChannelsV1Schema,
  releases: z.array(ReleaseRegistryEntryV1Schema),
});
export type ReleasesRegistryV1 = z.output<typeof ReleasesRegistryV1Schema>;

export type ParsedSemver = Readonly<{
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
  build: readonly string[];
  raw: string;
}>;

/**
 * Pure Sans-I/O SemVer 2.0.0 parser. Returns `null` on missing or malformed versions.
 */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = m[4] ? m[4].split(".") : [];
  const build = m[5] ? m[5].split(".") : [];
  return { major, minor, patch, prerelease, build, raw };
}

export function isPrereleaseVersion(version: string | null | undefined): boolean {
  const parsed = parseSemver(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

/**
 * Non-throwing SemVer 2.0.0 strict-greater comparison (`candidate > current`).
 * Returns `false` when either version is missing or malformed.
 */
export function isVersionNewer(
  candidate: string | null | undefined,
  current: string | null | undefined,
): boolean {
  const c = parseSemver(candidate);
  const cur = parseSemver(current);
  if (!c || !cur) return false;
  return compareSemver(c.raw, cur.raw) > 0;
}

export const RUNNER_VERSION_STATUSES = ["current", "outdated", "incompatible", "unknown"] as const;
export const RunnerVersionStatusSchema = z.enum(RUNNER_VERSION_STATUSES);
export type RunnerVersionStatus = (typeof RUNNER_VERSION_STATUSES)[number];

/**
 * Classifies a runner daemon's reported SemVer against Control's version and optional
 * `minRunnerVersion` floor.
 * - `"unknown"` when `runnerVersion` or `controlVersion` is absent/malformed.
 * - `"incompatible"` when below a valid `minRunnerVersion`, when runner major exceeds Control
 *   major, or (without `minRunnerVersion`) when runner and Control majors differ.
 * - `"outdated"` when compatible but strictly behind Control (`runner < control`).
 * - `"current"` when compatible and `runner >= control`.
 */
export function classifyRunnerVersion(
  runnerVersion: string | null | undefined,
  controlVersion: string | null | undefined,
  minRunnerVersion?: string | null | undefined,
): RunnerVersionStatus {
  const runner = parseSemver(runnerVersion);
  const control = parseSemver(controlVersion);
  if (!runner || !control) return "unknown";

  const minRunner = parseSemver(minRunnerVersion);
  if (minRunner) {
    if (compareSemver(runner.raw, minRunner.raw) < 0) return "incompatible";
    if (runner.major > control.major) return "incompatible";
  } else if (runner.major !== control.major) {
    return "incompatible";
  }

  if (compareSemver(runner.raw, control.raw) < 0) return "outdated";
  return "current";
}

export const CONTROL_UPDATE_CHANNELS = ["stable", "prerelease"] as const;
export const ControlUpdateChannelSchema = z.enum(CONTROL_UPDATE_CHANNELS);
export type ControlUpdateChannel = (typeof CONTROL_UPDATE_CHANNELS)[number];

export type ResolvedControlRelease = Readonly<{
  channel: ControlUpdateChannel;
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  release: ReleaseRegistryEntryV1 | null;
}>;

/**
 * Selects the target Control version from `releases.json`:
 * - While running a prerelease (e.g. `1.0.0-alpha.0`) or `< 1.0.0`, compares against
 *   `releases.latest` so `1.0.0` cutover is detected automatically.
 * - Once on stable (`>= 1.0.0` without prerelease identifiers), compares strictly against
 *   `releases.channels.stable`.
 */
export function resolveLatestControlVersion(
  currentVersion: string,
  releases: ReleasesRegistryV1 | null | undefined,
): ResolvedControlRelease {
  const parsedCurrent = parseSemver(currentVersion);
  const channel: ControlUpdateChannel =
    parsedCurrent !== null && parsedCurrent.prerelease.length === 0 && parsedCurrent.major >= 1
      ? "stable"
      : "prerelease";
  if (!parsedCurrent || !releases) {
    return {
      channel,
      current: currentVersion,
      latest: null,
      updateAvailable: false,
      release: null,
    };
  }
  const rawCandidate = channel === "stable" ? releases.channels.stable : releases.latest;
  const parsedCandidate = parseSemver(rawCandidate);
  const latest = parsedCandidate ? parsedCandidate.raw : null;
  const updateAvailable = latest !== null && isVersionNewer(latest, parsedCurrent.raw);
  const release =
    latest !== null ? (releases.releases.find((r) => r.version === latest) ?? null) : null;
  return { channel, current: currentVersion, latest, updateAvailable, release };
}

export * from "./docs-manifest.ts";
