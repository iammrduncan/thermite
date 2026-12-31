import { z } from "zod";
import { ThermiteError } from "../errors.ts";

const S1 = ["nav.item", "shell.corner", "run.header.action", "home.main"] as const;
const S2 = [
  "run.inspector.tab",
  "run.summary.main",
  "knowledge.toolbar",
  "setup.section",
  "compute.add_machine",
] as const;
const S3 = [
  "runtime.artifacts",
  "compute.machine.summary",
  "compute.machine.detail",
  "campaign.advanced.section",
  "campaign.guided",
] as const;
export const PLUGIN_UI_SLOTS = [...S1, ...S2, ...S3] as const;
export type PluginUiSlot = (typeof PLUGIN_UI_SLOTS)[number];
export const PLUGIN_CATEGORIES = [
  "networking",
  "knowledge",
  "compute",
  "device",
  "artifacts",
  "theme",
  "judge",
  "sync",
  "transport",
  "observability",
  "extensions",
] as const;
export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number] | (string & {});
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]*$/;
export const CAMPAIGN_MODE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const hexColor = z.string().regex(HEX_COLOR_RE, "Expected #hex color");
const themeMode = z.enum(["light", "dark"]);
const optB = z.boolean().optional();

export const ThemeMetaSchema = z
  .object({
    label: z.string().trim().min(1).max(64).describe("Display name of the theme preset."),
    modes: z
      .array(themeMode)
      .min(1)
      .max(2)
      .refine((ms) => new Set(ms).size === ms.length, "Duplicate theme mode")
      .optional()
      .describe("Supported color modes (light and/or dark)."),
    swatches: z
      .object({
        bg: hexColor.describe("Background swatch hex color."),
        fg: hexColor.describe("Foreground text swatch hex color."),
        accent: hexColor.describe("Brand accent swatch hex color."),
        card: hexColor.optional().describe("Optional surface card swatch hex color."),
      })
      .optional()
      .describe("Preview color swatches for the theme picker."),
    author: z.string().trim().min(1).max(80).optional().describe("Theme author or attribution."),
    gpuEffect: optB.describe(
      "True when the theme also draws a canvas or GPU effect with browser JavaScript.",
    ),
  })
  .describe("Theme plugin display metadata.");
export type ThemeMeta = z.infer<typeof ThemeMetaSchema>;

const s = z.string().min(1);
const optS = z.string().optional();
const slug = z.string().regex(PLUGIN_NAME_RE);
const ver = z.string().regex(SEMVER_RE);
const badPath = /^(?:[/\\]|[A-Za-z]:)|\0|(?:^|[/\\])\.\.(?:[/\\]|$)/;
const relPath = s.refine((v) => !badPath.test(v));
const rel = relPath.optional();
const UI_ENTRY_RE = /^\/v1\/plugins\/[a-z][a-z0-9-]*\/[A-Za-z0-9._/-]+$/;
const uiEntryPath = s.refine(
  (v) => UI_ENTRY_RE.test(v) && !v.includes("//") && !/(?:^|\/)\.\.(?:\/|$)/.test(v),
);
const uiEntry = uiEntryPath.optional();
export const PluginUiSchema = z.object({
  entry: z.union([uiEntryPath, relPath]).optional(),
  slots: z.array(z.enum(PLUGIN_UI_SLOTS)).optional(),
});
export type PluginUi = z.infer<typeof PluginUiSchema>;
const setting = z.object({ name: s, description: s, default: optS, secret: optB });
const need = z.union([s, z.object({ optional: optB, range: s.optional() })]);
const paths = { control: rel, runner: rel, page: rel, css: rel, migrations: rel, uiEntry };
const thermiteExt = z
  .object({
    minThermite: ver,
    ...paths,
    category: z.string().trim().min(1).max(64).optional(),
    provides: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
    defaultEnabled: optB,
    core: optB,
    /** `false`: the plugin stores nothing, so Control creates no `plugin_<name>` schema for it. */
    database: optB,
    ui: z.union([relPath, PluginUiSchema]).optional(),
    theme: ThemeMetaSchema.optional(),
    settings: z.array(setting).optional(),
    needs: z.record(slug, need).optional(),
    uiSlots: z.array(z.enum(PLUGIN_UI_SLOTS)).optional(),
  })
  .refine((e) => e.theme === undefined || e.css !== undefined, {
    message: "theme metadata requires a css entry",
  })
  .refine((e) => e.database !== false || e.migrations === undefined, {
    message: "database: false cannot be combined with migrations",
  });
const base = { name: slug, version: ver, description: s, license: s.optional() };
const ext = z.object({ "com.usethermite": thermiteExt }).passthrough();
export const PluginManifestSchema = z.object({ ...base, extensions: ext }).refine(
  (m) => {
    const t = m.extensions["com.usethermite"];
    const prefix = `/v1/plugins/${m.name}/`;
    if (t.uiEntry !== undefined && !t.uiEntry.startsWith(prefix)) return false;
    if (
      typeof t.ui === "object" &&
      t.ui.entry !== undefined &&
      t.ui.entry.startsWith("/v1/plugins/") &&
      !t.ui.entry.startsWith(prefix)
    ) {
      return false;
    }
    return true;
  },
  { message: "uiEntry must start with /v1/plugins/<plugin-name>/" },
);
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export function pluginSchemaName(name: string): string {
  if (!PLUGIN_NAME_RE.test(name)) throw new ThermiteError("VALIDATION_ERROR", `Invalid "${name}"`);
  return `plugin_${name.replaceAll("-", "_")}`;
}
export function parsePluginManifest(raw: unknown): PluginManifest {
  const r = PluginManifestSchema.safeParse(raw);
  if (!r.success) throw new ThermiteError("VALIDATION_ERROR", "Invalid manifest", r.error.issues);
  return r.data;
}
