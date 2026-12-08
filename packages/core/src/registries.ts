import { z } from "zod";
import { PLUGIN_NAME_RE, SEMVER_RE } from "./plugin/manifest.ts";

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
    enabled: z.boolean(),
    url: RegistryUrlSchema,
  })
  .strict();
export type RegistryEntrySetting = z.output<typeof RegistryEntrySettingSchema>;

export const RegistryEntrySettingPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    url: RegistryUrlSchema.optional(),
  })
  .strict();
export type RegistryEntrySettingPatch = z.output<typeof RegistryEntrySettingPatchSchema>;

function makeDefaultEntry(key: SystemRegistryKey): RegistryEntrySetting {
  return { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES[key] };
}

export const SystemRegistriesSettingsSchema = z
  .object({
    offlineMode: z.boolean().default(false),
    templates: RegistryEntrySettingSchema.default(() => makeDefaultEntry("templates")),
    plugins: RegistryEntrySettingSchema.default(() => makeDefaultEntry("plugins")),
    updates: RegistryEntrySettingSchema.default(() => makeDefaultEntry("updates")),
  })
  .strict();
export type SystemRegistriesSettings = z.output<typeof SystemRegistriesSettingsSchema>;

export const SystemRegistriesSettingsPatchSchema = z
  .object({
    offlineMode: z.boolean().optional(),
    templates: RegistryEntrySettingPatchSchema.optional(),
    plugins: RegistryEntrySettingPatchSchema.optional(),
    updates: RegistryEntrySettingPatchSchema.optional(),
  })
  .strict();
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

export const PluginRegistryEntryV1Schema = z.object({
  name: z.string().regex(PLUGIN_NAME_RE, "Expected valid plugin slug"),
  version: semverStr,
  description: z.string().min(1),
  license: z.string().min(1).optional(),
  bundled: z.boolean(),
  category: z.string().min(1).optional(),
  provides: z.array(z.string().min(1)),
  needs: z.array(z.string().min(1)),
  minThermite: semverStr,
  defaultEnabled: z.boolean().optional(),
  uiSlots: z.array(z.string().min(1)),
  repoPath: z.string().min(1),
  tarballUrl: z.string().min(1).optional(),
  sha256: sha256Hex.optional(),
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
