import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  actionToJsonSchema,
  CORE_ACTIONS,
  cliCommandPath,
  compileMcpTools,
  countActiveSystemRegistries,
  createDoorExecutor,
  createGrantFromProfile,
  DEFAULT_PLUGIN_BREAKS,
  DEFAULT_REGISTRY_CACHE_TTL_MS,
  DEFAULT_SYSTEM_REGISTRIES,
  getCoreAction,
  isSystemRegistryActive,
  isThermiteError,
  isValidRegistryUrl,
  mcpToolName,
  mergeSystemRegistriesSettings,
  PLUGIN_CATEGORIES,
  PluginManifestSchema,
  PluginRegistryEntryV1Schema,
  PluginsRegistryV1Schema,
  parsePluginManifest,
  RegistryEntrySettingPatchSchema,
  RegistryEntrySettingSchema,
  ReleaseRegistryEntryV1Schema,
  ReleasesRegistryV1Schema,
  resolveSystemRegistriesSettings,
  SHA256_HEX_RE,
  SYSTEM_REGISTRY_KEYS,
  SystemRegistriesSettingsPatchSchema,
  SystemRegistriesSettingsSchema,
  TEMPLATE_ID_RE,
  TemplateDetailSchema,
  TemplateRegistryEntryV1Schema,
  TemplateSourceSchema,
  TemplateSummarySchema,
  TemplatesRegistryV1Schema,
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

  it("parses every existing plugins/*/plugin.json and bundled git-sync/nats manifest with zero breaks", () => {
    const pluginsDir = join(REPO_ROOT, "plugins");
    const pluginDirs = readdirSync(pluginsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(pluginsDir, d.name, "plugin.json"))
      .sort();

    const bundledManifests = [
      join(REPO_ROOT, "packages/control/src/plugins/git-sync/plugin.json"),
      join(REPO_ROOT, "packages/control/src/plugins/nats/plugin.json"),
    ];

    const allManifests = [...pluginDirs, ...bundledManifests];
    assert.equal(pluginDirs.length, 13);
    assert.equal(allManifests.length, 15);

    for (const file of allManifests) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const parsed = PluginManifestSchema.parse(raw);
      assert.ok(parsed.extensions["com.usethermite"].minThermite.length > 0, file);
      if (parsed.name === "machinelearning-models") {
        assert.equal(parsed.extensions["com.usethermite"].defaultEnabled, false);
        assert.equal(parsed.extensions["com.usethermite"].ui, "./ui/index.ts");
      }
    }

    const breaksJson = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/core/src/plugin/plugin-breaks.json"), "utf8"),
    ) as { breaks: unknown[] };
    assert.deepEqual(breaksJson.breaks, []);
  });
});

describe("settings.update patch.registries validation & CORE_ACTIONS count", () => {
  it("keeps CORE_ACTIONS.length === 78 and validates patch.registries on settings.update", () => {
    assert.equal(CORE_ACTIONS.length, 78);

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
