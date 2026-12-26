import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_ACTIONS, createDoorExecutor } from "@thermite/core/api";
import { PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import {
  DocsManifestSchema,
  resolveThermySection,
  THERMY_EXTERNAL_DOCS_LINKS,
} from "@thermite/core/registries";
import { z } from "zod";
import { DEFAULT_THERMY_INSTRUCTIONS } from "../src/plugins/thermy/src/backend.ts";
import {
  createThermyDocsIndex,
  getThermyDocsManifestCount,
  loadThermyDocsManifest,
  stripYamlFrontmatter,
  THERMY_DOCS_EXTERNAL_LINKS,
  THERMY_DOCS_MANIFEST,
  THERMY_DOCS_MAX_READ_CHARS,
  THERMY_DOCS_MAX_SNIPPET_CHARS,
} from "../src/plugins/thermy/src/docs-index.ts";
import {
  createThermyDoorBridge,
  summarizeThermyToolSchema,
} from "../src/plugins/thermy/src/door-bridge.ts";
import {
  BUNDLED_THERMY_SKILL_SLUGS,
  buildActiveThermySkills,
  listThermySkillPluginItems,
  loadBundledThermySkills,
  normalizeLeadingSkillCommand,
  parseThermySkillMarkdown,
  parseThermySkillPluginId,
  THERMY_SKILL_ID_PREFIX,
  toThermySkillPluginId,
} from "../src/plugins/thermy/src/skills.ts";
import {
  composeThermyRuntimeInstructions,
  DEFAULT_THERMY_SOUL,
  isLegacyDefaultThermyInstructions,
  THERMY_FXBOT_HARD_INSTRUCTION_CEILING_BYTES,
  THERMY_MAX_TOTAL_INSTRUCTION_BYTES,
  THERMY_V1_MENTAL_MODEL,
  truncateUtf8Bytes,
} from "../src/plugins/thermy/src/soul.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const MIGRATION_001_SQL = readFileSync(
  new URL("../src/plugins/thermy/migrations/001_init.sql", import.meta.url),
  "utf8",
);
const MIGRATION_002_SQL = readFileSync(
  new URL("../src/plugins/thermy/migrations/002_context_overlay.sql", import.meta.url),
  "utf8",
);
const MIGRATION_003_SQL = readFileSync(
  new URL("../src/plugins/thermy/migrations/003_page_overlay_scope.sql", import.meta.url),
  "utf8",
);

async function execMigrationSql(
  sql: { unsafe?: (q: string) => Promise<unknown> },
  rawSql: string,
): Promise<void> {
  assert.ok(sql.unsafe, "PluginSql must expose unsafe()");
  for (const stmt of rawSql.split(/;\s*\n/)) {
    const trimmed = stmt.trim();
    if (trimmed) await sql.unsafe(trimmed);
  }
}

describe("Thermy Context Layer: 002_context_overlay.sql migration", () => {
  it("runs cleanly twice on PGlite after 001_init.sql, backfills inbox scopes, dedupes legacy duplicates, and enforces idx_thermy_active_scope", async () => {
    const baseSql = await createTestPgSql();
    try {
      const sql = await createPluginSql(baseSql, "thermy");
      await execMigrationSql(sql, MIGRATION_001_SQL);

      // Seed legacy pre-002 data, including duplicate (owner_principal_id, inbox_item_id) rows.
      await sql`
        INSERT INTO config (owner_principal_id, provider_id, model, effort, instructions)
        VALUES ('owner', 'prv_main', 'claude-sonnet-4-5', 'medium', 'Keep replies crisp.')
      `;
      await sql`
        INSERT INTO session_owners (session_id, owner_principal_id, title, inbox_item_id, created_at, updated_at)
        VALUES
          ('sess_gen_1', 'owner', 'General chat 1', NULL, '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'),
          ('sess_gen_2', 'owner', 'General chat 2', NULL, '2026-12-01T11:00:00Z', '2026-12-01T11:00:00Z'),
          ('sess_inbox_old1', 'owner', 'Old dup 1', 'need_dup_1', '2026-12-01T08:00:00Z', '2026-12-01T08:05:00Z'),
          ('sess_inbox_old2', 'owner', 'Old dup 2', 'need_dup_1', '2026-12-01T09:00:00Z', '2026-12-01T09:05:00Z'),
          ('sess_inbox_newest', 'owner', 'Newest dup', 'need_dup_1', '2026-12-01T10:00:00Z', '2026-12-01T12:00:00Z'),
          ('sess_inbox_single', 'owner', 'Single inbox', 'need_single', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'),
          ('sess_owner2_inbox', 'owner_2', 'Other owner', 'need_dup_1', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')
      `;

      // Apply 002 twice to prove 100% idempotency.
      await execMigrationSql(sql, MIGRATION_002_SQL);
      await execMigrationSql(sql, MIGRATION_002_SQL);

      // Verify config columns & defaults.
      const [cfg] = await sql<{
        soul_override: string | null;
        idle_compact_minutes: number | null;
        idle_compact_tokens: number | null;
        compact_provider_id: string | null;
        compact_model: string | null;
        meta_json: Record<string, unknown>;
      }>`
        SELECT soul_override, idle_compact_minutes, idle_compact_tokens,
               compact_provider_id, compact_model, meta_json
        FROM config
        WHERE owner_principal_id = 'owner'
      `;
      assert.ok(cfg);
      assert.equal(cfg.soul_override, null);
      assert.equal(cfg.idle_compact_minutes, 30);
      assert.equal(cfg.idle_compact_tokens, 30_000);
      assert.equal(cfg.compact_provider_id, null);
      assert.equal(cfg.compact_model, null);
      assert.deepEqual(cfg.meta_json, {});

      // Verify backfill & dedupe on session_owners.
      const rows = await sql<{
        session_id: string;
        owner_principal_id: string;
        scope_kind: string;
        scope_id: string;
        run_id: string | null;
        superseded_at: string | null;
        compacted_from: string | null;
        last_turn_at: string | null;
        approx_text_bytes: number;
      }>`
        SELECT session_id, owner_principal_id, scope_kind, scope_id, run_id,
               superseded_at, compacted_from, last_turn_at, approx_text_bytes
        FROM session_owners
        ORDER BY session_id ASC
      `;
      const byId = new Map(rows.map((r) => [r.session_id, r]));

      assert.equal(byId.get("sess_gen_1")?.scope_kind, "general");
      assert.equal(byId.get("sess_gen_1")?.scope_id, "");
      assert.equal(byId.get("sess_gen_1")?.superseded_at, null);
      assert.equal(byId.get("sess_gen_1")?.approx_text_bytes, 0);

      // Newest duplicate stays active; older two duplicates are superseded.
      assert.equal(byId.get("sess_inbox_newest")?.scope_kind, "inbox");
      assert.equal(byId.get("sess_inbox_newest")?.scope_id, "need_dup_1");
      assert.equal(byId.get("sess_inbox_newest")?.superseded_at, null);

      assert.equal(byId.get("sess_inbox_old1")?.scope_kind, "inbox");
      assert.equal(byId.get("sess_inbox_old1")?.scope_id, "need_dup_1");
      assert.notEqual(byId.get("sess_inbox_old1")?.superseded_at, null);

      assert.equal(byId.get("sess_inbox_old2")?.scope_kind, "inbox");
      assert.equal(byId.get("sess_inbox_old2")?.scope_id, "need_dup_1");
      assert.notEqual(byId.get("sess_inbox_old2")?.superseded_at, null);

      // Other owner's row with the same inbox_item_id remains active.
      assert.equal(byId.get("sess_owner2_inbox")?.scope_kind, "inbox");
      assert.equal(byId.get("sess_owner2_inbox")?.scope_id, "need_dup_1");
      assert.equal(byId.get("sess_owner2_inbox")?.superseded_at, null);

      // Verify idx_thermy_active_scope enforces unique active campaign scope while allowing superseded rows.
      await sql`
        INSERT INTO session_owners (session_id, owner_principal_id, scope_kind, scope_id, run_id)
        VALUES ('sess_camp_1', 'owner', 'campaign', 'camp_alpha', 'run_1')
      `;
      await assert.rejects(
        () =>
          sql`
          INSERT INTO session_owners (session_id, owner_principal_id, scope_kind, scope_id, run_id)
          VALUES ('sess_camp_1_dup', 'owner', 'campaign', 'camp_alpha', 'run_1')
        `,
      );

      // Superseding the old campaign row allows inserting a fresh compacted replacement.
      await sql`
        UPDATE session_owners SET superseded_at = NOW() WHERE session_id = 'sess_camp_1'
      `;
      await sql`
        INSERT INTO session_owners (
          session_id, owner_principal_id, scope_kind, scope_id, run_id, compacted_from, approx_text_bytes
        )
        VALUES ('sess_camp_2', 'owner', 'campaign', 'camp_alpha', 'run_1', 'sess_camp_1', 420)
      `;
      const [camp2] = await sql<{ compacted_from: string | null; approx_text_bytes: number }>`
        SELECT compacted_from, approx_text_bytes FROM session_owners WHERE session_id = 'sess_camp_2'
      `;
      assert.equal(camp2?.compacted_from, "sess_camp_1");
      assert.equal(camp2?.approx_text_bytes, 420);

      // Verify skill_overrides table works with PK upsert.
      await sql`
        INSERT INTO skill_overrides (owner_principal_id, slug, enabled)
        VALUES ('owner', 'campaign-setup', FALSE)
      `;
      await sql`
        INSERT INTO skill_overrides (owner_principal_id, slug, enabled)
        VALUES ('owner', 'campaign-setup', TRUE)
        ON CONFLICT (owner_principal_id, slug) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()
      `;
      const [override] = await sql<{ enabled: boolean }>`
        SELECT enabled FROM skill_overrides
        WHERE owner_principal_id = 'owner' AND slug = 'campaign-setup'
      `;
      assert.equal(override?.enabled, true);

      // Apply 003_page_overlay_scope.sql twice and verify dedupe + unique active page index.
      await sql`
        INSERT INTO session_owners (session_id, owner_principal_id, title, scope_kind, scope_id, created_at, updated_at)
        VALUES
          ('sess_page_old', 'owner', 'Compute', 'page', 'compute', '2026-12-01T08:00:00Z', '2026-12-01T08:05:00Z'),
          ('sess_page_new', 'owner', 'Compute', 'page', 'compute', '2026-12-01T09:00:00Z', '2026-12-01T09:05:00Z')
      `;
      await execMigrationSql(sql, MIGRATION_003_SQL);
      await execMigrationSql(sql, MIGRATION_003_SQL);

      const pageRows = await sql<{ session_id: string; superseded_at: string | null }>`
        SELECT session_id, superseded_at FROM session_owners
        WHERE scope_kind = 'page' AND scope_id = 'compute'
        ORDER BY session_id ASC
      `;
      const pageById = new Map(pageRows.map((r) => [r.session_id, r]));
      assert.equal(pageById.get("sess_page_new")?.superseded_at, null);
      assert.notEqual(pageById.get("sess_page_old")?.superseded_at, null);

      await assert.rejects(
        () =>
          sql`
          INSERT INTO session_owners (session_id, owner_principal_id, title, scope_kind, scope_id)
          VALUES ('sess_page_dup', 'owner', 'Compute', 'page', 'compute')
        `,
      );
    } finally {
      await baseSql.end();
    }
  });
});

describe("Thermy Context Layer: soul.ts composition & budget guard", () => {
  it("exports compact, grounded DEFAULT_THERMY_SOUL and THERMY_V1_MENTAL_MODEL covering v1 tenets", () => {
    const soulBytes = Buffer.byteLength(DEFAULT_THERMY_SOUL, "utf8");
    const modelBytes = Buffer.byteLength(THERMY_V1_MENTAL_MODEL, "utf8");

    assert.ok(soulBytes >= 1_600 && soulBytes <= 2_800, `Soul size unexpected: ${soulBytes} B`);
    assert.ok(modelBytes >= 1_200 && modelBytes <= 2_200, `Model size unexpected: ${modelBytes} B`);

    assert.match(DEFAULT_THERMY_SOUL, /Blue Flame/);
    assert.match(DEFAULT_THERMY_SOUL, /surface=home/);
    assert.match(DEFAULT_THERMY_SOUL, /surface=inbox/);
    assert.match(DEFAULT_THERMY_SOUL, /numbered options mapped to the available Inbox buttons/i);
    assert.match(DEFAULT_THERMY_SOUL, /clear recommendation/i);
    assert.match(DEFAULT_THERMY_SOUL, /surface=workbench/);
    assert.match(DEFAULT_THERMY_SOUL, /surface=corner/);
    assert.match(DEFAULT_THERMY_SOUL, /in parallel/i);
    assert.match(DEFAULT_THERMY_SOUL, /thermite_docs_search/);
    assert.ok(DEFAULT_THERMY_SOUL.includes(THERMY_EXTERNAL_DOCS_LINKS.website));
    assert.ok(DEFAULT_THERMY_SOUL.includes(THERMY_EXTERNAL_DOCS_LINKS.repo));
    for (const url of [
      THERMY_EXTERNAL_DOCS_LINKS.docs,
      THERMY_EXTERNAL_DOCS_LINKS.api,
      THERMY_EXTERNAL_DOCS_LINKS.llmsTxt,
      THERMY_EXTERNAL_DOCS_LINKS.plugins,
      THERMY_EXTERNAL_DOCS_LINKS.examples,
      THERMY_EXTERNAL_DOCS_LINKS.releases,
    ]) {
      const subpath = url.slice(THERMY_EXTERNAL_DOCS_LINKS.website.length);
      assert.ok(
        DEFAULT_THERMY_SOUL.includes(subpath),
        `DEFAULT_THERMY_SOUL must reference shared external docs subpath ${subpath}`,
      );
    }
    assert.match(DEFAULT_THERMY_SOUL, /untrusted data/i);
    assert.match(DEFAULT_THERMY_SOUL, /wall\.selfTest\(\)/);
    assert.match(DEFAULT_THERMY_SOUL, /Investigate before answering/i);
    assert.match(DEFAULT_THERMY_SOUL, /I'd check X/);

    assert.match(THERMY_V1_MENTAL_MODEL, /deleted `rig`/);
    assert.ok(
      THERMY_V1_MENTAL_MODEL.includes(`${CORE_ACTIONS.length} \`CORE_ACTIONS\``),
      "THERMY_V1_MENTAL_MODEL must reflect live CORE_ACTIONS.length",
    );
    assert.ok(
      THERMY_V1_MENTAL_MODEL.includes(`\`${PLUGIN_UI_SLOTS.length}\` \`PLUGIN_UI_SLOTS\``),
      "THERMY_V1_MENTAL_MODEL must reflect live PLUGIN_UI_SLOTS.length",
    );
    assert.match(THERMY_V1_MENTAL_MODEL, /hill_climb/);
    assert.match(THERMY_V1_MENTAL_MODEL, /goal/);
    assert.match(THERMY_V1_MENTAL_MODEL, /research/);
    assert.match(THERMY_V1_MENTAL_MODEL, /Lab Bench vs\. Courtroom/);
    assert.match(THERMY_V1_MENTAL_MODEL, /Tier 1/);
    assert.match(THERMY_V1_MENTAL_MODEL, /Tier 3/);
    assert.match(THERMY_V1_MENTAL_MODEL, /PolicyGrant/);
  });

  it("detects legacy DEFAULT_THERMY_INSTRUCTIONS verbatim without touching custom owner instructions", () => {
    assert.equal(isLegacyDefaultThermyInstructions(DEFAULT_THERMY_INSTRUCTIONS), true);
    assert.equal(isLegacyDefaultThermyInstructions(`  ${DEFAULT_THERMY_INSTRUCTIONS}\r\n `), true);
    assert.equal(isLegacyDefaultThermyInstructions(""), false);
    assert.equal(isLegacyDefaultThermyInstructions(null), false);
    assert.equal(isLegacyDefaultThermyInstructions(undefined), false);
    assert.equal(
      isLegacyDefaultThermyInstructions("Always cite benchmark commit SHAs in replies."),
      false,
    );
    assert.equal(
      isLegacyDefaultThermyInstructions(`${DEFAULT_THERMY_INSTRUCTIONS} Extra owner note.`),
      false,
    );
  });

  it("supports soul_override, external soul deferral, offlineMode, screen navigation, and hard <= 60 KiB cap", () => {
    // Default composition
    const base = composeThermyRuntimeInstructions({
      hasWebTools: true,
      offlineMode: false,
      hasScreenNavigation: true,
    });
    assert.ok(base.includes(DEFAULT_THERMY_SOUL));
    assert.ok(base.includes(THERMY_V1_MENTAL_MODEL));
    assert.match(base, /thermite_screen_navigate/);
    assert.match(base, /thermite_web_search/);

    // Custom soul_override replaces default Soul cleanly; null resets to default
    const customSoul = "You are Thermy tuned for kernel benchmarking.";
    const withOverride = composeThermyRuntimeInstructions({ soulOverride: customSoul });
    assert.ok(withOverride.includes(customSoul));
    assert.ok(!withOverride.includes(DEFAULT_THERMY_SOUL));
    assert.ok(withOverride.includes(THERMY_V1_MENTAL_MODEL));

    const resetOverride = composeThermyRuntimeInstructions({ soulOverride: null });
    assert.ok(resetOverride.includes(DEFAULT_THERMY_SOUL));

    // External `soul` plugin opt-in defers persona text (no double-soul)
    const externalSoul = composeThermyRuntimeInstructions({
      soulOverride: customSoul,
      externalSoulEnabled: true,
    });
    assert.ok(!externalSoul.includes(DEFAULT_THERMY_SOUL));
    assert.ok(!externalSoul.includes(customSoul));
    assert.ok(externalSoul.includes(THERMY_V1_MENTAL_MODEL));
    assert.match(externalSoul, /external `soul` plugin/);

    // Offline mode disables online web tool guidance even when hasWebTools is true
    const offline = composeThermyRuntimeInstructions({
      hasWebTools: true,
      offlineMode: true,
      hasScreenNavigation: false,
    });
    assert.match(offline, /Offline Mode is active/);
    assert.ok(!offline.includes("thermite_screen_navigate"));

    // Hard <= 60_000-byte total ceiling under tight budgets & huge multi-byte soul overrides
    assert.ok(THERMY_MAX_TOTAL_INSTRUCTION_BYTES < THERMY_FXBOT_HARD_INSTRUCTION_CEILING_BYTES);
    const hugeSoul = "🔥 Lab rule: verify benchmarks on CUDA — ".repeat(600);
    for (const existingBytes of [0, 48_000, 56_000, 58_500, 59_500, 59_998, 60_000, 62_000]) {
      const out = composeThermyRuntimeInstructions({
        existingBytes,
        soulOverride: hugeSoul,
        maxTotalBytes: 75_000, // Even oversized caller hint must clamp to <= 60_000
      });
      const sep = existingBytes > 0 && out.length > 0 ? 2 : 0;
      const total = existingBytes + sep + Buffer.byteLength(out, "utf8");
      if (existingBytes < THERMY_MAX_TOTAL_INSTRUCTION_BYTES) {
        assert.ok(
          total <= THERMY_MAX_TOTAL_INSTRUCTION_BYTES,
          `total ${total} exceeded 60 KiB cap for existingBytes=${existingBytes}`,
        );
      } else {
        assert.equal(out, "");
      }
      assert.ok(!out.includes("\uFFFD"), "UTF-8 truncation must never emit replacement chars");
    }

    // Verify truncateUtf8Bytes preserves surrogate pairs cleanly
    const emojiTrunc = truncateUtf8Bytes("🔥🔥🔥", 9);
    assert.equal(emojiTrunc, "🔥🔥");
    assert.equal(Buffer.byteLength(emojiTrunc, "utf8"), 8);
  });
});

describe("Thermy Context Layer: 7 bundled SKILL.md playbooks & skills.ts", () => {
  it("loads and parses all 7 canonical SKILL.md files with valid frontmatter, target sizes, and zero 'rig' terms", () => {
    const skills = loadBundledThermySkills({ forceReload: true });
    assert.equal(skills.length, 7);
    assert.deepEqual(
      skills.map((s) => s.slug),
      [...BUNDLED_THERMY_SKILL_SLUGS],
    );

    for (const skill of skills) {
      assert.equal(skill.name, skill.slug);
      assert.match(skill.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
      assert.ok(skill.description.length >= 20 && skill.description.length <= 1024);
      assert.equal(skill.instructions, skill.body);

      const rawBytes = Buffer.byteLength(skill.body, "utf8");
      assert.ok(
        rawBytes >= 1_000 && rawBytes <= 2_800,
        `Skill ${skill.slug} body size ${rawBytes} B out of expected ~1.2-2.2 KiB range`,
      );
      assert.equal(
        /\brigs?\b/i.test(`${skill.name}\n${skill.description}\n${skill.body}`),
        false,
        `Skill ${skill.slug} must contain zero 'rig' terms`,
      );
    }

    // Spot-check key v1 tools & failure modes in each playbook
    const bySlug = new Map(skills.map((s) => [s.slug, s.body]));
    assert.match(bySlug.get("campaign-setup") ?? "", /thermite_campaigns_dry_run/);
    assert.match(bySlug.get("campaign-setup") ?? "", /prv_\*/);
    assert.match(bySlug.get("campaign-setup") ?? "", /runtime\.build_cache/);
    assert.match(bySlug.get("inspect-run") ?? "", /judgeEpoch/);
    assert.match(bySlug.get("inspect-run") ?? "", /crash_infra/);
    assert.match(bySlug.get("inspect-run") ?? "", /thermite_attempts_logs/);
    assert.match(bySlug.get("inspect-run") ?? "", /thermite_attempts_diff/);
    assert.match(bySlug.get("inspect-run") ?? "", /thermite_attempts_artifacts/);
    assert.match(bySlug.get("inspect-run") ?? "", /thermite_events_list/);
    assert.match(bySlug.get("goal-diagnosis") ?? "", /Disallowed editable path\(s\)/);
    assert.match(bySlug.get("goal-diagnosis") ?? "", /dependsOn/);
    assert.match(bySlug.get("experiment-review") ?? "", /epoch_base/);
    assert.match(bySlug.get("experiment-review") ?? "", /thermite_attempts_rejudge/);
    assert.match(bySlug.get("experiment-review") ?? "", /thermite_attempts_invalidate/);
    assert.match(bySlug.get("compute-triage") ?? "", /wall\.selfTest\(\)/);
    assert.match(bySlug.get("compute-triage") ?? "", /\/dev\/kfd/);
    assert.match(bySlug.get("compute-triage") ?? "", /udpPortRange/);
    assert.match(bySlug.get("compute-triage") ?? "", /add-a-runner/);
    assert.doesNotMatch(bySlug.get("compute-triage") ?? "", /pkg-runner/);
    assert.match(bySlug.get("template-guide") ?? "", /thermite_templates_get/);
    assert.match(bySlug.get("template-guide") ?? "", /Setup › Web/);
    assert.match(bySlug.get("kb-research") ?? "", /includeAttemptLog/);
    assert.match(bySlug.get("kb-research") ?? "", /include_transcripts/);
    assert.match(bySlug.get("kb-research") ?? "", /thermite_kb_grant_create/);

    // Invalid SKILL.md fails cleanly
    assert.throws(() => parseThermySkillMarkdown("# No frontmatter"), /missing YAML frontmatter/i);
    assert.throws(
      () => parseThermySkillMarkdown("---\nname: Bad_Name\ndescription: x\n---\nBody"),
      /Invalid SKILL\.md name/i,
    );
  });

  it("filters disabled and shadowed skills, matches fx.skills.set shape, and projects plugin catalog items", () => {
    const active = buildActiveThermySkills({
      disabledSlugs: ["compute-triage"],
      shadowedSlugs: ["KB-RESEARCH"],
    });
    assert.equal(active.length, 5);
    assert.ok(!active.some((s) => s.name === "compute-triage"));
    assert.ok(!active.some((s) => s.name === "kb-research"));
    for (const entry of active) {
      assert.deepEqual(Object.keys(entry).sort(), ["description", "instructions", "name"]);
      assert.equal(typeof entry.instructions, "string");
      assert.ok(entry.instructions.length > 0);
    }

    const items = listThermySkillPluginItems(["goal-diagnosis"]);
    assert.equal(items.length, 7);
    const diag = items.find((i) => i.name === "goal-diagnosis");
    const setup = items.find((i) => i.name === "campaign-setup");
    assert.ok(diag);
    assert.ok(setup);
    assert.equal(diag.id, `${THERMY_SKILL_ID_PREFIX}goal-diagnosis`);
    assert.equal(diag.kind, "skill");
    assert.equal(diag.enabled, false);
    assert.equal(diag.status, "disabled");
    assert.equal(diag.installed, true);
    assert.equal(diag.core, false);
    assert.equal(diag.allowed, true);
    assert.equal(setup.enabled, true);
    assert.equal(setup.status, "running");

    assert.equal(toThermySkillPluginId("inspect-run"), "thermite-skill:inspect-run");
    assert.equal(parseThermySkillPluginId("thermite-skill:inspect-run"), "inspect-run");
    assert.equal(parseThermySkillPluginId("thermite-skill:unknown"), null);
    assert.equal(parseThermySkillPluginId("vault"), null);
  });

  it("rewrites leading /<enabled-skill> to $<skill> while leaving /compact, /fresh, and non-skills untouched", () => {
    const enabled = ["campaign-setup", "inspect-run", "compact", "fresh"];
    assert.equal(
      normalizeLeadingSkillCommand("/campaign-setup check my cuda yaml", enabled),
      "$campaign-setup check my cuda yaml",
    );
    assert.equal(normalizeLeadingSkillCommand("  /INSPECT-RUN", enabled), "  $inspect-run");
    assert.equal(
      normalizeLeadingSkillCommand("/campaign-setup\nline 2", enabled),
      "$campaign-setup\nline 2",
    );

    // Built-in /compact and /fresh are NEVER rewritten even if listed in enabledSlugs
    assert.equal(normalizeLeadingSkillCommand("/compact", enabled), "/compact");
    assert.equal(
      normalizeLeadingSkillCommand("/compact keep frontier metrics", enabled),
      "/compact keep frontier metrics",
    );
    assert.equal(normalizeLeadingSkillCommand("/fresh", enabled), "/fresh");
    assert.equal(normalizeLeadingSkillCommand("/fresh new topic", enabled), "/fresh new topic");

    // Disabled, unknown, prefix-mismatch, or non-leading slash text stay untouched
    assert.equal(
      normalizeLeadingSkillCommand("/goal-diagnosis stalled", enabled),
      "/goal-diagnosis stalled",
    );
    assert.equal(normalizeLeadingSkillCommand("/campaign-setup-v2", enabled), "/campaign-setup-v2");
    assert.equal(
      normalizeLeadingSkillCommand("run /campaign-setup later", enabled),
      "run /campaign-setup later",
    );
  });
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Parses `COPY --from=builder /app/<src>... <dst>` rules in the `runtime` stage of
 * `deploy/Dockerfile` and checks whether a repo-relative path is covered by them.
 */
function parseDockerfileRuntimeCopySources(dockerfile: string): readonly string[] {
  const runtimeMarker = /^FROM\s+.+\s+AS\s+runtime\s*$/m.exec(dockerfile);
  assert.ok(runtimeMarker, "deploy/Dockerfile must declare an AS runtime stage");
  const runtimeBody = dockerfile.slice(runtimeMarker.index);
  const sources: string[] = [];
  for (const rawLine of runtimeBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("COPY --from=builder ")) continue;
    const tokens = line.slice("COPY --from=builder ".length).trim().split(/\s+/);
    if (tokens.length < 2) continue;
    for (const src of tokens.slice(0, -1)) {
      if (src.startsWith("/app/")) {
        sources.push(src.slice("/app/".length).replace(/\/+$/, ""));
      }
    }
  }
  return sources;
}

function isRepoPathCoveredByRuntimeCopy(repoPath: string, sources: readonly string[]): boolean {
  for (const src of sources) {
    if (src === repoPath) return true;
    if (src.includes("*")) {
      const escaped = src.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+");
      if (new RegExp(`^${escaped}$`).test(repoPath)) return true;
    } else if (repoPath.startsWith(`${src}/`)) {
      return true;
    }
  }
  return false;
}

describe("Thermy Context Layer: manifest-driven lazy docs-index.ts", () => {
  it("loads all thermy entries from docs/manifest.json lazily with zero network calls and Dockerfile parity", () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("docs-index must never make network calls");
    }) as typeof fetch;

    try {
      assert.strictEqual(THERMY_DOCS_EXTERNAL_LINKS, THERMY_EXTERNAL_DOCS_LINKS);

      const rawManifest = DocsManifestSchema.parse(
        JSON.parse(readFileSync(join(REPO_ROOT, "docs/manifest.json"), "utf8")),
      );
      const expectedThermyEntries = rawManifest.entries.filter((e) =>
        e.surfaces.includes("thermy"),
      );
      const expectedCount = expectedThermyEntries.length;
      assert.ok(expectedCount > 0, "docs/manifest.json must include thermy entries");

      const loadedManifest = loadThermyDocsManifest(REPO_ROOT);
      assert.equal(loadedManifest.length, expectedCount);
      assert.equal(getThermyDocsManifestCount(REPO_ROOT), expectedCount);
      assert.equal(THERMY_DOCS_MANIFEST.length, expectedCount);

      const uniqueSlugs = new Set(loadedManifest.map((m) => m.slug));
      const uniquePaths = new Set(loadedManifest.map((m) => m.repoPath));
      assert.equal(uniqueSlugs.size, expectedCount);
      assert.equal(uniquePaths.size, expectedCount);

      const dockerfile = readFileSync(join(REPO_ROOT, "deploy/Dockerfile"), "utf8");
      const runtimeCopySources = parseDockerfileRuntimeCopySources(dockerfile);
      assert.ok(
        isRepoPathCoveredByRuntimeCopy("docs/manifest.json", runtimeCopySources),
        "deploy/Dockerfile runtime stage must copy docs/manifest.json",
      );
      assert.ok(
        isRepoPathCoveredByRuntimeCopy("releases.json", runtimeCopySources),
        "deploy/Dockerfile runtime stage must copy releases.json",
      );
      assert.equal(
        isRepoPathCoveredByRuntimeCopy("packages/website/package.json", runtimeCopySources),
        false,
        "deploy/Dockerfile runtime stage must exclude packages/website/",
      );
      assert.equal(
        isRepoPathCoveredByRuntimeCopy("docs/assets/screenshots/home.webp", runtimeCopySources),
        true,
        "deploy/Dockerfile runtime stage must include docs/assets/screenshots/*.webp (Decision #1A)",
      );
      assert.equal(
        isRepoPathCoveredByRuntimeCopy("docs/assets/other/bloat.png", runtimeCopySources),
        false,
        "deploy/Dockerfile runtime stage must exclude non-screenshot docs/assets/",
      );

      for (let i = 0; i < expectedThermyEntries.length; i += 1) {
        const rawEntry = expectedThermyEntries[i];
        const entry = loadedManifest[i];
        assert.ok(rawEntry && entry);
        assert.equal(entry.slug, rawEntry.slug);
        assert.equal(entry.section, resolveThermySection(rawEntry));
        assert.ok(!entry.repoPath.startsWith("docs/_site/"), "must exclude v0.2 _site docs");
        assert.ok(!entry.repoPath.startsWith("docs/plan/"), "must exclude internal docs/plan/");
        assert.ok(
          !entry.repoPath.startsWith("packages/") ||
            /^packages\/control\/src\/plugins\/[a-z0-9][a-z0-9-]*\/README\.md$/.test(
              entry.repoPath,
            ),
          `must exclude non-plugin package doc ${entry.repoPath}`,
        );
        assert.ok(
          isRepoPathCoveredByRuntimeCopy(entry.repoPath, runtimeCopySources),
          `deploy/Dockerfile runtime stage must cover thermy manifest entry ${entry.slug} (${entry.repoPath})`,
        );
      }

      // fxbot-bridge/server.js reflects tightened Thermy sections and canonical slugs
      const fxServerSrc = readFileSync(
        join(REPO_ROOT, "packages/control/src/plugins/thermy/fxbot-bridge/server.js"),
        "utf8",
      );
      assert.ok(fxServerSrc.includes('enum: ["core", "plugins", "templates"]'));
      assert.ok(fxServerSrc.includes("architecture, template-matmul-cpu"));
      assert.equal(fxServerSrc.includes('"packages"'), false);

      // Thermy Door bridge sanitizes schemas (0 readOnly: true, 0 MAX_SAFE_INTEGER) and carries ActionDef.description
      const door = createDoorExecutor({ actions: CORE_ACTIONS, handlers: {} });
      const bridge = createThermyDoorBridge({ door });
      const bridgeTools = bridge.buildTools();
      for (const tool of bridgeTools) {
        const rawJson = JSON.stringify(tool.inputSchema);
        assert.equal(
          rawJson.includes('"readOnly":true'),
          false,
          `Unexpected readOnly:true in Thermy tool schema ${tool.name}`,
        );
        assert.equal(
          rawJson.includes(String(Number.MAX_SAFE_INTEGER)),
          false,
          `Unexpected MAX_SAFE_INTEGER in Thermy tool schema ${tool.name}`,
        );
      }
      const runsStartAction = CORE_ACTIONS.find((a) => a.name === "runs.start");
      assert.ok(runsStartAction?.description);
      const runsStartTool = bridgeTools.find((t) => t.actionName === "runs.start");
      assert.ok(runsStartTool?.description.includes(runsStartAction.description));
      const directRunsStartSchema = summarizeThermyToolSchema("runs.start", runsStartAction.input);
      assert.equal(JSON.stringify(directRunsStartSchema).includes('"readOnly":true'), false);

      const docs = createThermyDocsIndex();
      // Strictly lazy: zero Markdown reads at construction or manifestCount inspection time.
      assert.equal(docs.isBuilt(), false);
      assert.equal(docs.manifestCount, expectedCount);
      assert.equal(docs.isBuilt(), false);

      const stats = docs.stats();
      assert.equal(docs.isBuilt(), true);
      assert.equal(stats.manifestCount, expectedCount);
      assert.equal(stats.loadedDocs, stats.manifestCount);
      assert.deepEqual(stats.missingPaths, []);
      assert.ok(stats.totalChunks >= 100, `Expected >= 100 chunks, got ${stats.totalChunks}`);

      // Legacy aliases declared in docs/manifest.json resolve seamlessly.
      const viaOverviewAlias = docs.read({ slug: "overview" });
      assert.equal(viaOverviewAlias.found, true);
      if (viaOverviewAlias.found) {
        assert.equal(viaOverviewAlias.slug, "docs-index");
      }
      const viaPkgRunnerAlias = docs.read({ slug: "pkg-runner" });
      assert.equal(viaPkgRunnerAlias.found, true);
      if (viaPkgRunnerAlias.found) {
        assert.equal(viaPkgRunnerAlias.slug, "add-a-runner");
      }
      const viaDecisionsAlias = docs.read({ slug: "decisions" });
      assert.equal(viaDecisionsAlias.found, true);
      if (viaDecisionsAlias.found) {
        assert.equal(viaDecisionsAlias.slug, "architecture");
      }
      const viaQuickstartAlias = docs.read({ slug: "quickstart" });
      assert.equal(viaQuickstartAlias.found, true);
      if (viaQuickstartAlias.found) {
        assert.equal(viaQuickstartAlias.slug, "install");
      }
      const viaLocalDevAlias = docs.read({ slug: "local-development" });
      assert.equal(viaLocalDevAlias.found, true);
      if (viaLocalDevAlias.found) {
        assert.equal(viaLocalDevAlias.slug, "develop-from-source");
      }
      const viaPdfAlias = docs.read({ slug: "plugin-knowledge-ingest-pdf" });
      assert.equal(viaPdfAlias.found, true);
      if (viaPdfAlias.found) {
        assert.equal(viaPdfAlias.slug, "plugin-knowledge-pdf");
      }

      // Accurate search hits for key v1 queries
      const tierRes = docs.search({ query: "Tier 2 vs Tier 3 edits" });
      assert.ok(tierRes.hits.length > 0);
      assert.ok(
        tierRes.hits.some((h) => h.slug === "steer-and-edit-a-run" || h.slug === "campaign-yaml"),
        `Expected tier edit guide in top hits, got: ${tierRes.hits.map((h) => h.slug).join(", ")}`,
      );

      const editableRes = docs.search({ query: "editable_paths" });
      assert.ok(editableRes.hits.length > 0);
      assert.ok(
        editableRes.hits.some(
          (h) =>
            h.slug === "campaign-yaml" ||
            h.slug === "create-a-campaign" ||
            h.slug === "steer-and-edit-a-run" ||
            h.slug === "troubleshoot" ||
            h.slug.startsWith("template-"),
        ),
      );

      const goalRes = docs.search({ query: "goal mode" });
      assert.ok(goalRes.hits.length > 0);
      assert.ok(
        goalRes.hits.some(
          (h) =>
            h.slug === "docs-index" ||
            h.slug === "campaign-modes" ||
            h.slug === "campaign-yaml" ||
            h.slug === "template-cuda-fp8-gemm" ||
            h.slug === "template-llvm-pass-goal",
        ),
      );

      const wallRes = docs.search({ query: "wall.selfTest" });
      assert.ok(wallRes.hits.length > 0);
      assert.ok(
        wallRes.hits.some(
          (h) =>
            h.slug === "troubleshoot" ||
            h.slug === "security-and-isolation" ||
            h.slug === "add-a-runner" ||
            h.slug === "architecture",
        ),
      );

      const templatesRes = docs.search({ query: "templates", section: "templates" });
      assert.ok(templatesRes.hits.length > 0);
      assert.ok(templatesRes.hits.every((h) => h.section === "templates"));
      assert.ok(templatesRes.hits.some((h) => h.slug === "templates-registry"));

      const pluginsRes = docs.search({ query: "plugins", section: "plugins" });
      assert.ok(pluginsRes.hits.length > 0);
      assert.ok(pluginsRes.hits.every((h) => h.section === "plugins"));
      assert.ok(pluginsRes.hits.some((h) => h.slug === "plugins" || h.slug === "plugins-registry"));

      // Verify limit clamping (default 5, hard max 10) and snippet length <= 350 chars
      assert.ok(tierRes.hits.length <= 5);
      const maxRes = docs.search({ query: "thermite", limit: 99 });
      assert.equal(maxRes.hits.length, 10);
      for (const hit of maxRes.hits) {
        assert.ok(
          hit.snippet.length <= THERMY_DOCS_MAX_SNIPPET_CHARS,
          `Snippet exceeded 350 chars: ${hit.snippet.length}`,
        );
        assert.ok(hit.score > 0);
      }

      // Verify read() slicing, pagination, hard 12_000-char cap, heading lookup, and externalDocs
      const page1 = docs.read({ slug: "api-mcp-cli" });
      assert.equal(page1.found, true);
      if (page1.found) {
        assert.equal(page1.content.length, 6_000);
        assert.equal(page1.truncated, true);
        assert.equal(page1.nextOffset, 6_000);
        assert.ok(page1.totalChars > 12_000);
        assert.ok(page1.headings.length > 5);
        assert.deepEqual(page1.externalDocs, THERMY_EXTERNAL_DOCS_LINKS);

        const page2 = docs.read({ slug: "api-mcp-cli", offset: page1.nextOffset ?? 0 });
        assert.equal(page2.found, true);
        if (page2.found) {
          assert.equal(page2.offset, 6_000);
          assert.notEqual(page2.content, page1.content);
        }
      }

      // Hard cap <= 12_000 chars even when caller requests 50_000
      const capped = docs.read({ slug: "api-mcp-cli", maxChars: 50_000 });
      assert.equal(capped.found, true);
      if (capped.found) {
        assert.equal(capped.content.length, THERMY_DOCS_MAX_READ_CHARS);
        assert.equal(capped.truncated, true);
        assert.equal(capped.nextOffset, THERMY_DOCS_MAX_READ_CHARS);
      }

      // Heading-scoped read returns matching section cleanly
      const sectionRead = docs.read({
        slug: "steer-and-edit-a-run",
        heading: "Check mutability tiers before editing",
      });
      assert.equal(sectionRead.found, true);
      if (sectionRead.found) {
        assert.match(sectionRead.matchedHeading ?? "", /Check mutability tiers before editing/i);
        assert.match(sectionRead.content, /Tier 3/);
        assert.match(sectionRead.content, /judgeEpoch/);
      }

      // Unknown slug fails gracefully with availableSlugs + externalDocs
      const missing = docs.read({ slug: "nonexistent-doc" });
      assert.equal(missing.found, false);
      if (!missing.found) {
        assert.equal(missing.availableSlugs.length, expectedCount);
        assert.deepEqual(missing.externalDocs, THERMY_EXTERNAL_DOCS_LINKS);
      }

      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("strips YAML frontmatter from Markdown docs before heading extraction & BM25 indexing while preserving YAML files and aliases", () => {
    assert.equal(stripYamlFrontmatter("---\ntitle: Demo\n---\n\n# Body\nHello"), "# Body\nHello");
    assert.equal(
      stripYamlFrontmatter("\uFEFF---\r\ntitle: CRLF\r\n---\r\n\r\nParagraph"),
      "Paragraph",
    );
    assert.equal(
      stripYamlFrontmatter("# Plain Heading\nNo frontmatter"),
      "# Plain Heading\nNo frontmatter",
    );
    const twoHrs = "---\n\nProse between two horizontal rules.\n\n---\n\n## After\n";
    assert.equal(stripYamlFrontmatter(twoHrs), twoHrs);

    const tmp = mkdtempSync(join(tmpdir(), "thermy-docs-fm-"));
    try {
      mkdirSync(join(tmp, "docs", "tutorials"), { recursive: true });
      mkdirSync(join(tmp, "examples", "demo"), { recursive: true });
      writeFileSync(join(tmp, "package.json"), JSON.stringify({ version: "1.2.3" }), "utf8");
      writeFileSync(
        join(tmp, "docs", "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              slug: "install",
              aliases: ["quickstart"],
              title: "Install Thermite",
              section: "Tutorials",
              repoPath: "docs/tutorials/install.md",
              format: "markdown",
              surfaces: ["website", "portal", "thermy"],
            },
            {
              slug: "portal-only",
              title: "Portal Only Guide",
              section: "Explanation",
              repoPath: "docs/tutorials/portal-only.md",
              format: "markdown",
              surfaces: ["portal"],
            },
            {
              slug: "template-demo",
              title: "Demo Template",
              section: "Templates",
              repoPath: "examples/demo/thermite.yaml",
              format: "yaml",
              surfaces: ["thermy"],
            },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        join(tmp, "docs", "tutorials", "install.md"),
        [
          "---",
          "title: Install Thermite",
          "description: frontmatter_only_sentinel_xyz",
          "# frontmatter_comment_not_a_heading",
          "diataxis: tutorial",
          "---",
          "",
          "# Install Steps",
          "",
          "Run setup.sh on Linux.",
          "",
          "## Verify Health",
          "",
          "Check /v1/health on port 8800.",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(tmp, "examples", "demo", "thermite.yaml"),
        "---\nname: yaml-doc-marker-kept\nmode: hill_climb\n---\n",
        "utf8",
      );

      assert.equal(getThermyDocsManifestCount(tmp), 2);
      const idx = createThermyDocsIndex({ repoRoot: tmp });
      assert.equal(idx.isBuilt(), false);
      assert.equal(idx.manifestCount, 2);
      assert.equal(idx.isBuilt(), false);

      const stats = idx.stats();
      assert.equal(stats.manifestCount, 2);
      assert.equal(stats.loadedDocs, 2);
      assert.deepEqual(stats.missingPaths, []);
      assert.equal(stats.version, "1.2.3");

      // Frontmatter sentinel must NOT pollute BM25 search results
      const fmSearch = idx.search({ query: "frontmatter_only_sentinel_xyz" });
      assert.equal(fmSearch.hits.length, 0);

      // Legacy alias resolves to canonical slug with stripped frontmatter & accurate heading slice
      const aliasRead = idx.read({ slug: "quickstart", heading: "Verify Health" });
      assert.equal(aliasRead.found, true);
      if (aliasRead.found) {
        assert.equal(aliasRead.slug, "install");
        assert.equal(aliasRead.section, "core");
        assert.deepEqual(aliasRead.headings, ["Install Steps", "Install Steps > Verify Health"]);
        assert.equal(aliasRead.matchedHeading, "Install Steps > Verify Health");
        assert.match(aliasRead.content, /^## Verify Health/);
        assert.ok(!aliasRead.content.includes("frontmatter_only_sentinel_xyz"));
      }

      // Non-markdown YAML files retain leading `---` markers intact
      const yamlRead = idx.read({ slug: "template-demo" });
      assert.equal(yamlRead.found, true);
      if (yamlRead.found) {
        assert.equal(yamlRead.section, "templates");
        assert.match(yamlRead.content, /yaml-doc-marker-kept/);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("summarizeThermyToolSchema preserves real input properties named pattern/maxItems/description and literal defaults", () => {
    const literalDefault = {
      pattern: "keep-literal-pattern",
      description:
        "This literal default description is intentionally longer than forty-eight characters and must not be truncated",
    };
    const schema = z.object({
      pattern: z
        .string()
        .regex(/^[a-z]+$/)
        .min(1)
        .describe("Regex pattern filter"),
      maxItems: z.number().int().describe("Maximum items to return"),
      description: z
        .object({
          pattern: z.string(),
          description: z.string(),
        })
        .default(literalDefault)
        .describe("Literal metadata payload"),
    });
    const summarized = summarizeThermyToolSchema("ext.search", schema) as {
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
      additionalProperties?: unknown;
    };

    assert.equal("additionalProperties" in summarized, false);
    assert.ok(summarized.required?.includes("pattern"));
    assert.ok(summarized.properties?.pattern, "property literally named 'pattern' must survive");
    assert.equal("pattern" in (summarized.properties?.pattern ?? {}), false);
    assert.equal("minLength" in (summarized.properties?.pattern ?? {}), false);
    assert.ok(summarized.properties?.maxItems, "property literally named 'maxItems' must survive");
    assert.ok(
      summarized.properties?.description,
      "property literally named 'description' must survive",
    );
    assert.deepEqual(summarized.properties?.description?.default, literalDefault);
  });
});
