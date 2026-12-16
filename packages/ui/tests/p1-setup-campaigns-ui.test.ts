import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { patchRunModelConfig } from "@thermite/core";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as CampaignFieldsMod from "../src/app/CampaignFields.tsx";
import {
  buildStructuredYaml,
  createRuntimeDraft,
  filterCampaignReadableCollections,
  type GoalRowDraft,
  goalRowDraftToSpec,
  hasPartialGoalThreshold,
  INITIAL_DRAFT,
  isCompleteGoalThreshold,
  parseYamlToStructured,
  willDraftBootstrap,
  willDraftCommandBootstrap,
} from "../src/app/campaign-draft.ts";
import type * as ModelPickerMod from "../src/app/ModelPicker.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeProvider(overrides: Partial<Api.ProviderRecord> = {}): Api.ProviderRecord {
  return {
    id: "pv_anthropic",
    kind: "anthropic",
    name: "Anthropic",
    enabled: true,
    isDefault: true,
    authKind: "api_key",
    apiShape: "anthropic_messages",
    baseUrl: null,
    hasSecret: true,
    defaultModel: "claude-sonnet-4",
    modelIds: ["claude-sonnet-4", "claude-opus-4"],
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  };
}

function makeCollection(overrides: Partial<Api.KbCollection> = {}): Api.KbCollection {
  return {
    collectionId: "col_shared_cuda",
    name: "cuda-handbook",
    kind: "shared",
    autoGrantNewCampaigns: true,
    itemCount: 12,
    ...overrides,
  };
}

function makeGrant(overrides: Partial<Api.PolicyGrant> = {}): Api.PolicyGrant {
  return {
    id: "grant_thermy",
    label: "thermy-ops",
    principalKind: "delegated_agent",
    capabilities: ["runs:read", "runs:write", "kb:read", "kb:write"],
    scope: {
      campaignIds: ["cuda-kernel-port"],
      runIds: ["run_42"],
      collectionIds: ["col_priv_thermy", "col_shared_cuda"],
    },
    grantedBy: "owner",
    revoked: false,
    ...overrides,
  };
}

describe("Wave 3B P1 UI: Setup Policy & Grants, ModelPicker, GoalListEditor & Private KB Isolation", () => {
  let vite: ViteDevServer;
  let setupMod: typeof SetupMod;
  let modelPickerMod: typeof ModelPickerMod;
  let fieldsMod: typeof CampaignFieldsMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
    modelPickerMod = (await vite.ssrLoadModule(
      "/src/app/ModelPicker.tsx",
    )) as typeof ModelPickerMod;
    fieldsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignFields.tsx",
    )) as typeof CampaignFieldsMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders Setup › Policy & Grants with full PolicyScope (campaignIds, runIds, collectionIds) and immutable token UX", () => {
    const collections: Api.KbCollection[] = [
      makeCollection({
        collectionId: "col_priv_thermy",
        name: "thermy-memory",
        kind: "private",
        autoGrantNewCampaigns: false,
        itemCount: 5,
      }),
      makeCollection({
        collectionId: "col_shared_cuda",
        name: "cuda-handbook",
        kind: "shared",
        autoGrantNewCampaigns: true,
        itemCount: 12,
      }),
      makeCollection({
        collectionId: "col_camp_1",
        name: "fp16-port",
        kind: "campaign",
        campaignId: "cmp_1",
        itemCount: 3,
      }),
    ];
    const grants: Api.PolicyGrant[] = [
      makeGrant(),
      makeGrant({
        id: "grant_global",
        label: "ci-readonly",
        principalKind: "ci_token",
        capabilities: ["runs:read", "kb:read"],
        scope: undefined,
      }),
    ];

    const panelHtml = renderToStaticMarkup(
      createElement(setupMod.PolicyTokensPanel, {
        grants,
        collections,
        loading: false,
        error: "",
        onReload: () => {},
        onCreateOpen: () => {},
        onRevoke: () => {},
      }),
    );

    assert.match(panelHtml, /Tokens are immutable once minted/);
    assert.match(panelHtml, /data-testid="policy-token-row-grant_thermy"/);
    assert.match(panelHtml, /thermy-ops/);
    assert.match(panelHtml, /kb:read, kb:write/);
    assert.match(panelHtml, /campaign: cuda-kernel-port/);
    assert.match(panelHtml, /run: run_42/);
    assert.match(panelHtml, /data-testid="policy-token-col-grant_thermy-col_priv_thermy"/);
    assert.match(panelHtml, /kb: thermy-memory \(Private\)/);
    assert.match(panelHtml, /kb: cuda-handbook \(General\)/);
    assert.match(panelHtml, /Workspace-wide \(non-private\)/);
    assert.doesNotMatch(panelHtml, /Edit scope/i);
    assert.doesNotMatch(
      panelHtml,
      /border-l-[24]|border-l-(?:needs|wrong|good|working|brand-accent)/,
    );

    const formHtml = renderToStaticMarkup(
      createElement(setupMod.CreatePolicyTokenForm, {
        collections,
        busy: false,
        error: "",
        onCancel: () => {},
        onSubmit: () => {},
        initialCollectionIds: ["col_priv_thermy"],
      }),
    );

    assert.match(formHtml, /data-testid="create-policy-token-form"/);
    assert.match(formHtml, /Scope: campaignIds/);
    assert.match(formHtml, /Scope: runIds/);
    assert.match(formHtml, /PolicyScope\.collectionIds/);
    assert.match(formHtml, /data-testid="create-token-col-col_priv_thermy"/);
    assert.match(formHtml, /data-testid="create-token-col-col_shared_cuda"/);
    assert.match(formHtml, /data-testid="create-token-col-col_camp_1"/);
    // Private vault sorts before General and Campaign so Thermy vaults are immediately visible
    assert.ok(
      formHtml.indexOf("thermy-memory") < formHtml.indexOf("cuda-handbook"),
      "expected private vault to sort before shared general vault",
    );
    assert.ok(
      formHtml.indexOf("cuda-handbook") < formHtml.indexOf("fp16-port"),
      "expected shared vault to sort before campaign collection",
    );
    assert.match(formHtml, /Private vaults.*collectionIds/);
    assert.match(formHtml, /text-base/);
    assert.match(formHtml, /data-slot="checkbox"/);
    assert.match(formHtml, /role="checkbox"/);

    assert.deepEqual(setupMod.parsePolicyScopeIds(" cmp_1, cmp_2 , cmp_1 , "), ["cmp_1", "cmp_2"]);
    assert.equal(setupMod.formatKbCollectionKindLabel("private"), "Private");
    assert.equal(setupMod.formatKbCollectionKindLabel("shared"), "General");
    assert.equal(setupMod.formatKbCollectionKindLabel("campaign"), "Campaign");
  });

  it("renders clean 4-role ModelPicker (0 Planner/Strategist), gates Combiner on >=2 teachers, and exposes Periodic Teacher cadence", () => {
    const providers = [makeProvider()];

    // Single teacher -> Combiner hidden, Teacher cadence visible, 0 Planner/Strategist
    const singleHtml = renderToStaticMarkup(
      createElement(modelPickerMod.ModelPicker, {
        providers,
        value: {
          default: {
            providerId: "pv_anthropic",
            providerKind: "anthropic",
            modelId: "claude-sonnet-4",
          },
          advisors: { teachers: [{ providerId: "pv_anthropic", modelId: "claude-opus-4" }] },
        },
        onChange: () => {},
        teacherIntervalMs: 3_600_000,
        onTeacherIntervalMsChange: () => {},
        defaultRolesOpen: true,
      }),
    );

    assert.match(singleHtml, />Worker</);
    assert.match(singleHtml, />Teacher</);
    assert.match(singleHtml, />Reviewer</);
    assert.match(singleHtml, />Auditor</);
    assert.doesNotMatch(singleHtml, /\bPlanner\b/);
    assert.doesNotMatch(singleHtml, /\bStrategist\b/);
    assert.doesNotMatch(singleHtml, /data-testid="model-picker-combiner"/);
    assert.match(singleHtml, /data-testid="model-picker-teacher-card"/);
    assert.match(singleHtml, /\[&amp;_select\]:text-base/);
    assert.match(singleHtml, /Periodic Teacher cadence/);
    assert.match(singleHtml, /teacherIntervalMs/);
    assert.match(singleHtml, /Off \(bootstrap &amp; rescue only\)/);
    assert.match(singleHtml, />30m</);
    assert.match(singleHtml, />1h \(default\)</);
    assert.match(singleHtml, />2h</);
    assert.match(singleHtml, />6h</);

    // Multi-teacher (>= 2 teachers) -> Combiner rendered inside Teacher card
    const multiHtml = renderToStaticMarkup(
      createElement(modelPickerMod.ModelPicker, {
        providers,
        value: {
          default: {
            providerId: "pv_anthropic",
            providerKind: "anthropic",
            modelId: "claude-sonnet-4",
          },
          advisors: {
            teachers: [
              { providerId: "pv_anthropic", modelId: "claude-opus-4" },
              { providerId: "pv_anthropic", modelId: "claude-sonnet-4" },
            ],
          },
        },
        onChange: () => {},
        teacherIntervalMs: 5_400_000, // custom 90m cadence preserved
        onTeacherIntervalMsChange: () => {},
        defaultRolesOpen: true,
      }),
    );

    assert.match(multiHtml, /data-testid="model-picker-combiner"/);
    assert.match(multiHtml, />Combiner</);
    assert.match(multiHtml, /Custom \(90m\)/);
    assert.match(multiHtml, /Teacher 90m/);

    assert.equal(modelPickerMod.formatTeacherInterval(undefined), "1h");
    assert.equal(modelPickerMod.formatTeacherInterval(0), "Off");
    assert.equal(modelPickerMod.formatTeacherInterval(1_800_000), "30m");
    assert.equal(modelPickerMod.formatTeacherInterval(3_600_000), "1h");
    assert.equal(modelPickerMod.formatTeacherInterval(7_200_000), "2h");
    assert.equal(modelPickerMod.formatTeacherInterval(21_600_000), "6h");

    assert.equal(
      modelPickerMod.countRoleOverrides({
        roles: { worker: { modelId: "claude-sonnet-4" } },
        advisors: {
          teachers: [{ modelId: "claude-opus-4" }, { modelId: "claude-sonnet-4" }],
          combiner: { modelId: "claude-opus-4" },
          reviewer: { modelId: "claude-sonnet-4" },
          auditor: { modelId: "claude-opus-4" },
        },
      }),
      6,
    );
  });

  it("renders inline per-role Effort selectors, preserves effort across model changes, and round-trips effort-only patches & YAML", () => {
    const providers = [makeProvider()];
    const html = renderToStaticMarkup(
      createElement(modelPickerMod.ModelPicker, {
        providers,
        value: {
          default: {
            providerId: "pv_anthropic",
            providerKind: "anthropic",
            modelId: "claude-sonnet-4",
            effort: "medium",
          },
          roles: {
            worker: {
              providerId: "pv_anthropic",
              providerKind: "anthropic",
              modelId: "claude-opus-4",
              effort: "high",
            },
          },
          advisors: {
            teachers: [{ effort: "xhigh" }, { modelId: "claude-sonnet-4", effort: "low" }],
            combiner: { effort: "default" },
            reviewer: { effort: "off" },
            auditor: { modelId: "claude-opus-4", effort: "max" },
          },
          fallback: {
            providerId: "pv_anthropic",
            providerKind: "anthropic",
            modelId: "claude-sonnet-4",
            effort: "low",
          },
        },
        onChange: () => {},
        defaultRolesOpen: true,
      }),
    );

    for (const tid of [
      "role-effort-worker",
      "role-effort-teacher-0",
      "role-effort-teacher-1",
      "role-effort-combiner",
      "role-effort-reviewer",
      "role-effort-auditor",
      "role-effort-fallback",
    ]) {
      assert.match(html, new RegExp(`data-testid="${tid}"`));
    }
    for (const label of ["Inherit", "Auto", "Off", "Low", "Medium", "High", "XHigh", "Max"]) {
      assert.match(html, new RegExp(`>${label}<`));
    }
    assert.match(html, /6 overrides · \+ fallback/);

    // No fallback model -> fallback effort select is rendered disabled
    const noFbHtml = renderToStaticMarkup(
      createElement(modelPickerMod.ModelPicker, {
        providers,
        value: {
          default: { providerId: "pv_anthropic", modelId: "claude-sonnet-4" },
          roles: { worker: { effort: "high" } },
        },
        onChange: () => {},
        defaultRolesOpen: true,
      }),
    );
    assert.match(noFbHtml, /1 override/);
    assert.match(noFbHtml, /data-testid="role-effort-fallback"[^>]*disabled/);

    // Pure helpers: countRoleOverrides counts effort-only overrides
    assert.equal(
      modelPickerMod.countRoleOverrides({
        roles: { worker: { effort: "high" } },
        advisors: {
          teachers: [{ effort: "xhigh" }],
          reviewer: { effort: "off" },
          auditor: { effort: "default" },
        },
      }),
      4,
    );

    // Pure helpers: switching model preserves effort; clearing model keeps effort; clearing effort keeps model
    const pv = makeProvider();
    const switched = modelPickerMod.updateRoleSpecModel(
      {
        providerId: "pv_anthropic",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4",
        effort: "high",
      },
      pv,
      "claude-opus-4",
    );
    assert.deepEqual(switched, {
      providerId: "pv_anthropic",
      providerKind: "anthropic",
      modelId: "claude-opus-4",
      effort: "high",
    });

    const clearedModel = modelPickerMod.updateRoleSpecModel(switched, undefined, undefined);
    assert.deepEqual(clearedModel, { effort: "high" });

    const clearedEffort = modelPickerMod.updateRoleSpecEffort(switched, "");
    assert.deepEqual(clearedEffort, {
      providerId: "pv_anthropic",
      providerKind: "anthropic",
      modelId: "claude-opus-4",
    });
    assert.equal(modelPickerMod.updateRoleSpecEffort(clearedModel, ""), undefined);

    // buildRunModelConfigPatch + Core patchRunModelConfig round-trip
    const prevCfg: Api.RunModelConfig = {
      default: {
        providerId: "pv_anthropic",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4",
        effort: "medium",
      },
      roles: {
        worker: {
          providerId: "pv_anthropic",
          providerKind: "anthropic",
          modelId: "claude-opus-4",
          effort: "high",
        },
      },
      advisors: {
        reviewer: {
          providerId: "pv_anthropic",
          providerKind: "anthropic",
          modelId: "claude-opus-4",
          effort: "high",
        },
      },
      fallback: {
        providerId: "pv_anthropic",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4",
        effort: "low",
      },
    };

    // Case 1: clear worker effort back to Inherit, switch reviewer to effort-only ("off"), keep fallback effort cleared
    const nextCfg: Api.RunModelConfig = {
      default: {
        providerId: "pv_anthropic",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4",
        effort: "medium",
      },
      roles: {
        worker: { providerId: "pv_anthropic", providerKind: "anthropic", modelId: "claude-opus-4" },
      },
      advisors: {
        reviewer: { effort: "off" },
      },
      fallback: {
        providerId: "pv_anthropic",
        providerKind: "anthropic",
        modelId: "claude-sonnet-4",
      },
    };
    const patch = modelPickerMod.buildRunModelConfigPatch(prevCfg, nextCfg);
    const merged = patchRunModelConfig(prevCfg, patch);
    assert.equal(merged?.roles?.worker?.modelId, "claude-opus-4");
    assert.equal(merged?.roles?.worker?.effort, undefined);
    assert.deepEqual(merged?.advisors?.reviewer, { effort: "off" });
    assert.equal(merged?.fallback?.modelId, "claude-sonnet-4");
    assert.equal(merged?.fallback?.effort, undefined);

    // Case 2: buildStructuredYaml serializes effort-only overrides & parseCampaignYaml accepts them
    const yaml = buildStructuredYaml(
      {
        ...INITIAL_DRAFT,
        name: "effort-role-test",
        mode: "hill_climb",
        run: "python bench.py",
        metric: "time_ms",
      },
      {},
      {
        default: {
          providerId: "pv_anthropic",
          providerKind: "anthropic",
          modelId: "claude-sonnet-4",
        },
        roles: { worker: { effort: "high" } },
        advisors: {
          teachers: [{ effort: "xhigh" }],
          reviewer: { effort: "off" },
          auditor: { effort: "default" },
        },
      },
      providers,
    );
    const parsed = parseCampaignYaml(yaml, { strict: true });
    assert.equal(parsed.valid, true, parsed.errors.join("; "));
    assert.deepEqual(parsed.manifest?.models?.roles?.worker, { effort: "high" });
    assert.deepEqual(parsed.manifest?.models?.advisors?.teachers, [{ effort: "xhigh" }]);
    assert.deepEqual(parsed.manifest?.models?.advisors?.reviewer, { effort: "off" });
    assert.deepEqual(parsed.manifest?.models?.advisors?.auditor, { effort: "default" });
  });

  it("renders upgraded 2-column GoalListEditor with collapsible per-row Options (Judge Type, Hidden, watchPaths, threshold triple)", () => {
    const goals: GoalRowDraft[] = [
      {
        key: "g-1",
        id: "compile-fp16",
        run: "ctest -R fp16 --output-on-failure",
        metric: "tok_s",
        op: ">=",
        value: "120",
        review: false,
        kind: "hybrid",
        hidden: true,
        watchPaths: "src/kernels/**, include/fp16.h",
        rubric: "No stubbed math instructions.",
      },
      {
        key: "g-2",
        id: "partial-check",
        run: "pytest tests/unit",
        metric: "pass_rate",
        op: "",
        value: "",
        review: false,
        kind: "deterministic",
        hidden: false,
        watchPaths: "",
      },
    ];

    // Collapsed by default -> clean 2-column rows + exception badges only
    const collapsedHtml = renderToStaticMarkup(
      createElement(fieldsMod.GoalListEditor, {
        idPrefix: "camp-goal",
        items: goals,
        onChange: () => {},
      }),
    );

    assert.match(collapsedHtml, /Goals \(2\)/);
    assert.match(collapsedHtml, /data-testid="camp-goal-row-0"/);
    assert.match(collapsedHtml, /data-testid="camp-goal-hidden-badge-0"/);
    assert.match(collapsedHtml, /data-testid="camp-goal-kind-badge-0"/);
    assert.match(collapsedHtml, /tok_s &gt;= 120/);
    assert.doesNotMatch(collapsedHtml, /data-testid="camp-goal-hidden-badge-1"/);
    assert.doesNotMatch(collapsedHtml, /data-testid="camp-goal-kind-badge-1"/);
    assert.doesNotMatch(collapsedHtml, /data-testid="camp-goal-options-panel-0"/);

    // Expanded Options -> Judge type, watchPaths, Hidden, rubric, threshold triple & partial warning
    const expandedHtml = renderToStaticMarkup(
      createElement(fieldsMod.GoalListEditor, {
        idPrefix: "camp-goal",
        items: goals,
        defaultExpandedKeys: ["g-1", "g-2"],
        onChange: () => {},
      }),
    );

    assert.match(expandedHtml, /data-testid="camp-goal-options-panel-0"/);
    assert.match(expandedHtml, /Judge type/);
    assert.match(expandedHtml, /Deterministic/);
    assert.match(expandedHtml, /LLM Judge/);
    assert.match(expandedHtml, /Hybrid/);
    assert.match(expandedHtml, /watchPaths/);
    assert.match(expandedHtml, /src\/kernels\/\*\*, include\/fp16\.h/);
    assert.match(expandedHtml, /Hidden \(Judge-only\)/);
    assert.match(expandedHtml, /Judge rubric/);
    assert.match(expandedHtml, /No stubbed math instructions\./);
    assert.match(expandedHtml, /data-testid="camp-goal-threshold-warn-1"/);
    assert.doesNotMatch(expandedHtml, /data-testid="camp-goal-threshold-warn-0"/);
  });

  it("filters kind !== 'private' in ReadableCollectionsPicker and badges Auto-granted shared vaults", () => {
    const cols: Api.KbCollection[] = [
      makeCollection({
        collectionId: "col_priv",
        name: "thermy-memory",
        kind: "private",
        autoGrantNewCampaigns: false,
      }),
      makeCollection({
        collectionId: "col_auto",
        name: "cuda-handbook",
        kind: "shared",
        autoGrantNewCampaigns: true,
        itemCount: 15,
      }),
      makeCollection({
        collectionId: "col_manual",
        name: "lab-notes",
        kind: "shared",
        autoGrantNewCampaigns: false,
        itemCount: 4,
      }),
      makeCollection({
        collectionId: "col_cmp",
        name: "prior-campaign",
        kind: "campaign",
        campaignId: "cmp_0",
        itemCount: 8,
      }),
    ];

    const filtered = filterCampaignReadableCollections(cols);
    assert.deepEqual(
      filtered.map((c) => c.collectionId),
      ["col_auto", "col_manual", "col_cmp"],
    );

    const html = renderToStaticMarkup(
      createElement(fieldsMod.ReadableCollectionsPicker, {
        idPrefix: "cmp",
        collections: cols,
        selectedIds: ["col_auto"],
        onToggle: () => {},
      }),
    );

    assert.doesNotMatch(html, /thermy-memory/);
    assert.doesNotMatch(html, /col_priv/);
    assert.match(html, /data-testid="cmp-kb-col-row-col_auto"/);
    assert.match(html, /data-testid="cmp-kb-auto-granted-col_auto"/);
    assert.match(html, /Auto-granted/);
    assert.match(html, /data-testid="cmp-kb-col-row-col_manual"/);
    assert.doesNotMatch(html, /data-testid="cmp-kb-auto-granted-col_manual"/);
    assert.match(html, /data-testid="cmp-kb-col-row-col_cmp"/);
  });

  it("emits clean Goal YAML without Hill-Climb leaks, omits incomplete thresholds, and round-trips multi-goals + teacherIntervalMs", () => {
    const goalDraft = {
      ...INITIAL_DRAFT,
      mode: "goal" as const,
      name: "sm70-fp16-port",
      device: "cuda",
      objective: "Port FP16 kernels and pass qualification suite",
      build: "cmake --build build -j",
      run: "should-not-appear-in-goal",
      check: "ctest --test-dir build -R smoke",
      metric: "time_ms",
      secondaryMetrics: [
        { key: "s1", metric: "mem_mb", direction: "min" as const, unit: "MB", label: "" },
      ],
      tertiaryMetrics: [
        { key: "t1", metric: "regs", direction: "min" as const, unit: "", label: "" },
      ],
      casesBlock: "  c1: { n: 1024 }",
      guards: [{ key: "gr1", metric: "vram_mb", op: "<=" as const, value: "8192", label: "" }],
      teacherIntervalMs: 1_800_000,
      runtime: createRuntimeDraft({ bootstrap: false }),
      goals: [
        {
          key: "g1",
          id: "fp16-unit",
          run: "ctest --test-dir build -R fp16",
          metric: "tok_s",
          op: ">=" as const,
          value: "120",
          review: false,
          kind: "hybrid" as const,
          hidden: false,
          watchPaths: "src/fp16/**, include/fp16.h",
          rubric: "No approximations outside 1e-3 tolerance",
        },
        {
          key: "g2",
          id: "hidden-e2e",
          run: "/judge-hidden/run_e2e.sh",
          metric: "incomplete_only_metric",
          op: "" as const,
          value: "",
          review: false,
          kind: "deterministic" as const,
          hidden: true,
          watchPaths: "src/**",
        },
      ],
    };

    assert.equal(willDraftCommandBootstrap(goalDraft), false);
    assert.equal(willDraftBootstrap(goalDraft), false);
    const [g1, g2] = goalDraft.goals;
    assert.ok(g1 && g2);
    assert.equal(isCompleteGoalThreshold(g1), true);
    assert.equal(hasPartialGoalThreshold(g2), true);

    const g2Spec = goalRowDraftToSpec(g2);
    assert.equal(g2Spec?.metric, undefined);
    assert.equal(g2Spec?.op, undefined);
    assert.equal(g2Spec?.value, undefined);
    assert.equal(g2Spec?.hidden, true);
    assert.deepEqual(g2Spec?.watchPaths, ["src/**"]);

    const yaml = buildStructuredYaml(goalDraft);
    // Subtracted Hill-Climb fields must never leak into Goal YAML
    assert.doesNotMatch(yaml, /^score:/m);
    assert.doesNotMatch(yaml, /^run:/m);
    assert.doesNotMatch(yaml, /^secondary_metrics:/m);
    assert.doesNotMatch(yaml, /^tertiary_metrics:/m);
    assert.doesNotMatch(yaml, /^cases:/m);
    assert.doesNotMatch(yaml, /incomplete_only_metric/);
    // Goal fields + guards + teacher_interval_ms present
    assert.match(yaml, /^build: /m);
    assert.match(yaml, /^check: /m);
    assert.match(yaml, /^guards:/m);
    assert.match(yaml, /^goals:/m);
    assert.match(yaml, /^teacher_interval_ms: 1800000$/m);

    // Core strict YAML parser validates cleanly
    const coreParsed = parseCampaignYaml(yaml, { strict: true });
    assert.equal(coreParsed.valid, true, coreParsed.errors.join("; "));
    assert.equal(coreParsed.manifest?.teacherIntervalMs, 1_800_000);
    assert.equal(coreParsed.manifest?.scoreExplicit, undefined);
    assert.equal(coreParsed.manifest?.goals?.length, 2);
    assert.equal(coreParsed.manifest?.goals?.[0]?.id, "fp16-unit");
    assert.equal(coreParsed.manifest?.goals?.[0]?.kind, "hybrid");
    assert.equal(coreParsed.manifest?.goals?.[0]?.metric, "tok_s");
    assert.equal(coreParsed.manifest?.goals?.[0]?.op, ">=");
    assert.equal(coreParsed.manifest?.goals?.[0]?.value, 120);
    assert.deepEqual(coreParsed.manifest?.goals?.[0]?.watchPaths, [
      "src/fp16/**",
      "include/fp16.h",
    ]);
    assert.equal(coreParsed.manifest?.goals?.[1]?.hidden, true);
    assert.equal(coreParsed.manifest?.goals?.[1]?.metric, undefined);

    // Round-trip back into StructuredDraft
    const reparsed = parseYamlToStructured(yaml, INITIAL_DRAFT);
    assert.equal(reparsed.mode, "goal");
    assert.equal(reparsed.teacherIntervalMs, 1_800_000);
    assert.equal(reparsed.goals.length, 2);
    assert.equal(reparsed.goals[0]?.id, "fp16-unit");
    assert.equal(reparsed.goals[0]?.kind, "hybrid");
    assert.equal(reparsed.goals[0]?.watchPaths, "src/fp16/**, include/fp16.h");
    assert.equal(reparsed.goals[0]?.rubric, "No approximations outside 1e-3 tolerance");
    assert.equal(reparsed.goals[1]?.hidden, true);
    assert.equal(reparsed.goals[1]?.metric, "");

    // Teacher cadence Off (0) emits teacher_interval_ms: 0; default 1h omits line cleanly
    const offYaml = buildStructuredYaml({ ...goalDraft, teacherIntervalMs: 0 });
    assert.match(offYaml, /^teacher_interval_ms: 0$/m);
    assert.equal(parseYamlToStructured(offYaml, INITIAL_DRAFT).teacherIntervalMs, 0);

    const defYaml = buildStructuredYaml({ ...goalDraft, teacherIntervalMs: 3_600_000 });
    assert.doesNotMatch(defYaml, /teacher_interval_ms/);

    // Empty goals + objective triggers Teacher bootstrap
    const bootDraft = {
      ...INITIAL_DRAFT,
      mode: "goal" as const,
      name: "auto-goals",
      objective: "Implement FP16 support",
      goals: [],
      runtime: createRuntimeDraft({ bootstrap: false }),
    };
    assert.equal(willDraftCommandBootstrap(bootDraft), true);
  });

  it("enforces P1 subtractions & strict Magnesium rules across all owned Setup/Campaigns/Config/ModelPicker files", () => {
    const ownedFiles = [
      "src/app/SetupView.tsx",
      "src/app/CampaignsView.tsx",
      "src/app/RunConfigSheet.tsx",
      "src/app/CampaignFields.tsx",
      "src/app/ModelPicker.tsx",
    ] as const;

    const sources = new Map(
      ownedFiles.map((rel) => [rel, readFileSync(resolve(UI_ROOT, rel), "utf8")] as const),
    );

    // CampaignsView mounts GoalListEditor in Goal mode, filters private KB, removes goalTarget
    const campSrc = sources.get("src/app/CampaignsView.tsx") ?? "";
    assert.match(campSrc, /<GoalListEditor\b/);
    assert.match(campSrc, /filterCampaignReadableCollections/);
    assert.match(campSrc, /<ReadableCollectionsPicker\b/);
    assert.match(campSrc, /TeacherCadenceSelect/);
    assert.doesNotMatch(campSrc, /goalTarget/);

    // RunConfigSheet filters private KB, removes reviewPanel checkbox, mirrors teacherIntervalMs
    const sheetSrc = sources.get("src/app/RunConfigSheet.tsx") ?? "";
    assert.match(sheetSrc, /filterCampaignReadableCollections/);
    assert.match(sheetSrc, /<ReadableCollectionsPicker\b/);
    assert.match(sheetSrc, /TeacherCadenceSelect/);
    assert.match(sheetSrc, /Informational metrics/);
    assert.doesNotMatch(sheetSrc, /Require reviewer panel/);
    assert.doesNotMatch(sheetSrc, /reviewPanel/);

    // ModelPicker removes Planner & Strategist completely and uses mobile-safe >=16px provider select
    const mpSrc = sources.get("src/app/ModelPicker.tsx") ?? "";
    assert.doesNotMatch(
      mpSrc,
      /\bPlanner\b|\bStrategist\b|advisors\?\.strategist|roles\?\.planner/,
    );
    assert.match(mpSrc, /max-w-none flex-1 \[&_select\]:text-base sm:\[&_select\]:text-sm/);

    // SetupView role capability matrix does not clip on 1440px desktop (sm:min-w-0, no min-w-[600px])
    const setupSrc = sources.get("src/app/SetupView.tsx") ?? "";
    assert.match(setupSrc, /data-testid="policy-role-matrix"/);
    assert.match(setupSrc, /min-w-\[460px\][^"]*sm:min-w-0/);
    assert.doesNotMatch(setupSrc, /min-w-\[600px\]/);

    // Strict Magnesium guardrails on every owned file
    for (const [rel, src] of sources) {
      assert.doesNotMatch(src, /<select\b/, `${rel}: raw <select> forbidden`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${rel}: raw checkbox forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${rel}: static colored left-border forbidden`,
      );
      assert.doesNotMatch(
        src,
        /from\s+["'](?:@radix-ui\/|radix-ui|class-variance-authority)/,
        `${rel}: direct radix/cva import forbidden`,
      );
    }
  });
});
