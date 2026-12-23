import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThermyBotPluginItem } from "./backend.ts";

export const BUNDLED_THERMY_SKILL_SLUGS = [
  "campaign-setup",
  "inspect-run",
  "goal-diagnosis",
  "experiment-review",
  "compute-triage",
  "template-guide",
  "kb-research",
] as const;

export type BundledThermySkillSlug = (typeof BUNDLED_THERMY_SKILL_SLUGS)[number];

export const THERMY_SKILL_ID_PREFIX = "thermite-skill:" as const;

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LEN = 64;
const MAX_SKILL_DESCRIPTION_LEN = 1024;
const MAX_SKILL_INSTRUCTIONS_BYTES = 64 * 1024;

/** Reserved built-in slash commands that must never be rewritten into `$<slug>`. */
const RESERVED_SLASH_COMMANDS: ReadonlySet<string> = new Set(["compact", "fresh"]);

const DEFAULT_SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../skills");

export type BundledThermySkill = Readonly<{
  slug: BundledThermySkillSlug;
  name: string;
  description: string;
  body: string;
  /** Alias for `body`, matching `fx.skills.set(bot, list)`'s required `instructions` property. */
  instructions: string;
}>;

/**
 * Exact item shape accepted by `fx.skills.set(bot, skills)` in
 * `@iammrduncan/fxbot-sdk/dist/plugin-api.d.ts` (`plugins.js:618-631`).
 */
export type FxbotSkillEntry = Readonly<{
  name: string;
  description: string;
  instructions: string;
}>;

export function isBundledThermySkillSlug(value: string): value is BundledThermySkillSlug {
  const normalized = value.trim().toLowerCase();
  return (BUNDLED_THERMY_SKILL_SLUGS as readonly string[]).includes(normalized);
}

export function toThermySkillPluginId(slug: BundledThermySkillSlug): string {
  return `${THERMY_SKILL_ID_PREFIX}${slug}`;
}

export function parseThermySkillPluginId(pluginId: string): BundledThermySkillSlug | null {
  const trimmed = pluginId.trim().toLowerCase();
  if (!trimmed.startsWith(THERMY_SKILL_ID_PREFIX)) return null;
  const slug = trimmed.slice(THERMY_SKILL_ID_PREFIX.length);
  return isBundledThermySkillSlug(slug) ? slug : null;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/**
 * Parses a SKILL.md document with YAML frontmatter (`name` + `description`) and markdown body,
 * validating Agent Skills & `fxbot-sdk` `skillProblem` limits.
 */
export function parseThermySkillMarkdown(
  rawText: string,
  expectedSlug?: string,
): { name: string; description: string; body: string } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(rawText);
  if (!match) {
    throw new Error(
      `Invalid SKILL.md${expectedSlug ? ` (${expectedSlug})` : ""}: missing YAML frontmatter.`,
    );
  }
  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").replace(/\r\n/g, "\n").trim();

  const fields = new Map<string, string>();
  const lines = frontmatter.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) {
      i += 1;
      continue;
    }
    const key = (kv[1] ?? "").toLowerCase();
    const rest = (kv[2] ?? "").trim();
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (nextLine.trim() === "" || /^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.replace(/^[ \t]+/, ""));
          i += 1;
        } else {
          break;
        }
      }
      const joined = folded
        ? blockLines.join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trim();
      fields.set(key, joined);
    } else {
      fields.set(key, unquoteYamlScalar(rest));
      i += 1;
    }
  }

  const name = (fields.get("name") ?? "").trim();
  const description = (fields.get("description") ?? "").trim();

  if (!name || name.length > MAX_SKILL_NAME_LEN || !SKILL_NAME_RE.test(name)) {
    throw new Error(
      `Invalid SKILL.md name "${name}"${expectedSlug ? ` (${expectedSlug})` : ""}: must be <= 64 lowercase letters, digits, and single hyphens.`,
    );
  }
  if (expectedSlug && name !== expectedSlug) {
    throw new Error(
      `SKILL.md name "${name}" does not match expected bundled slug "${expectedSlug}".`,
    );
  }
  if (!description || description.length > MAX_SKILL_DESCRIPTION_LEN) {
    throw new Error(
      `Invalid SKILL.md description for "${name}": must be 1 to ${MAX_SKILL_DESCRIPTION_LEN} characters.`,
    );
  }
  if (!body || Buffer.byteLength(body, "utf8") > MAX_SKILL_INSTRUCTIONS_BYTES) {
    throw new Error(
      `Invalid SKILL.md body for "${name}": must be non-empty UTF-8 text up to 64 KiB.`,
    );
  }

  return { name, description, body };
}

let cachedDefaultSkills: readonly BundledThermySkill[] | null = null;

/**
 * Loads and caches all 7 canonical bundled Thermy `SKILL.md` playbooks from disk.
 */
export function loadBundledThermySkills(opts?: {
  skillsDir?: string;
  forceReload?: boolean;
}): readonly BundledThermySkill[] {
  const useDefaultDir = !opts?.skillsDir;
  if (useDefaultDir && !opts?.forceReload && cachedDefaultSkills) {
    return cachedDefaultSkills;
  }

  const baseDir = opts?.skillsDir ? resolve(opts.skillsDir) : DEFAULT_SKILLS_DIR;
  const loaded: BundledThermySkill[] = [];
  for (const slug of BUNDLED_THERMY_SKILL_SLUGS) {
    const filePath = join(baseDir, slug, "SKILL.md");
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseThermySkillMarkdown(raw, slug);
    loaded.push({
      slug,
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      instructions: parsed.body,
    });
  }

  if (useDefaultDir) {
    cachedDefaultSkills = loaded;
  }
  return loaded;
}

function toNormalizedSlugSet(slugs?: Iterable<string>): Set<string> {
  const out = new Set<string>();
  if (!slugs) return out;
  for (const raw of slugs) {
    const normalized = String(raw).trim().toLowerCase();
    if (normalized) out.add(normalized);
  }
  return out;
}

/**
 * Builds the active skill list ready to pass directly into `fx.skills.set(profileId, list)`,
 * omitting any bundled skill disabled by the owner (`plugin_thermy.skill_overrides`) or
 * shadowed by a standalone user-installed skill of the same name.
 */
export function buildActiveThermySkills(opts?: {
  disabledSlugs?: Iterable<string>;
  shadowedSlugs?: Iterable<string>;
  skillsDir?: string;
}): FxbotSkillEntry[] {
  const disabled = toNormalizedSlugSet(opts?.disabledSlugs);
  const shadowed = toNormalizedSlugSet(opts?.shadowedSlugs);
  const all = loadBundledThermySkills(opts?.skillsDir ? { skillsDir: opts.skillsDir } : undefined);

  const active: FxbotSkillEntry[] = [];
  for (const skill of all) {
    if (disabled.has(skill.slug) || shadowed.has(skill.slug)) continue;
    active.push({
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
    });
  }
  return active;
}

/**
 * Projects all 7 bundled skills into `ThermyBotPluginItem[]` entries (`kind: "skill"`,
 * `id: "thermite-skill:<slug>"`) so existing `$skill` composer autocomplete and
 * `Setup › Thermy › Bot plugins` toggles work without extra UI plumbing.
 */
export function listThermySkillPluginItems(
  disabledSlugs?: Iterable<string>,
  opts?: { skillsDir?: string },
): ThermyBotPluginItem[] {
  const disabled = toNormalizedSlugSet(disabledSlugs);
  const all = loadBundledThermySkills(opts?.skillsDir ? { skillsDir: opts.skillsDir } : undefined);

  return all.map((skill) => {
    const enabled = !disabled.has(skill.slug);
    return {
      id: toThermySkillPluginId(skill.slug),
      name: skill.slug,
      kind: "skill" as const,
      summary: skill.description,
      enabled,
      core: false,
      installed: true,
      allowed: true,
      status: enabled ? "running" : "disabled",
    };
  });
}

/**
 * Normalizes a leading `/<slug>` skill invocation into `$<slug>` so skill loading still triggers
 * after `[Context: ...]\n` is prepended, while leaving built-in `/compact`, `/fresh`, unknown
 * slash commands, disabled skills, and mid-sentence paths untouched.
 */
export function normalizeLeadingSkillCommand(text: string, enabledSlugs: Iterable<string>): string {
  if (!text) return text;
  const match = /^([ \t]*)\/([a-z0-9-]+)(?=\s|$)/i.exec(text);
  if (!match) return text;

  const leadingWs = match[1] ?? "";
  const rawSlug = (match[2] ?? "").toLowerCase();
  if (!rawSlug || RESERVED_SLASH_COMMANDS.has(rawSlug)) {
    return text;
  }

  const enabled = toNormalizedSlugSet(enabledSlugs);
  if (!enabled.has(rawSlug)) {
    return text;
  }

  return `${leadingWs}$${rawSlug}${text.slice(match[0].length)}`;
}
