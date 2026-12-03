import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ThermiteError } from "@thermite/core/errors";
import {
  type PluginHost,
  type PluginManifest,
  type PluginSetup,
  type PluginSql,
  parsePluginManifest,
} from "@thermite/core/plugin";
import { createPluginSql } from "../record/index.ts";
import type { SecretsStore } from "../secrets.ts";

export const PLUGIN_SLUG_STRICT_RE = /^[a-z][a-z0-9-]{0,63}$/;
const FACTORY_EXPORT_RE = /^create[A-Z]\w*Plugin$/;
const PACKAGE_PREFIX = "@thermite/plugin-";

export type LoadPluginFromDiskOptions = Readonly<{
  pluginsDir: string;
  slug: string;
  sql: PluginSql;
  secrets: SecretsStore;
  pluginHost: PluginHost;
  settings?: Readonly<Record<string, unknown>>;
  onLog?: (msg: string) => void;
}>;

export type LoadedPluginSummary = Readonly<{
  name: string;
  version: string;
  description: string;
}>;

type PluginDefCandidate = {
  manifest?: unknown;
  setup: PluginSetup;
};

function isDirSync(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFileSync(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function isPluginDef(val: unknown): val is PluginDefCandidate {
  return (
    val !== null &&
    typeof val === "object" &&
    typeof (val as Record<string, unknown>).setup === "function"
  );
}

function toPluginStringSettings(raw?: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined || val === null) continue;
    out[key] = typeof val === "string" ? val : JSON.stringify(val);
  }
  return out;
}

function resolveInside(rootDir: string, relPath: string, label: string): string {
  const base = resolve(rootDir);
  const full = resolve(base, relPath);
  if (full === base || !full.startsWith(`${base}${sep}`)) {
    throw new ThermiteError("VALIDATION_ERROR", `${label} escapes plugin root.`);
  }
  return full;
}

const UNEXPANDED_COMPOSE_DEFAULT_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}$/;

export function parseEnablePluginsEnv(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  // podman-compose 1.3.0 passes unexpanded "${VAR:-default}" literally when VAR is absent from .env.
  const unwrapped = UNEXPANDED_COMPOSE_DEFAULT_RE.exec(trimmed)?.[1] ?? trimmed;
  const seen = new Set<string>();
  for (const part of unwrapped.split(",")) {
    const slug = part.trim();
    if (PLUGIN_SLUG_STRICT_RE.test(slug)) seen.add(slug);
  }
  return [...seen];
}

export function derivePluginSlugFromSource(source: string): string | null {
  const trimmed = source.trim();
  const stripped = trimmed.startsWith(PACKAGE_PREFIX)
    ? trimmed.slice(PACKAGE_PREFIX.length)
    : trimmed;
  return PLUGIN_SLUG_STRICT_RE.test(stripped) ? stripped : null;
}

export function resolvePluginsDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicitTrimmed = explicit?.trim();
  if (explicitTrimmed) {
    const dir = resolve(explicitTrimmed);
    return isDirSync(dir) ? dir : null;
  }
  const envTrimmed = env.THERMITE_PLUGINS_DIR?.trim();
  if (envTrimmed) {
    const dir = resolve(envTrimmed);
    return isDirSync(dir) ? dir : null;
  }
  const repoDefault = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../plugins");
  return isDirSync(repoDefault) ? repoDefault : null;
}

export function hasLocalPluginManifest(pluginsDir: string, slug: string): boolean {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) return false;
  try {
    const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
    return isFileSync(join(pluginDir, "plugin.json"));
  } catch {
    return false;
  }
}

export async function readLocalPluginManifest(
  pluginsDir: string,
  slug: string,
): Promise<PluginManifest | null> {
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) return null;
  const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
  const manifestPath = join(pluginDir, "plugin.json");
  if (!isFileSync(manifestPath)) return null;
  const parsed = parsePluginManifest(JSON.parse(await readFile(manifestPath, "utf8")) as unknown);
  if (parsed.name !== slug) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin manifest name "${parsed.name}" does not match directory "${slug}".`,
    );
  }
  return parsed;
}

function resolveEntryPath(pluginDir: string, manifest: PluginManifest): string {
  const ext = manifest.extensions["com.usethermite"];
  const candidates: string[] = [];
  if (ext.control) {
    candidates.push(resolveInside(pluginDir, ext.control, "Plugin control entry"));
  }
  candidates.push(join(pluginDir, "src", "index.ts"), join(pluginDir, "dist", "index.js"));
  for (const cand of candidates) {
    if (isFileSync(cand)) return cand;
  }
  throw new ThermiteError(
    "NOT_FOUND",
    `Plugin "${manifest.name}" has no readable entry module (src/index.ts or dist/index.js).`,
  );
}

function resolvePluginDefinition(
  mod: Record<string, unknown>,
  slug: string,
  diskManifest: PluginManifest,
): { manifest: PluginManifest; setup: PluginSetup } {
  const tryFactory = (fn: unknown): PluginDefCandidate | null => {
    if (typeof fn !== "function") return null;
    const out = (fn as (opts?: Record<string, unknown>) => unknown)({});
    return isPluginDef(out) ? out : null;
  };

  let candidate: PluginDefCandidate | null = null;
  if (typeof mod.default === "function") {
    candidate = tryFactory(mod.default);
  } else if (isPluginDef(mod.default)) {
    candidate = mod.default;
  }
  if (!candidate && typeof mod.createPlugin === "function") {
    candidate = tryFactory(mod.createPlugin);
  }
  if (!candidate) {
    for (const key of Object.keys(mod).sort()) {
      if (!FACTORY_EXPORT_RE.test(key)) continue;
      const got = tryFactory(mod[key]);
      if (got) {
        candidate = got;
        break;
      }
    }
  }
  if (!candidate && typeof mod.setup === "function") {
    candidate = { manifest: mod.manifest ?? diskManifest, setup: mod.setup as PluginSetup };
  }
  if (!candidate) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Plugin "${slug}" does not export a recognized plugin factory or setup function.`,
    );
  }
  const manifest = candidate.manifest ? parsePluginManifest(candidate.manifest) : diskManifest;
  if (manifest.name !== slug) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Loaded plugin manifest name "${manifest.name}" does not match "${slug}".`,
    );
  }
  return { manifest, setup: candidate.setup };
}

export async function loadPluginFromDisk(
  opts: LoadPluginFromDiskOptions,
): Promise<LoadedPluginSummary> {
  const { pluginsDir, slug, sql, secrets, pluginHost, settings, onLog } = opts;
  if (!PLUGIN_SLUG_STRICT_RE.test(slug)) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid plugin slug "${slug}".`);
  }
  const pluginDir = resolveInside(pluginsDir, slug, "Plugin directory");
  const diskManifest = await readLocalPluginManifest(pluginsDir, slug);
  if (!diskManifest) {
    throw new ThermiteError("NOT_FOUND", `Plugin manifest not found for "${slug}".`);
  }

  const entryPath = resolveEntryPath(pluginDir, diskManifest);
  const mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
  const { manifest, setup } = resolvePluginDefinition(mod, slug, diskManifest);

  const pluginSql = sql.begin && sql.unsafe ? await createPluginSql(sql, manifest.name) : sql;
  const pluginSecrets = secrets.forPlugin(manifest.name);
  const pluginSettings = toPluginStringSettings(settings);
  const log = onLog
    ? (...parts: unknown[]) => onLog(`[plugin:${manifest.name}] ${parts.map(String).join(" ")}`)
    : undefined;

  await pluginHost.load({
    manifest,
    setup,
    sql: pluginSql,
    secrets: pluginSecrets,
    settings: pluginSettings,
    ...(log ? { log } : {}),
  });

  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
  };
}
