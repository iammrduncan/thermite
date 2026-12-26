import { z } from "zod";

export const DOCS_MANIFEST_SURFACES = ["website", "portal", "thermy"] as const;
export const DocsManifestSurfaceSchema = z.enum(DOCS_MANIFEST_SURFACES);
export type DocsManifestSurface = z.output<typeof DocsManifestSurfaceSchema>;

export const DOCS_MANIFEST_SECTIONS = [
  "Tutorials",
  "How-to",
  "Reference",
  "Explanation",
  "Plugins",
  "Templates",
] as const;
export const DocsManifestSectionSchema = z.enum(DOCS_MANIFEST_SECTIONS);
export type DocsManifestSection = z.output<typeof DocsManifestSectionSchema>;

export const THERMY_DOCS_SECTIONS = ["core", "plugins", "templates"] as const;
export const ThermyDocsSectionSchema = z.enum(THERMY_DOCS_SECTIONS);
export type ThermyDocsSection = z.output<typeof ThermyDocsSectionSchema>;

export const DOCS_MANIFEST_FORMATS = ["markdown", "text", "yaml", "json"] as const;
export const DocsManifestFormatSchema = z.enum(DOCS_MANIFEST_FORMATS);
export type DocsManifestFormat = z.output<typeof DocsManifestFormatSchema>;

export const THERMY_EXTERNAL_DOCS_LINKS = Object.freeze({
  website: "https://usethermite.com",
  docs: "https://usethermite.com/docs/",
  api: "https://usethermite.com/api/",
  llmsTxt: "https://usethermite.com/llms.txt",
  plugins: "https://usethermite.com/plugins/",
  examples: "https://usethermite.com/examples/",
  releases: "https://usethermite.com/releases.json",
  repo: "https://github.com/iammrduncan/thermite",
} as const);
export type ThermyExternalDocsLinks = typeof THERMY_EXTERNAL_DOCS_LINKS;

const DOC_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const WEBSITE_SLUG_RE = /^(?:[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*)?$/;
const WEBSITE_PATH_RE = /^\/(?:[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\/?)?$/;

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const BUNDLED_PLUGIN_README_RE =
  /^packages\/control\/src\/plugins\/[a-z0-9][a-z0-9-]*\/readme\.md$/;

export function isSafeDocRepoPath(raw: string): boolean {
  if (!raw || raw.startsWith("/") || raw.includes("\\") || hasControlChars(raw)) return false;
  const parts = raw.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  const lower = raw.toLowerCase();
  if (lower === "docs/_site" || lower.startsWith("docs/_site/")) return false;
  if (lower === "docs/plan" || lower.startsWith("docs/plan/")) return false;
  if (
    (lower === "packages" || lower.startsWith("packages/")) &&
    !BUNDLED_PLUGIN_README_RE.test(lower)
  ) {
    return false;
  }
  return true;
}

export const DocsManifestEntrySchema = z
  .object({
    slug: z.string().regex(DOC_SLUG_RE, "Expected lowercase kebab-case slug"),
    aliases: z
      .array(z.string().regex(DOC_SLUG_RE, "Expected lowercase kebab-case alias"))
      .optional(),
    title: z.string().min(1),
    description: z.string().min(1).optional(),
    section: DocsManifestSectionSchema,
    thermySection: ThermyDocsSectionSchema.optional(),
    repoPath: z.string().min(1).refine(isSafeDocRepoPath, {
      message:
        "repoPath must be a clean repo-relative POSIX path outside docs/_site/, docs/plan/, and packages/ (except bundled plugin READMEs)",
    }),
    format: DocsManifestFormatSchema.optional(),
    surfaces: z.array(DocsManifestSurfaceSchema).min(1),
    websiteSlug: z
      .string()
      .regex(WEBSITE_SLUG_RE, "Expected lowercase slash-separated website slug")
      .optional(),
    websitePath: z
      .string()
      .regex(
        WEBSITE_PATH_RE,
        "Expected lowercase root-relative website path (for example /plugins/<slug>/)",
      )
      .optional(),
    order: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (new Set(entry.surfaces).size !== entry.surfaces.length) {
      ctx.addIssue({
        code: "custom",
        path: ["surfaces"],
        message: "Duplicate surface in surfaces array",
      });
    }
    if (entry.aliases) {
      const seenAliases = new Set<string>();
      for (let i = 0; i < entry.aliases.length; i += 1) {
        const alias = entry.aliases[i];
        if (!alias) continue;
        if (alias === entry.slug) {
          ctx.addIssue({
            code: "custom",
            path: ["aliases", i],
            message: `Alias "${alias}" duplicates entry slug`,
          });
        } else if (seenAliases.has(alias)) {
          ctx.addIssue({
            code: "custom",
            path: ["aliases", i],
            message: `Duplicate alias "${alias}"`,
          });
        }
        seenAliases.add(alias);
      }
    }
  });
export type DocsManifestEntry = z.output<typeof DocsManifestEntrySchema>;

export const DocsManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(DocsManifestEntrySchema).min(1),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenSlugs = new Set<string>();
    const seenRepoPaths = new Set<string>();
    const seenWebsiteSlugs = new Set<string>();
    const seenWebsitePaths = new Set<string>();

    for (let i = 0; i < manifest.entries.length; i += 1) {
      const entry = manifest.entries[i];
      if (!entry) continue;

      if (seenSlugs.has(entry.slug)) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", i, "slug"],
          message: `Duplicate doc slug or alias "${entry.slug}"`,
        });
      } else {
        seenSlugs.add(entry.slug);
      }

      if (entry.aliases) {
        for (let j = 0; j < entry.aliases.length; j += 1) {
          const alias = entry.aliases[j];
          if (!alias) continue;
          if (seenSlugs.has(alias)) {
            ctx.addIssue({
              code: "custom",
              path: ["entries", i, "aliases", j],
              message: `Duplicate doc alias "${alias}" collides with another slug or alias`,
            });
          } else {
            seenSlugs.add(alias);
          }
        }
      }

      const normRepoPath = entry.repoPath.toLowerCase();
      if (seenRepoPaths.has(normRepoPath)) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", i, "repoPath"],
          message: `Duplicate repoPath "${entry.repoPath}"`,
        });
      } else {
        seenRepoPaths.add(normRepoPath);
      }

      if (entry.websitePath) {
        const normPath = entry.websitePath.replace(/\/+$/, "") || "/";
        if (seenWebsitePaths.has(normPath)) {
          ctx.addIssue({
            code: "custom",
            path: ["entries", i, "websitePath"],
            message: `Duplicate websitePath "${entry.websitePath}"`,
          });
        } else {
          seenWebsitePaths.add(normPath);
        }
      }

      if (entry.surfaces.includes("website") && !entry.websitePath) {
        const rawWSlug = (entry.websiteSlug ?? entry.slug).replace(/^\/+|\/+$/g, "");
        const wSlug = rawWSlug === "index" ? "" : rawWSlug;
        if (seenWebsiteSlugs.has(wSlug)) {
          ctx.addIssue({
            code: "custom",
            path: ["entries", i, "websiteSlug"],
            message: `Duplicate websiteSlug "${wSlug}"`,
          });
        } else {
          seenWebsiteSlugs.add(wSlug);
        }
      }
    }
  });
export type DocsManifest = z.output<typeof DocsManifestSchema>;

/**
 * Resolves the canonical Thermy offline-docs section (`core` | `plugins` | `templates`)
 * from an explicit `thermySection` override or deterministically from `section`.
 */
export function resolveThermySection(
  entry: Pick<DocsManifestEntry, "section" | "thermySection">,
): ThermyDocsSection {
  if (entry.thermySection) return entry.thermySection;
  switch (entry.section) {
    case "Plugins":
      return "plugins";
    case "Templates":
      return "templates";
    case "Tutorials":
    case "How-to":
    case "Reference":
    case "Explanation":
      return "core";
  }
}
