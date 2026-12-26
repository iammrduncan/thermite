import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  actionToJsonSchema,
  COMMERCIAL_PLUGIN_TIERS,
  CONTROL_UPDATE_CHANNELS,
  CORE_ACTIONS,
  CommercialPluginsCatalogV1Schema,
  ControlUpdateChannelSchema,
  classifyRunnerVersion,
  cliCommandPath,
  compareSemver,
  compileMcpTools,
  countActiveSystemRegistries,
  createDoorExecutor,
  createGrantFromProfile,
  DEFAULT_PLUGIN_BREAKS,
  DEFAULT_REGISTRY_CACHE_TTL_MS,
  DEFAULT_SYSTEM_REGISTRIES,
  DOCS_MANIFEST_SECTIONS,
  DOCS_MANIFEST_SURFACES,
  DocsManifestEntrySchema,
  DocsManifestSchema,
  getCoreAction,
  isPrereleaseVersion,
  isSystemRegistryActive,
  isThermiteError,
  isValidRegistryUrl,
  isVersionNewer,
  mcpToolName,
  mergeSystemRegistriesSettings,
  PLUGIN_CATEGORIES,
  PLUGIN_TIERS,
  PluginManifestSchema,
  PluginRegistryEntryV1Schema,
  PluginsRegistryV1Schema,
  PluginTierSchema,
  PluginUpdateOutputSchema,
  PluginUpdateSourceSchema,
  parsePluginManifest,
  parseSemver,
  RegistryEntrySettingPatchSchema,
  RegistryEntrySettingSchema,
  RegistrySourceSchema,
  ReleaseRegistryEntryV1Schema,
  ReleasesRegistryV1Schema,
  RUNNER_VERSION_STATUSES,
  RunnerVersionStatusSchema,
  resolveLatestControlVersion,
  resolveSystemRegistriesSettings,
  resolveThermySection,
  SHA256_HEX_RE,
  SYSTEM_REGISTRY_KEYS,
  SystemControlUpdateSchema,
  SystemPluginUpdateEntrySchema,
  SystemRegistriesSettingsPatchSchema,
  SystemRegistriesSettingsSchema,
  SystemRunnerUpdateSchema,
  SystemUpdatesOutputSchema,
  TEMPLATE_ID_RE,
  TemplateDetailSchema,
  TemplateRegistryEntryV1Schema,
  TemplateSourceSchema,
  TemplateSummarySchema,
  TemplatesRegistryV1Schema,
  THERMY_DOCS_SECTIONS,
  THERMY_EXTERNAL_DOCS_LINKS,
} from "../src/index.ts";
import * as registriesSubpath from "../src/registries.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const VALID_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("System registries defaults & URL validation", () => {
  it("exports frozen DEFAULT_SYSTEM_REGISTRIES matching usethermite.com endpoints and subpath parity", () => {
    assert.deepEqual(SYSTEM_REGISTRY_KEYS, ["templates", "plugins", "updates"]);
    assert.equal(Object.isFrozen(DEFAULT_SYSTEM_REGISTRIES), true);
    assert.equal(
      DEFAULT_SYSTEM_REGISTRIES.templates,
      "https://usethermite.com/examples/registry.json",
    );
    assert.equal(
      DEFAULT_SYSTEM_REGISTRIES.plugins,
      "https://usethermite.com/plugins/registry.json",
    );
    assert.equal(DEFAULT_SYSTEM_REGISTRIES.updates, "https://usethermite.com/releases.json");
    assert.equal(DEFAULT_REGISTRY_CACHE_TTL_MS, 15 * 60 * 1000);
    assert.equal(registriesSubpath.DEFAULT_SYSTEM_REGISTRIES, DEFAULT_SYSTEM_REGISTRIES);
    assert.equal(registriesSubpath.TemplatesRegistryV1Schema, TemplatesRegistryV1Schema);
    assert.equal(registriesSubpath.PluginsRegistryV1Schema, PluginsRegistryV1Schema);
    assert.equal(registriesSubpath.ReleasesRegistryV1Schema, ReleasesRegistryV1Schema);
  });

  it("validates registry URLs strictly (http/https only, non-empty host, no creds/whitespace/control chars)", () => {
    const validUrls = [
      DEFAULT_SYSTEM_REGISTRIES.templates,
      DEFAULT_SYSTEM_REGISTRIES.plugins,
      DEFAULT_SYSTEM_REGISTRIES.updates,
      "http://127.0.0.1:8800/examples/registry.json",
      "http://localhost:9000/plugins/registry.json",
      "http://[::1]:8080/releases.json",
      "https://mirror.example.org:8443/v1/registry.json?channel=stable#v1",
      "HTTP://EXAMPLE.COM/registry.json",
    ];
    for (const url of validUrls) {
      assert.equal(isValidRegistryUrl(url), true, `Expected valid URL: ${url}`);
    }

    const invalidUrls = [
      "",
      "   ",
      "https://",
      "https:///examples/registry.json",
      "https://?query=1",
      "https://#frag",
      "/examples/registry.json",
      "//usethermite.com/examples/registry.json",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:application/json,{}",
      "ftp://usethermite.com/releases.json",
      "wss://usethermite.com/releases.json",
      "https://user:pass@usethermite.com/releases.json",
      "https://user@usethermite.com/releases.json",
      "https://:pass@usethermite.com/releases.json",
      "https://@usethermite.com/releases.json",
      "https://example.com\\@evil.com/releases.json",
      " https://usethermite.com/releases.json",
      "https://usethermite.com/releases.json ",
      "https://usethermite.com/rel eases.json",
      "https://usethermite.com/releases.json\n",
      "https://usethermite.com/releases.json\r",
      "https://usethermite.com/releases.json\t",
      "https://usethermite.com/releases.json\x00",
      "https://usethermite.com/releases.json\x7f",
      `https://usethermite.com/${"a".repeat(2050)}`,
    ];
    for (const url of invalidUrls) {
      assert.equal(isValidRegistryUrl(url), false, `Expected invalid URL: ${JSON.stringify(url)}`);
    }
    assert.equal(isValidRegistryUrl(null as unknown as string), false);
    assert.equal(isValidRegistryUrl(undefined as unknown as string), false);
  });
});

describe("System registries settings resolution, merging & active counts", () => {
  it("resolves defaults safely on missing, partial, or partially corrupt inputs", () => {
    for (const raw of [undefined, null, "bad", 42, [], {}]) {
      const resolved = resolveSystemRegistriesSettings(raw);
      assert.deepEqual(resolved, {
        offlineMode: false,
        templates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.templates },
        plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
        updates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.updates },
      });
      assert.equal(countActiveSystemRegistries(resolved), 3);
      assert.equal(isSystemRegistryActive(resolved, "templates"), true);
      assert.equal(isSystemRegistryActive(resolved, "plugins"), true);
      assert.equal(isSystemRegistryActive(resolved, "updates"), true);
    }

    const partial = resolveSystemRegistriesSettings({
      templates: { enabled: false },
      updates: { url: "https://mirror.example.org/releases.json" },
      unknownExtra: "ignored",
    });
    assert.deepEqual(partial, {
      offlineMode: false,
      templates: { enabled: false, url: DEFAULT_SYSTEM_REGISTRIES.templates },
      plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: true, url: "https://mirror.example.org/releases.json" },
    });
    assert.equal(countActiveSystemRegistries(partial), 2);
    assert.equal(isSystemRegistryActive(partial, "templates"), false);
    assert.equal(isSystemRegistryActive(partial, "updates"), true);

    const corrupt = resolveSystemRegistriesSettings({
      offlineMode: true,
      templates: { enabled: false, url: "javascript:alert(1)" },
      plugins: { enabled: "yes", url: "https://user:pass@mirror.example.org/plugins.json" },
      updates: { enabled: true, url: "http://127.0.0.1:8888/releases.json" },
    });
    assert.deepEqual(corrupt, {
      offlineMode: true,
      templates: { enabled: false, url: DEFAULT_SYSTEM_REGISTRIES.templates },
      plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: true, url: "http://127.0.0.1:8888/releases.json" },
    });
    assert.equal(countActiveSystemRegistries(corrupt), 0);
    assert.equal(isSystemRegistryActive(corrupt, "updates"), false);
  });

  it("validates settings schemas strictly and deep-merges partial patches", () => {
    const defaults = SystemRegistriesSettingsSchema.parse({});
    assert.equal(defaults.offlineMode, false);
    assert.equal(defaults.templates.url, DEFAULT_SYSTEM_REGISTRIES.templates);

    assert.equal(
      RegistryEntrySettingSchema.safeParse({
        enabled: true,
        url: "https://mirror.example.org/registry.json",
      }).success,
      true,
    );
    assert.equal(
      RegistryEntrySettingSchema.safeParse({ enabled: true, url: "file:///tmp/r.json" }).success,
      false,
    );
    assert.equal(
      RegistryEntrySettingPatchSchema.safeParse({ enabled: false, extra: 1 }).success,
      false,
    );
    assert.equal(
      SystemRegistriesSettingsPatchSchema.safeParse({ offlinemode: true }).success,
      false,
    );

    const custom = mergeSystemRegistriesSettings(defaults, {
      templates: { url: "https://mirror.example.org/examples/registry.json" },
      plugins: { enabled: false },
    });
    assert.equal(custom.templates.enabled, true);
    assert.equal(custom.templates.url, "https://mirror.example.org/examples/registry.json");
    assert.equal(custom.plugins.enabled, false);
    assert.equal(custom.plugins.url, DEFAULT_SYSTEM_REGISTRIES.plugins);
    assert.equal(countActiveSystemRegistries(custom), 2);

    const toggled = mergeSystemRegistriesSettings(custom, {
      templates: { enabled: false },
    });
    assert.equal(toggled.templates.enabled, false);
    assert.equal(toggled.templates.url, "https://mirror.example.org/examples/registry.json");
    assert.equal(countActiveSystemRegistries(toggled), 1);

    const offline = mergeSystemRegistriesSettings(toggled, { offlineMode: true });
    assert.equal(offline.offlineMode, true);
    assert.equal(countActiveSystemRegistries(offline), 0);
  });
});

describe("Public JSON registry schemaVersion: 1 Zod schemas", () => {
  it("validates TemplatesRegistryV1Schema and rejects wrong schemaVersion, mode, or sha256", () => {
    assert.equal(SHA256_HEX_RE.test(VALID_SHA256), true);

    const validTemplates = {
      schemaVersion: 1,
      generatedAt: "2026-12-07T15:00:00Z",
      templates: [
        {
          id: "matmul-cpu",
          name: "CPU Matrix Multiply",
          mode: "hill_climb",
          categories: ["cpu-systems"],
          tags: ["c", "simd", "starter"],
          summary: "Optimize a pure-C matrix multiply kernel on CPU.",
          yamlUrl: "https://usethermite.com/examples/cpu-systems/matmul-cpu/thermite.yaml",
          sha256: VALID_SHA256,
        },
        {
          id: "goal-bugfix",
          name: "Multi-Goal Test Suite",
          mode: "goal",
          categories: ["engineering"],
          tags: ["tests"],
          summary: "Satisfy every unit and integration goal.",
          yamlUrl: "/examples/engineering/goal-bugfix/thermite.yaml",
          sha256: VALID_SHA256,
        },
        {
          id: "literature-review",
          name: "Primary Source Research",
          mode: "research",
          categories: ["research"],
          tags: ["literature"],
          summary: "Verify claims against archived primary sources.",
          yamlUrl: "/examples/research/literature-review/thermite.yaml",
          sha256: VALID_SHA256,
          futureAdditiveField: "kept-forward-compatible",
        },
      ],
    };

    const parsed = TemplatesRegistryV1Schema.parse(validTemplates);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.templates.length, 3);
    assert.equal(parsed.templates[0]?.id, "matmul-cpu");

    assert.equal(
      TemplatesRegistryV1Schema.safeParse({ ...validTemplates, schemaVersion: 2 }).success,
      false,
    );
    assert.equal(
      TemplatesRegistryV1Schema.safeParse({ ...validTemplates, schemaVersion: "1" }).success,
      false,
    );
    assert.equal(
      TemplateRegistryEntryV1Schema.safeParse({
        ...validTemplates.templates[0],
        sha256: "not-a-sha256",
      }).success,
      false,
    );
    assert.equal(
      TemplateRegistryEntryV1Schema.safeParse({
        ...validTemplates.templates[0],
        sha256: VALID_SHA256.toUpperCase(),
      }).success,
      false,
    );
    assert.equal(
      TemplateRegistryEntryV1Schema.safeParse({
        ...validTemplates.templates[0],
        mode: "unknown_mode",
      }).success,
      false,
    );
  });

  it("validates PluginsRegistryV1Schema and rejects wrong schemaVersion, bad sha256, or invalid semver", () => {
    const validPlugins = {
      schemaVersion: 1,
      generatedAt: "2026-12-07T15:00:00Z",
      plugins: [
        {
          name: "git-sync",
          version: "1.0.0",
          description: "Bundled Git auto-sync on champions.",
          license: "Apache-2.0",
          bundled: true,
          category: "sync",
          provides: ["git.sync"],
          needs: [],
          minThermite: "1.0.0",
          defaultEnabled: true,
          uiSlots: [],
          repoPath: "packages/control/src/plugins/git-sync",
        },
        {
          name: "knowledge-semantic",
          version: "1.0.0",
          description: "Optional pgvector semantic search lane.",
          license: "Apache-2.0",
          bundled: false,
          category: "knowledge",
          provides: ["kb.search_lane"],
          needs: [],
          minThermite: "1.0.0",
          defaultEnabled: false,
          uiSlots: ["knowledge.toolbar"],
          repoPath: "plugins/knowledge-semantic",
          tarballUrl: "https://usethermite.com/plugins/knowledge-semantic-1.0.0.tgz",
          sha256: VALID_SHA256,
        },
      ],
    };

    const parsed = PluginsRegistryV1Schema.parse(validPlugins);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.plugins.length, 2);
    assert.equal(parsed.plugins[0]?.bundled, true);
    assert.equal(parsed.plugins[1]?.minThermite, "1.0.0");

    assert.equal(
      PluginsRegistryV1Schema.safeParse({ ...validPlugins, schemaVersion: 2 }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...validPlugins.plugins[1],
        sha256: "deadbeef",
      }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...validPlugins.plugins[1],
        minThermite: "not-semver",
      }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...validPlugins.plugins[1],
        name: "Invalid_Slug",
      }).success,
      false,
    );
  });

  it("validates ReleasesRegistryV1Schema across prerelease/stable channels and rejects bad schemaVersion", () => {
    const validReleases = {
      schemaVersion: 1,
      generatedAt: "2026-12-07T15:00:00Z",
      latest: "1.0.0-alpha.0",
      channels: {
        stable: null,
        prerelease: "1.0.0-alpha.0",
      },
      releases: [
        {
          version: "1.0.0-alpha.0",
          tag: "v1.0.0-alpha.0",
          publishedAt: "2026-12-07T15:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.0.0-alpha.0",
          digest: `sha256:${VALID_SHA256}`,
          minRunnerVersion: "1.0.0-alpha.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.0",
        },
      ],
    };

    const parsed = ReleasesRegistryV1Schema.parse(validReleases);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.latest, "1.0.0-alpha.0");
    assert.equal(parsed.channels.stable, null);
    assert.equal(parsed.channels.prerelease, "1.0.0-alpha.0");
    assert.equal(parsed.releases.length, 1);

    const stableRelease = ReleasesRegistryV1Schema.parse({
      ...validReleases,
      latest: "1.0.0",
      channels: { stable: "1.0.0", prerelease: null },
      releases: [
        {
          version: "1.0.0",
          tag: "v1.0.0",
          publishedAt: "2026-12-07T16:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.0.0",
          minRunnerVersion: "1.0.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0",
        },
      ],
    });
    assert.equal(stableRelease.releases[0]?.digest, undefined);

    assert.equal(
      ReleasesRegistryV1Schema.safeParse({ ...validReleases, schemaVersion: 0 }).success,
      false,
    );
    assert.equal(
      ReleasesRegistryV1Schema.safeParse({ ...validReleases, latest: "bad-ver" }).success,
      false,
    );
    assert.equal(
      ReleaseRegistryEntryV1Schema.safeParse({
        ...validReleases.releases[0],
        minRunnerVersion: "bad",
      }).success,
      false,
    );
  });
});

describe("PluginManifestSchema additive fields & existing repo manifests", () => {
  it("preserves minThermite and additive category, provides, defaultEnabled, and ui fields", () => {
    assert.equal(PLUGIN_CATEGORIES.includes("networking"), true);
    assert.equal(PLUGIN_CATEGORIES.includes("observability"), true);
    assert.deepEqual(DEFAULT_PLUGIN_BREAKS, []);

    const parsedObjUi = parsePluginManifest({
      name: "judge-custom",
      version: "1.0.0",
      description: "Custom judge plugin.",
      license: "Apache-2.0",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0",
          control: "./src/index.ts",
          category: "judge",
          provides: ["judge.decision_s1", "judge.calibration"],
          defaultEnabled: false,
          ui: {
            entry: "/v1/plugins/judge-custom/ui.js",
            slots: ["setup.section", "run.summary.main"],
          },
        },
      },
    });
    const ext = parsedObjUi.extensions["com.usethermite"];
    assert.equal(ext.minThermite, "1.0.0");
    assert.equal(ext.category, "judge");
    assert.deepEqual(ext.provides, ["judge.decision_s1", "judge.calibration"]);
    assert.equal(ext.defaultEnabled, false);
    assert.deepEqual(ext.ui, {
      entry: "/v1/plugins/judge-custom/ui.js",
      slots: ["setup.section", "run.summary.main"],
    });

    const parsedStrUi = parsePluginManifest({
      name: "legacy-ui-path",
      version: "1.0.0",
      description: "Plugin declaring string ui source path.",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0",
          category: "custom-domain",
          defaultEnabled: true,
          ui: "./ui/index.ts",
        },
      },
    });
    assert.equal(parsedStrUi.extensions["com.usethermite"].ui, "./ui/index.ts");
    assert.equal(parsedStrUi.extensions["com.usethermite"].category, "custom-domain");
    assert.equal(parsedStrUi.extensions["com.usethermite"].defaultEnabled, true);

    // Reject cross-plugin ui.entry, path traversal, and invalid slots
    for (const badExt of [
      { minThermite: "1.0.0", ui: { entry: "/v1/plugins/other-plugin/ui.js" } },
      { minThermite: "1.0.0", ui: { entry: "../escape.js" } },
      { minThermite: "1.0.0", ui: "../escape.ts" },
      { minThermite: "1.0.0", ui: { slots: ["not.a.real.slot"] } },
      { minThermite: "1.0.0", category: "   " },
      { minThermite: "1.0.0", defaultEnabled: "true" },
    ]) {
      assert.throws(
        () =>
          parsePluginManifest({
            name: "judge-custom",
            version: "1.0.0",
            description: "Bad manifest.",
            extensions: { "com.usethermite": badExt },
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }
  });

  it("parses every existing plugins/*/plugin.json and bundled dashboards/git-sync/nats manifests with zero breaks", () => {
    const pluginsDir = join(REPO_ROOT, "plugins");
    const pluginDirs = readdirSync(pluginsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(pluginsDir, d.name, "plugin.json"))
      .sort();

    const bundledManifests = [
      join(REPO_ROOT, "packages/control/src/plugins/dashboards/plugin.json"),
      join(REPO_ROOT, "packages/control/src/plugins/git-sync/plugin.json"),
      join(REPO_ROOT, "packages/control/src/plugins/nats/plugin.json"),
    ];

    const allManifests = [...pluginDirs, ...bundledManifests];
    assert.equal(pluginDirs.length, 14);
    assert.equal(allManifests.length, 17);
    assert.ok(
      pluginDirs.some((file) => file.endsWith("/theme-cobalt/plugin.json")),
      "Expected plugins/theme-cobalt/plugin.json in discovered plugin manifests",
    );

    for (const file of allManifests) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const parsed = PluginManifestSchema.parse(raw);
      assert.ok(parsed.extensions["com.usethermite"].minThermite.length > 0, file);
      if (parsed.name === "machinelearning-models") {
        assert.equal(parsed.extensions["com.usethermite"].defaultEnabled, false);
        assert.equal(parsed.extensions["com.usethermite"].ui, "./ui/index.ts");
      }
      if (parsed.name === "dashboards") {
        assert.equal(parsed.extensions["com.usethermite"].core, true);
        assert.equal(parsed.extensions["com.usethermite"].defaultEnabled, true);
      }
    }

    const breaksJson = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/core/src/plugin/plugin-breaks.json"), "utf8"),
    ) as { breaks: unknown[] };
    assert.deepEqual(breaksJson.breaks, []);
  });
});

describe("settings.update patch.registries validation & CORE_ACTIONS count", () => {
  it("keeps CORE_ACTIONS.length === 86 and validates patch.registries on settings.update", () => {
    assert.equal(CORE_ACTIONS.length, 90);

    const updateAction = getCoreAction("settings.update");
    assert.equal(updateAction.http.method, "PATCH");
    assert.equal(updateAction.http.path, "/v1/settings");

    const valid = updateAction.input.safeParse({
      patch: {
        theme: { preset: "magnesium" },
        registries: {
          offlineMode: false,
          templates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.templates },
          plugins: { enabled: false },
          updates: { url: "https://mirror.example.org/releases.json" },
        },
      },
    });
    assert.equal(valid.success, true);

    // Rejects invalid URLs and unknown keys inside patch.registries
    for (const badRegistries of [
      { templates: { url: "javascript:alert(1)" } },
      { plugins: { url: "file:///etc/passwd" } },
      { updates: { url: "https://user:pass@mirror.example.org/releases.json" } },
      { offlineMode: "true" },
      { unknownRegistry: { enabled: true } },
      { templates: { enabled: true, unknownKey: 1 } },
    ]) {
      const res = updateAction.input.safeParse({
        patch: { registries: badRegistries },
      });
      assert.equal(
        res.success,
        false,
        `Expected settings.update to reject ${JSON.stringify(badRegistries)}`,
      );
    }

    // Verify JSON Schema export (OpenAPI / MCP compatibility) succeeds cleanly
    const jsonSchema = actionToJsonSchema(updateAction);
    const patchProps = (
      jsonSchema.properties as {
        patch?: { properties?: Record<string, unknown> };
      }
    )?.patch?.properties;
    assert.ok(patchProps && "registries" in patchProps);
  });

  it("registers templates.list and templates.get (CORE_ACTIONS 78) with strict schemas, PolicyGrant scoping, and MCP/CLI parity", async () => {
    const listDef = getCoreAction("templates.list");
    assert.equal(listDef.http.method, "GET");
    assert.equal(listDef.http.path, "/v1/templates");
    assert.equal(listDef.http.cacheControl, "no-store");
    assert.equal(listDef.capability, "runs:read");
    assert.equal(listDef.idempotent, true);
    assert.equal(listDef.mcp?.readOnly, true);
    assert.equal(listDef.deferScopeToHandler, true);
    assert.equal(mcpToolName(listDef), "templates_list");
    assert.equal(cliCommandPath(listDef), "thermite templates list");

    const getDef = getCoreAction("templates.get");
    assert.equal(getDef.http.method, "GET");
    assert.equal(getDef.http.path, "/v1/templates/:templateId");
    assert.equal(getDef.http.cacheControl, "no-store");
    assert.equal(getDef.capability, "runs:read");
    assert.equal(getDef.idempotent, true);
    assert.equal(getDef.mcp?.readOnly, true);
    assert.equal(getDef.deferScopeToHandler, true);
    assert.equal(mcpToolName(getDef), "templates_get");
    assert.equal(cliCommandPath(getDef), "thermite templates get");

    assert.equal(TEMPLATE_ID_RE.test("matmul-cpu"), true);
    assert.equal(TEMPLATE_ID_RE.test("cuda-fp8-gemm"), true);
    assert.equal(TEMPLATE_ID_RE.test("../escape"), false);
    assert.equal(TEMPLATE_ID_RE.test("gpu/cuda"), false);
    assert.equal(TEMPLATE_ID_RE.test("Upper"), false);

    assert.equal(TemplateSourceSchema.parse("remote"), "remote");
    assert.equal(TemplateSourceSchema.parse("cache"), "cache");
    assert.equal(TemplateSourceSchema.parse("bundled"), "bundled");
    assert.equal(TemplateSourceSchema.safeParse("unknown").success, false);

    assert.equal(
      listDef.input.safeParse({ category: "gpu-kernels", mode: "goal", q: "fp8", refresh: true })
        .success,
      true,
    );
    assert.equal(listDef.input.safeParse({}).success, true);
    assert.equal(listDef.input.safeParse({ mode: "invalid_mode" }).success, false);

    assert.equal(getDef.input.safeParse({ templateId: "cuda-fp8-gemm" }).success, true);
    assert.equal(getDef.input.safeParse({ templateId: "../etc/passwd" }).success, false);
    assert.equal(
      getDef.input.safeParse({ templateId: "gpu-kernels/cuda-fp8-gemm" }).success,
      false,
    );

    const summarySample = TemplateSummarySchema.parse({
      id: "cuda-fp8-gemm",
      name: "FP8 CUDA GEMM Kernel",
      mode: "goal",
      categories: ["gpu-kernels"],
      tags: ["cuda", "fp8", "gemm"],
      summary: "Multi-goal CUDA kernel port.",
      yamlUrl: "https://usethermite.com/examples/gpu-kernels/cuda-fp8-gemm/thermite.yaml",
      sha256: VALID_SHA256,
      device: "cuda",
    });
    const detailSample = TemplateDetailSchema.parse({
      ...summarySample,
      yaml: "name: cuda-fp8-gemm\nmode: goal\n",
      source: "remote",
      offlineMode: false,
      stale: false,
      cachedAt: "2026-12-08T00:00:00Z",
    });
    assert.equal(detailSample.id, "cuda-fp8-gemm");

    const door = createDoorExecutor({
      handlers: {
        "templates.list": () => ({
          templates: [summarySample],
          categories: ["gpu-kernels"],
          source: "bundled",
          offlineMode: true,
        }),
        "templates.get": () => detailSample,
      },
    });
    const nowMs = Date.parse("2026-12-08T09:00:00Z");
    const runScopedViewer = createGrantFromProfile({
      id: "g-scoped-viewer",
      label: "Scoped Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { runIds: ["run-1"] },
    });
    const colOnlyViewer = createGrantFromProfile({
      id: "g-col-viewer",
      label: "KB Only",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { collectionIds: ["col-1"] },
    });

    const listed = await door.execute(
      "templates.list",
      {},
      { grant: runScopedViewer, principalId: "viewer-1", nowMs },
    );
    assert.equal(listed.templates.length, 1);
    assert.equal(listed.offlineMode, true);

    const got = await door.execute(
      "templates.get",
      { templateId: "cuda-fp8-gemm" },
      { grant: runScopedViewer, principalId: "viewer-1", nowMs },
    );
    assert.equal(got.id, "cuda-fp8-gemm");

    await assert.rejects(
      () =>
        door.execute(
          "templates.list",
          {},
          { grant: colOnlyViewer, principalId: "viewer-2", nowMs },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        door.execute(
          "templates.get",
          { templateId: "cuda-fp8-gemm" },
          { grant: runScopedViewer, principalId: "worker-1", callerKind: "run_worker", nowMs },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    const viewerTools = compileMcpTools(CORE_ACTIONS, runScopedViewer, nowMs).map((t) => t.name);
    assert.equal(viewerTools.includes("templates_list"), true);
    assert.equal(viewerTools.includes("templates_get"), true);
    assert.deepEqual(
      compileMcpTools(CORE_ACTIONS, runScopedViewer, nowMs, { callerKind: "run_worker" }),
      [],
    );
  });
});

describe("Wave B Sans-I/O SemVer, Drift & Control Channel Helpers (REQ-102)", () => {
  it("exports semver and drift helpers from both @thermite/core and @thermite/core/registries", () => {
    assert.equal(registriesSubpath.parseSemver, parseSemver);
    assert.equal(registriesSubpath.compareSemver, compareSemver);
    assert.equal(registriesSubpath.isPrereleaseVersion, isPrereleaseVersion);
    assert.equal(registriesSubpath.isVersionNewer, isVersionNewer);
    assert.equal(registriesSubpath.classifyRunnerVersion, classifyRunnerVersion);
    assert.equal(registriesSubpath.resolveLatestControlVersion, resolveLatestControlVersion);
    assert.deepEqual(RUNNER_VERSION_STATUSES, ["current", "outdated", "incompatible", "unknown"]);
    assert.deepEqual(CONTROL_UPDATE_CHANNELS, ["stable", "prerelease"]);
  });

  it("parses and compares SemVer 2.0.0 including prerelease, build metadata, and invalid inputs", () => {
    assert.deepEqual(parseSemver("1.2.3"), {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: [],
      raw: "1.2.3",
    });
    assert.deepEqual(parseSemver("1.0.0-alpha.1+build.42"), {
      major: 1,
      minor: 0,
      patch: 0,
      prerelease: ["alpha", "1"],
      build: ["build", "42"],
      raw: "1.0.0-alpha.1+build.42",
    });
    for (const bad of ["", "v1.0.0", "1.0", "1.0.0.999", "01.0.0", "not-semver", null, undefined]) {
      assert.equal(parseSemver(bad), null, `Expected null for ${String(bad)}`);
    }

    assert.equal(isPrereleaseVersion("1.0.0-alpha.0"), true);
    assert.equal(isPrereleaseVersion("1.0.0-rc.1+sha.abc"), true);
    assert.equal(isPrereleaseVersion("1.0.0"), false);
    assert.equal(isPrereleaseVersion("1.0.0+build.1"), false);
    assert.equal(isPrereleaseVersion("bad"), false);
    assert.equal(isPrereleaseVersion(undefined), false);

    // Full SemVer 2.0.0 precedence ordering
    const ordered = [
      "0.9.9",
      "1.0.0-alpha",
      "1.0.0-alpha.0",
      "1.0.0-alpha.1",
      "1.0.0-alpha.2",
      "1.0.0-alpha.10",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.0.1",
      "1.1.0",
      "2.0.0-alpha.0",
      "2.0.0",
    ];
    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i];
      assert.ok(a);
      assert.equal(compareSemver(a, a), 0);
      assert.equal(isVersionNewer(a, a), false);
      for (let j = i + 1; j < ordered.length; j += 1) {
        const b = ordered[j];
        assert.ok(b);
        assert.equal(compareSemver(a, b), -1, `Expected ${a} < ${b}`);
        assert.equal(compareSemver(b, a), 1, `Expected ${b} > ${a}`);
        assert.equal(isVersionNewer(b, a), true, `Expected ${b} newer than ${a}`);
        assert.equal(isVersionNewer(a, b), false, `Expected ${a} not newer than ${b}`);
      }
    }

    // Build metadata is ignored in precedence
    assert.equal(compareSemver("1.0.0+build.1", "1.0.0+build.2"), 0);
    assert.equal(isVersionNewer("1.0.0+build.2", "1.0.0+build.1"), false);

    // Non-throwing on malformed / missing versions
    assert.equal(isVersionNewer("bad", "1.0.0"), false);
    assert.equal(isVersionNewer("1.0.0", "bad"), false);
    assert.equal(isVersionNewer(null, "1.0.0"), false);
    assert.equal(isVersionNewer("1.0.0", undefined), false);
  });

  it("classifies runner versions accurately across current, outdated, incompatible, and unknown", () => {
    // Unknown when either version is absent or malformed
    assert.equal(classifyRunnerVersion(undefined, "1.0.0"), "unknown");
    assert.equal(classifyRunnerVersion(null, "1.0.0"), "unknown");
    assert.equal(classifyRunnerVersion("", "1.0.0"), "unknown");
    assert.equal(classifyRunnerVersion("not-semver", "1.0.0"), "unknown");
    assert.equal(classifyRunnerVersion("1.0.0", "not-semver"), "unknown");

    // Same-major comparisons (no minRunnerVersion)
    assert.equal(classifyRunnerVersion("1.0.0-alpha.0", "1.0.0-alpha.0"), "current");
    assert.equal(classifyRunnerVersion("1.0.0-alpha.0", "1.0.0-alpha.1"), "outdated");
    assert.equal(classifyRunnerVersion("1.0.0-alpha.1", "1.0.0"), "outdated");
    assert.equal(classifyRunnerVersion("1.0.0", "1.2.0"), "outdated");
    assert.equal(classifyRunnerVersion("1.2.0", "1.2.0"), "current");
    assert.equal(classifyRunnerVersion("1.3.0", "1.2.0"), "current");

    // Cross-major without explicit minRunnerVersion -> incompatible
    assert.equal(classifyRunnerVersion("0.9.9", "1.0.0-alpha.0"), "incompatible");
    assert.equal(classifyRunnerVersion("0.9.9", "1.0.0"), "incompatible");
    assert.equal(classifyRunnerVersion("1.5.0", "2.0.0"), "incompatible");
    assert.equal(classifyRunnerVersion("2.0.0", "1.5.0"), "incompatible");

    // Explicit minRunnerVersion floor
    assert.equal(classifyRunnerVersion("1.0.0", "1.2.0", "1.1.0"), "incompatible");
    assert.equal(classifyRunnerVersion("1.1.0", "1.2.0", "1.1.0"), "outdated");
    assert.equal(classifyRunnerVersion("1.2.0", "1.2.0", "1.1.0"), "current");
    assert.equal(classifyRunnerVersion("0.9.9", "1.0.0-alpha.0", "0.9.0"), "outdated");
    assert.equal(classifyRunnerVersion("2.0.0", "1.2.0", "1.0.0"), "incompatible");
  });

  it("selects Control release channels strictly (prerelease -> latest, stable >= 1.0.0 -> channels.stable)", () => {
    const preFeed = ReleasesRegistryV1Schema.parse({
      schemaVersion: 1,
      generatedAt: "2026-12-08T00:00:00Z",
      latest: "1.0.0-alpha.1",
      channels: { stable: null, prerelease: "1.0.0-alpha.1" },
      releases: [
        {
          version: "1.0.0-alpha.1",
          tag: "v1.0.0-alpha.1",
          publishedAt: "2026-12-08T00:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.0.0-alpha.1",
          minRunnerVersion: "1.0.0-alpha.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0-alpha.1",
        },
      ],
    });
    const rPre = resolveLatestControlVersion("1.0.0-alpha.0", preFeed);
    assert.equal(rPre.channel, "prerelease");
    assert.equal(rPre.latest, "1.0.0-alpha.1");
    assert.equal(rPre.updateAvailable, true);
    assert.equal(rPre.release?.tag, "v1.0.0-alpha.1");

    // Prerelease catches 1.0.0 cutover via releases.latest
    const cutoverFeed = ReleasesRegistryV1Schema.parse({
      schemaVersion: 1,
      generatedAt: "2026-12-09T00:00:00Z",
      latest: "1.0.0",
      channels: { stable: "1.0.0", prerelease: null },
      releases: [
        {
          version: "1.0.0",
          tag: "v1.0.0",
          publishedAt: "2026-12-09T00:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.0.0",
          minRunnerVersion: "1.0.0-alpha.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0",
        },
      ],
    });
    const rCutover = resolveLatestControlVersion("1.0.0-alpha.1", cutoverFeed);
    assert.equal(rCutover.channel, "prerelease");
    assert.equal(rCutover.latest, "1.0.0");
    assert.equal(rCutover.updateAvailable, true);

    // Stable >= 1.0.0 ignores newer prerelease in releases.latest and compares strictly against channels.stable
    const mixedFeed = ReleasesRegistryV1Schema.parse({
      schemaVersion: 1,
      generatedAt: "2026-12-10T00:00:00Z",
      latest: "1.1.0-rc.1",
      channels: { stable: "1.0.0", prerelease: "1.1.0-rc.1" },
      releases: [
        {
          version: "1.1.0-rc.1",
          tag: "v1.1.0-rc.1",
          publishedAt: "2026-12-10T00:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.1.0-rc.1",
          minRunnerVersion: "1.0.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.1.0-rc.1",
        },
        {
          version: "1.0.0",
          tag: "v1.0.0",
          publishedAt: "2026-12-09T00:00:00Z",
          image: "ghcr.io/iammrduncan/thermite:v1.0.0",
          minRunnerVersion: "1.0.0",
          notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0",
        },
      ],
    });
    const rStableNoPre = resolveLatestControlVersion("1.0.0", mixedFeed);
    assert.equal(rStableNoPre.channel, "stable");
    assert.equal(rStableNoPre.latest, "1.0.0");
    assert.equal(rStableNoPre.updateAvailable, false);
    assert.equal(rStableNoPre.release?.version, "1.0.0");

    // Stable detects newer stable release
    const newerStableFeed = ReleasesRegistryV1Schema.parse({
      ...mixedFeed,
      channels: { stable: "1.0.2", prerelease: "1.1.0-rc.1" },
    });
    const rStableNewer = resolveLatestControlVersion("1.0.0", newerStableFeed);
    assert.equal(rStableNewer.channel, "stable");
    assert.equal(rStableNewer.latest, "1.0.2");
    assert.equal(rStableNewer.updateAvailable, true);

    // Stable with null channels.stable reports no update
    const rStableNull = resolveLatestControlVersion("1.0.0", preFeed);
    assert.equal(rStableNull.channel, "stable");
    assert.equal(rStableNull.latest, null);
    assert.equal(rStableNull.updateAvailable, false);

    // Offline / null releases feed
    const rOffline = resolveLatestControlVersion("1.0.0-alpha.0", null);
    assert.equal(rOffline.latest, null);
    assert.equal(rOffline.updateAvailable, false);
    assert.equal(rOffline.release, null);
  });

  it("accepts optional updateSummary & valid changelogUrl on PluginRegistryEntryV1Schema and rejects unsafe URLs", () => {
    const baseEntry = {
      name: "p2p-webrtc",
      version: "1.1.0",
      description: "Peer-to-peer WebRTC transport.",
      bundled: false,
      provides: ["transport"],
      needs: [],
      minThermite: "1.0.0-alpha.0",
      uiSlots: [],
      repoPath: "plugins/p2p-webrtc",
      tarballUrl: "https://usethermite.com/plugins/p2p-webrtc-1.1.0.tar.gz",
      sha256: VALID_SHA256,
    };
    const parsed = PluginRegistryEntryV1Schema.parse({
      ...baseEntry,
      updateSummary: "Faster ICE restart recovery.",
      changelogUrl: "https://usethermite.com/plugins/p2p-webrtc/changelog",
    });
    assert.equal(parsed.updateSummary, "Faster ICE restart recovery.");
    assert.equal(parsed.changelogUrl, "https://usethermite.com/plugins/p2p-webrtc/changelog");

    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...baseEntry,
        changelogUrl: "javascript:alert(1)",
      }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...baseEntry,
        changelogUrl: "https://user:pass@example.com/changelog",
      }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...baseEntry,
        updateSummary: "",
      }).success,
      false,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...baseEntry,
        core: true,
      }).success,
      true,
    );
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse({
        ...baseEntry,
        core: "yes",
      }).success,
      false,
    );

    assert.deepEqual(PLUGIN_TIERS, ["oss", "pro", "enterprise"]);
    assert.deepEqual(COMMERCIAL_PLUGIN_TIERS, ["pro", "enterprise"]);
    assert.equal(PluginTierSchema.parse("pro"), "pro");
    assert.equal(PluginTierSchema.parse("enterprise"), "enterprise");
    assert.equal(PluginTierSchema.safeParse("free").success, false);

    // Commercial entries may omit repoPath and mark installable: false; OSS entries still require repoPath.
    const proEntry = PluginRegistryEntryV1Schema.parse({
      name: "distill-sft",
      version: "1.0.0",
      description: "SFT/DPO dataset export.",
      bundled: false,
      tier: "pro",
      installable: false,
      category: "knowledge",
      provides: ["explorer.bulk_export"],
      needs: [],
      minThermite: "1.0.0",
      defaultEnabled: false,
      uiSlots: ["run.summary.main"],
    });
    assert.equal(proEntry.tier, "pro");
    assert.equal(proEntry.installable, false);
    assert.equal(proEntry.repoPath, undefined);

    const { repoPath: _dropRepoPath, ...ossMissingRepoPath } = baseEntry;
    assert.equal(
      PluginRegistryEntryV1Schema.safeParse(ossMissingRepoPath).success,
      false,
      "OSS plugin registry entry without repoPath must be rejected",
    );

    const commercialCatalog = CommercialPluginsCatalogV1Schema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "plugins/commercial.json"), "utf8")),
    );
    assert.equal(commercialCatalog.schemaVersion, 1);
    assert.equal(commercialCatalog.plugins.length, 6);

    const coreManifest = parsePluginManifest({
      name: "dashboards",
      version: "1.0.0",
      description: "Core dashboards plugin.",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0-alpha.0",
          control: "./src/index.ts",
          defaultEnabled: true,
          core: true,
          uiSlots: ["nav.item"],
        },
      },
    });
    assert.equal(coreManifest.extensions["com.usethermite"].core, true);
  });

  it("registers widened plugins.list, plugins.update, and system.updates (CORE_ACTIONS 84) with PolicyGrant & MCP/CLI parity", async () => {
    assert.equal(CORE_ACTIONS.length, 90);

    const listDef = getCoreAction("plugins.list");
    assert.equal(listDef.http.method, "GET");
    assert.equal(listDef.http.path, "/v1/plugins");
    assert.equal(listDef.http.cacheControl, "no-store");
    assert.equal(listDef.capability, "settings:read");
    assert.equal(listDef.input.safeParse({}).success, true);
    assert.equal(listDef.input.safeParse({ refresh: true }).success, true);
    assert.equal(listDef.input.safeParse({ refresh: "yes" }).success, false);
    assert.equal(
      listDef.output.safeParse({
        plugins: [
          {
            name: "p2p-webrtc",
            version: "1.0.0",
            description: "WebRTC transport",
            enabled: true,
            bundled: false,
            bundledVersion: "1.0.0",
            overlayVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateAvailable: true,
            updateSource: "remote",
            updateSummary: "Faster ICE restart recovery.",
            changelogUrl: "https://usethermite.com/plugins/p2p-webrtc/changelog",
            registrySource: "remote",
            minThermite: "1.0.0-alpha.0",
            compatible: true,
            restartRecommended: true,
            core: false,
          },
        ],
        offlineMode: false,
        registrySource: "remote",
        checkedAt: "2026-12-08T00:00:00Z",
      }).success,
      true,
    );

    const updateDef = getCoreAction("plugins.update");
    assert.equal(updateDef.http.method, "POST");
    assert.equal(updateDef.http.path, "/v1/plugins/:name/update");
    assert.equal(updateDef.http.cacheControl, "no-store");
    assert.equal(updateDef.capability, "plugins:manage");
    assert.equal(updateDef.idempotent, true);
    assert.equal(mcpToolName(updateDef), "plugins_update");
    assert.equal(cliCommandPath(updateDef), "thermite plugins update");
    assert.equal(updateDef.input.safeParse({ name: "p2p-webrtc" }).success, true);
    assert.equal(
      updateDef.input.safeParse({ name: "p2p-webrtc", version: "1.1.0", source: "remote" }).success,
      true,
    );
    assert.equal(updateDef.input.safeParse({ name: "../escape" }).success, false);
    assert.equal(updateDef.input.safeParse({ name: "p2p-webrtc", version: "bad" }).success, false);

    const sysDef = getCoreAction("system.updates");
    assert.equal(sysDef.http.method, "GET");
    assert.equal(sysDef.http.path, "/v1/system/updates");
    assert.equal(sysDef.http.cacheControl, "no-store");
    assert.equal(sysDef.capability, "settings:read");
    assert.equal(sysDef.idempotent, true);
    assert.equal(sysDef.mcp?.readOnly, true);
    assert.equal(sysDef.deferScopeToHandler, true);
    assert.equal(mcpToolName(sysDef), "system_updates");
    assert.equal(cliCommandPath(sysDef), "thermite system updates");
    assert.equal(sysDef.input.safeParse({}).success, true);
    assert.equal(sysDef.input.safeParse({ refresh: true }).success, true);

    assert.equal(PluginUpdateSourceSchema.parse("remote"), "remote");
    assert.equal(RegistrySourceSchema.parse("offline"), "offline");
    assert.equal(ControlUpdateChannelSchema.parse("stable"), "stable");
    assert.equal(RunnerVersionStatusSchema.parse("outdated"), "outdated");

    const sampleUpdateOut = PluginUpdateOutputSchema.parse({
      name: "p2p-webrtc",
      previousVersion: "1.0.0",
      version: "1.1.0",
      updated: true,
      source: "remote",
      reloadedLive: true,
      restartRecommended: true,
      note: "Multi-file ESM plugin updated; restart Control to refresh all sub-modules.",
      uiEntry: "/v1/plugins/p2p-webrtc/ui.js?v=1.1.0",
      sha256: VALID_SHA256,
    });
    const sampleSysOut = SystemUpdatesOutputSchema.parse({
      offlineMode: false,
      control: SystemControlUpdateSchema.parse({
        current: "1.0.0-alpha.0",
        latest: "1.0.0-alpha.1",
        updateAvailable: true,
        channel: "prerelease",
        registrySource: "remote",
      }),
      runners: [
        SystemRunnerUpdateSchema.parse({
          machineId: "m-1",
          name: "gpu-box",
          runnerVersion: "1.0.0-alpha.0",
          status: "current",
        }),
        SystemRunnerUpdateSchema.parse({
          machineId: "m-legacy",
          name: "old-box",
          runnerVersion: null,
          status: "unknown",
        }),
      ],
      plugins: {
        "p2p-webrtc": SystemPluginUpdateEntrySchema.parse({
          version: "1.0.0",
          latestVersion: "1.1.0",
          updateAvailable: true,
          updateSource: "remote",
          updateSummary: "Faster ICE restart recovery.",
        }),
      },
      upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
      checkedAt: "2026-12-08T00:00:00Z",
      stale: false,
    });
    assert.equal(sampleSysOut.runners[1]?.runnerVersion, null);

    const door = createDoorExecutor({
      handlers: {
        "plugins.update": () => sampleUpdateOut,
        "system.updates": () => sampleSysOut,
      },
    });
    const nowMs = Date.parse("2026-12-08T09:30:00Z");
    const owner = createGrantFromProfile({
      id: "g-owner",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner-1",
    });
    const scopedViewer = createGrantFromProfile({
      id: "g-viewer",
      label: "Scoped Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { runIds: ["run-1"] },
    });
    const scopedDelegate = createGrantFromProfile({
      id: "g-delegate",
      label: "Scoped Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { campaignIds: ["camp-1"] },
    });
    const colOnlyViewer = createGrantFromProfile({
      id: "g-col",
      label: "KB Only",
      profile: "viewer",
      grantedBy: "owner-1",
      scope: { collectionIds: ["col-1"] },
    });

    // system.updates: 200 for scoped viewer, scoped delegate, and owner; 403 for collection-only and run_worker/run_advisor
    const viewerSys = await door.execute(
      "system.updates",
      {},
      { grant: scopedViewer, principalId: "viewer-1", nowMs },
    );
    assert.equal(viewerSys.control.latest, "1.0.0-alpha.1");

    const delegateSys = await door.execute(
      "system.updates",
      { refresh: true },
      { grant: scopedDelegate, principalId: "delegate-1", nowMs },
    );
    assert.equal(delegateSys.runners.length, 2);

    await assert.rejects(
      () =>
        door.execute(
          "system.updates",
          {},
          { grant: colOnlyViewer, principalId: "viewer-2", nowMs },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        door.execute(
          "system.updates",
          {},
          { grant: owner, principalId: "worker-1", callerKind: "run_worker", nowMs },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // plugins.update: allowed at Door capability layer for owner; denied 403 for viewer, autonomous_delegate, and run_worker
    const ownerUpd = await door.execute(
      "plugins.update",
      { name: "p2p-webrtc" },
      { grant: owner, principalId: "owner-1", nowMs },
    );
    assert.equal(ownerUpd.version, "1.1.0");
    assert.equal(ownerUpd.restartRecommended, true);

    for (const deniedGrant of [scopedViewer, scopedDelegate]) {
      await assert.rejects(
        () =>
          door.execute(
            "plugins.update",
            { name: "p2p-webrtc" },
            { grant: deniedGrant, principalId: "non-owner", nowMs },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }
    await assert.rejects(
      () =>
        door.execute(
          "plugins.update",
          { name: "p2p-webrtc" },
          { grant: owner, principalId: "advisor-1", callerKind: "run_advisor", nowMs },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });

  it("validates DocsManifestSchema, resolveThermySection, THERMY_EXTERNAL_DOCS_LINKS, live docs/manifest.json, and optional sourceTarballSha256", () => {
    // 1. Optional sourceTarballSha256 on ReleaseRegistryEntryV1Schema
    const withTarball = ReleaseRegistryEntryV1Schema.parse({
      version: "1.0.0",
      tag: "v1.0.0",
      publishedAt: "2026-12-24T00:00:00Z",
      image: "ghcr.io/iammrduncan/thermite:v1.0.0",
      sourceTarballSha256: VALID_SHA256,
      minRunnerVersion: "1.0.0",
      notesUrl: "https://github.com/iammrduncan/thermite/releases/tag/v1.0.0",
    });
    assert.equal(withTarball.sourceTarballSha256, VALID_SHA256);
    assert.equal(
      ReleaseRegistryEntryV1Schema.safeParse({
        ...withTarball,
        sourceTarballSha256: "not-a-sha256",
      }).success,
      false,
    );

    // 2. THERMY_EXTERNAL_DOCS_LINKS exposes all 8 canonical URLs
    assert.deepEqual(THERMY_EXTERNAL_DOCS_LINKS, {
      website: "https://usethermite.com",
      docs: "https://usethermite.com/docs/",
      api: "https://usethermite.com/api/",
      llmsTxt: "https://usethermite.com/llms.txt",
      plugins: "https://usethermite.com/plugins/",
      examples: "https://usethermite.com/examples/",
      releases: "https://usethermite.com/releases.json",
      repo: "https://github.com/iammrduncan/thermite",
    });
    assert.deepEqual(DOCS_MANIFEST_SURFACES, ["website", "portal", "thermy"]);
    assert.deepEqual(THERMY_DOCS_SECTIONS, ["core", "plugins", "templates"]);
    assert.deepEqual(DOCS_MANIFEST_SECTIONS, [
      "Tutorials",
      "How-to",
      "Reference",
      "Explanation",
      "Plugins",
      "Templates",
    ]);

    // 3. resolveThermySection deterministic mapping + explicit override
    for (const coreSec of ["Tutorials", "How-to", "Reference", "Explanation"] as const) {
      assert.equal(resolveThermySection({ section: coreSec }), "core");
    }
    assert.equal(resolveThermySection({ section: "Plugins" }), "plugins");
    assert.equal(resolveThermySection({ section: "Templates" }), "templates");
    assert.equal(
      resolveThermySection({ section: "Reference", thermySection: "plugins" }),
      "plugins",
    );

    // 4. DocsManifestEntrySchema & DocsManifestSchema negative guards
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-path",
        title: "Bad",
        section: "Reference",
        repoPath: "docs/_site/foo.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-phase",
        title: "Bad",
        section: "Explanation",
        repoPath: "docs/plan/v1/phases/doc-refresh.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-plan-doc",
        title: "Bad Plan",
        section: "Explanation",
        repoPath: "docs/plan/v1/decisions.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-pkg-doc",
        title: "Bad Pkg",
        section: "Reference",
        repoPath: "packages/runner/README.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-packages-section",
        title: "Bad Section",
        section: "Packages",
        repoPath: "docs/index.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-project-section",
        title: "Bad Project",
        section: "Project",
        repoPath: "docs/index.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-thermy-packages",
        title: "Bad Thermy Section",
        section: "Reference",
        thermySection: "packages",
        repoPath: "docs/index.md",
        surfaces: ["thermy"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "ok-bundled-plugin",
        title: "Bundled Plugin",
        section: "Plugins",
        repoPath: "packages/control/src/plugins/thermy/README.md",
        surfaces: ["portal", "thermy"],
        websitePath: "/plugins/thermy/",
      }).success,
      true,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "dup-surface",
        title: "Dup",
        section: "Tutorials",
        repoPath: "README.md",
        surfaces: ["portal", "portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-path-upper",
        title: "Bad Upper",
        section: "Reference",
        repoPath: "DOCS/_SITE/foo.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestEntrySchema.safeParse({
        slug: "bad-ctrl",
        title: "Bad Ctrl",
        section: "Reference",
        repoPath: "docs/bad\npath.md",
        surfaces: ["portal"],
      }).success,
      false,
    );
    assert.equal(
      DocsManifestSchema.safeParse({
        schemaVersion: 1,
        entries: [
          {
            slug: "hub-empty",
            title: "Hub Empty",
            section: "Tutorials",
            repoPath: "docs/index.md",
            surfaces: ["website"],
            websiteSlug: "",
          },
          {
            slug: "hub-index",
            title: "Hub Index",
            section: "Tutorials",
            repoPath: "README.md",
            surfaces: ["website"],
            websiteSlug: "index",
          },
        ],
      }).success,
      false,
      "Website slugs '' and 'index' both map to /docs/ and must collide",
    );
    assert.equal(
      DocsManifestSchema.safeParse({
        schemaVersion: 1,
        entries: [
          {
            slug: "one",
            aliases: ["two"],
            title: "One",
            section: "Tutorials",
            repoPath: "README.md",
            surfaces: ["portal"],
          },
          {
            slug: "two",
            title: "Two",
            section: "Tutorials",
            repoPath: "SECURITY.md",
            surfaces: ["portal"],
          },
        ],
      }).success,
      false,
      "Colliding slug and alias across entries must fail validation",
    );

    // 5. Canonical single-source docs/manifest.json on disk is valid and every repoPath exists
    const manifest = DocsManifestSchema.parse(
      JSON.parse(readFileSync(join(REPO_ROOT, "docs/manifest.json"), "utf8")),
    );
    const websiteEntries = manifest.entries.filter((e) => e.surfaces.includes("website"));
    const portalEntries = manifest.entries.filter((e) => e.surfaces.includes("portal"));
    const thermyEntries = manifest.entries.filter((e) => e.surfaces.includes("thermy"));
    assert.ok(websiteEntries.length >= 25, "Expected canonical website Diátaxis entries");
    assert.ok(portalEntries.length >= 45, "Expected canonical portal product + plugin entries");
    assert.ok(thermyEntries.length >= 50, "Expected canonical thermy entries");
    const apiEntry = manifest.entries.find((e) => e.slug === "api-mcp-cli");
    assert.deepEqual(apiEntry?.surfaces, ["thermy"]);
    const docsIndexEntry = manifest.entries.find((e) => e.slug === "docs-index");
    assert.ok(docsIndexEntry?.aliases?.includes("overview"));
    const addRunnerEntry = manifest.entries.find((e) => e.slug === "add-a-runner");
    assert.ok(addRunnerEntry?.aliases?.includes("pkg-runner"));
    const archEntry = manifest.entries.find((e) => e.slug === "architecture");
    assert.ok(archEntry?.aliases?.includes("decisions"));
    for (const entry of manifest.entries) {
      assert.equal(
        existsSync(join(REPO_ROOT, entry.repoPath)),
        true,
        `docs/manifest.json entry "${entry.slug}" references missing file ${entry.repoPath}`,
      );
      assert.ok(THERMY_DOCS_SECTIONS.includes(resolveThermySection(entry)));
      assert.equal(
        ["docs/v1-quickstart.md", "docs/local-development.md", "docs/README.md"].includes(
          entry.repoPath,
        ),
        false,
        `docs/manifest.json must not reference retired doc ${entry.repoPath}`,
      );
    }
    const installEntry = manifest.entries.find((e) => e.slug === "install");
    assert.ok(installEntry?.aliases?.includes("quickstart"));
    const devEntry = manifest.entries.find((e) => e.slug === "develop-from-source");
    assert.ok(devEntry?.aliases?.includes("local-development"));

    // 6. Additive websitePath validation (e.g. /plugins/<slug>/ parity without /docs/ route duplication)
    const pluginWithPath = DocsManifestEntrySchema.parse({
      slug: "plugin-thermy",
      title: "Thermy",
      section: "Plugins",
      repoPath: "packages/control/src/plugins/thermy/README.md",
      surfaces: ["website", "portal", "thermy"],
      websitePath: "/plugins/thermy/",
    });
    assert.equal(pluginWithPath.websitePath, "/plugins/thermy/");

    for (const badPath of [
      "",
      "plugins/thermy/",
      "https://usethermite.com/plugins/thermy/",
      "/plugins/../etc/passwd",
      "/plugins//thermy/",
      "/Plugins/Thermy/",
    ]) {
      assert.equal(
        DocsManifestEntrySchema.safeParse({
          slug: "plugin-bad",
          title: "Bad Plugin Path",
          section: "Plugins",
          repoPath: "plugins/p2p-webrtc/README.md",
          surfaces: ["portal"],
          websitePath: badPath,
        }).success,
        false,
        `Expected invalid websitePath to be rejected: ${JSON.stringify(badPath)}`,
      );
    }

    assert.equal(
      DocsManifestSchema.safeParse({
        schemaVersion: 1,
        entries: [
          {
            slug: "plugin-one",
            title: "One",
            section: "Plugins",
            repoPath: "plugins/p2p-webrtc/README.md",
            surfaces: ["website", "portal"],
            websitePath: "/plugins/p2p-webrtc/",
          },
          {
            slug: "plugin-two",
            title: "Two",
            section: "Plugins",
            repoPath: "plugins/net-wireguard/README.md",
            surfaces: ["website", "portal"],
            websitePath: "/plugins/p2p-webrtc",
          },
        ],
      }).success,
      false,
      "Duplicate websitePath values (ignoring trailing slash) must be rejected",
    );
  });
});
