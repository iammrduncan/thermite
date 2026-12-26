import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ExplorerViewMod from "../src/app/ExplorerView.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as SetupViewMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = {
  call: async () => ({}),
  callPlugin: async () => ({}),
} as unknown as ThermiteClient;

function readSrc(rel: string): string {
  return readFileSync(resolve(UI_ROOT, rel), "utf8");
}

describe("OSS UI Upgrade Touchpoints: Setup › User accounts & Results SFT/DPO export prompt", () => {
  let vite: ViteDevServer;
  let explorerMod: typeof ExplorerViewMod;
  let setupMod: typeof SetupViewMod;
  let runMod: typeof RunViewMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    explorerMod = (await vite.ssrLoadModule("/src/app/ExplorerView.tsx")) as typeof ExplorerViewMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupViewMod;
    runMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("Setup › User accounts renders blurred preview + Thermite Pro/Enterprise card + #/profile button when multiUserAuth is false or absent", () => {
    const { UserAccountsTab } = setupMod;
    assert.equal(
      typeof UserAccountsTab,
      "function",
      "UserAccountsTab must be exported from SetupView",
    );

    // Case 1: multiUserAuth absent (OSS default)
    const htmlAbsent = renderToStaticMarkup(
      createElement(UserAccountsTab, {
        client: MOCK_CLIENT,
        authStatus: {
          hasOwner: true,
          authenticated: true,
          noAuthLoopback: false,
        },
      }),
    );
    assert.match(htmlAbsent, /data-testid="setup-users-oss-gate"/);
    assert.match(htmlAbsent, /blur-sm/, "Static multi-user preview must be blurred");
    assert.match(htmlAbsent, /Thermite Pro/);
    assert.match(htmlAbsent, /&lt; \$10M|< \$10M/);
    assert.match(htmlAbsent, /Enterprise/);
    assert.match(htmlAbsent, /SSO\/RBAC|SSO \/ RBAC/);
    assert.match(htmlAbsent, /href="#\/profile"/, "CTA button must navigate to #/profile");
    assert.match(
      htmlAbsent,
      /Edit Owner Profile &amp; Password/,
      "CTA button must be labeled 'Edit Owner Profile & Password'",
    );

    // Case 2: multiUserAuth explicitly false
    const htmlFalse = renderToStaticMarkup(
      createElement(UserAccountsTab, {
        client: MOCK_CLIENT,
        authStatus: {
          hasOwner: true,
          authenticated: true,
          noAuthLoopback: false,
          multiUserAuth: false,
        },
      }),
    );
    assert.match(htmlFalse, /data-testid="setup-users-oss-gate"/);
    assert.match(htmlFalse, /href="#\/profile"/);

    // Case 3: multiUserAuth === true defers to active auth plugin instead of OSS gate
    const htmlMultiUser = renderToStaticMarkup(
      createElement(UserAccountsTab, {
        client: MOCK_CLIENT,
        authStatus: {
          hasOwner: true,
          authenticated: true,
          noAuthLoopback: false,
          multiUserAuth: true,
        },
      }),
    );
    assert.doesNotMatch(
      htmlMultiUser,
      /data-testid="setup-users-oss-gate"/,
      "OSS gate must hide when multiUserAuth === true",
    );

    // Case 4: plugin claims setup.section user-accounts slot -> defers to plugin UI
    const htmlPluginSlot = renderToStaticMarkup(
      createElement(UserAccountsTab, {
        client: MOCK_CLIENT,
        authStatus: {
          hasOwner: true,
          authenticated: true,
          noAuthLoopback: false,
          multiUserAuth: true,
        },
        pluginSlot: {
          id: "users",
          slot: "setup.section",
          pluginName: "synthetic-auth",
          render: () =>
            createElement("div", { "data-testid": "synthetic-auth-users-ui" }, "Plugin Users UI"),
        },
      }),
    );
    assert.match(htmlPluginSlot, /data-testid="synthetic-auth-users-ui"/);
    assert.doesNotMatch(htmlPluginSlot, /data-testid="setup-users-oss-gate"/);

    // SetupView source includes User accounts nav item and primary look="main" CTA
    const setupSrc = readSrc("src/app/SetupView.tsx");
    assert.match(setupSrc, /id:\s*"users",\s*label:\s*"User accounts"/);
    assert.match(setupSrc, /look="main"[\s\S]{0,400}Edit Owner Profile &amp; Password/);
  });

  it("Results tab renders quiet SFT/DPO export trigger when distill-sft is absent/disabled and hides it when enabled", () => {
    const { isDistillSftPluginEnabled, ResultsDatasetExportRow } = runMod;

    assert.equal(
      typeof isDistillSftPluginEnabled,
      "function",
      "isDistillSftPluginEnabled must be exported from RunView",
    );
    assert.equal(
      typeof ResultsDatasetExportRow,
      "function",
      "ResultsDatasetExportRow must be exported from RunView",
    );

    assert.equal(isDistillSftPluginEnabled(undefined), false);
    assert.equal(isDistillSftPluginEnabled([]), false);
    assert.equal(isDistillSftPluginEnabled([{ name: "distill-sft", enabled: false }]), false);
    assert.equal(
      isDistillSftPluginEnabled([
        { name: "git-sync", enabled: true },
        { name: "distill-sft", enabled: true },
      ]),
      true,
    );

    // Absent/disabled -> shows quiet inline trigger
    const htmlShown = renderToStaticMarkup(
      createElement(ResultsDatasetExportRow, { distillSftEnabled: false }),
    );
    assert.match(htmlShown, /data-testid="results-sft-export-row"/);
    assert.match(htmlShown, /Export SFT \/ DPO training dataset/);

    // Enabled -> auto-hides completely
    const htmlHidden = renderToStaticMarkup(
      createElement(ResultsDatasetExportRow, { distillSftEnabled: true }),
    );
    assert.equal(
      htmlHidden,
      "",
      "ResultsDatasetExportRow must render nothing when distill-sft is enabled",
    );

    // Source verification: wired in Results tab with M.ResponsiveDialog explaining JSONL/Parquet + redaction
    const runSrc = readSrc("src/app/RunView.tsx");
    assert.match(runSrc, /<ResultsDatasetExportRow\b/);
    assert.match(runSrc, /M\.ResponsiveDialog[\s\S]{0,400}Export SFT \/ DPO training dataset/);
    assert.match(runSrc, /JSONL/);
    assert.match(runSrc, /Parquet/);
    assert.match(runSrc, /redaction/i);
    assert.match(runSrc, /Thermite Pro/);
    assert.match(runSrc, /Enterprise/);
  });

  it("Explorer ExportLogsDialog enforces 1,000-row OSS cap and disables LLM payloads unless bulkExportEnabled is true", () => {
    const { buildExportRequestPayload } = explorerMod;
    assert.equal(typeof buildExportRequestPayload, "function");

    const ossReq = buildExportRequestPayload({
      format: "jsonl",
      filter: {},
      order: "desc",
      includePayloads: false,
      maxRows: 1_000,
    });
    assert.equal(ossReq.maxRows, 1_000);
    assert.equal(ossReq.includePayloads, false);

    const proReq = buildExportRequestPayload({
      format: "jsonl",
      filter: {},
      order: "desc",
      includePayloads: true,
      maxRows: 50_000,
    });
    assert.equal(proReq.maxRows, 50_000);
    assert.equal(proReq.includePayloads, true);

    const explorerSrc = readSrc("src/app/ExplorerView.tsx");
    assert.match(
      explorerSrc,
      /const effectiveIncludePayloads = bulkExportEnabled && includePayloads/,
    );
    assert.match(explorerSrc, /const effectiveRowCap = bulkExportEnabled \? 50_000 : 1_000/);
    assert.match(explorerSrc, /disabled=\{!bulkExportEnabled\}/);
    assert.match(explorerSrc, /Thermite Pro/);
  });

  it("Setup › Plugins renders Pro and Enterprise badges with no Install button for commercial placeholders while preserving Install for OSS plugins", () => {
    const { AvailablePluginsSection } = setupMod;
    assert.equal(typeof AvailablePluginsSection, "function");

    const html = renderToStaticMarkup(
      createElement(AvailablePluginsSection, {
        available: [
          {
            name: "compute-ssh",
            version: "1.0.0",
            description: "Enroll remote Linux runners over SSH.",
            source: "compute-ssh",
            installed: false,
            installable: true,
          },
          {
            name: "distill-sft",
            version: "1.0.0",
            description: "Export Judge-verified SFT trajectories and DPO preference pairs.",
            source: "distill-sft",
            installed: false,
            tier: "pro",
            installable: false,
          },
          {
            name: "compute-k8s",
            version: "1.0.0",
            description: "Provision and autoscale Thermite runners on Kubernetes clusters.",
            source: "compute-k8s",
            installed: false,
            tier: "enterprise",
            installable: false,
          },
        ],
        loading: false,
        error: null,
        onReload: () => {},
        installingSource: "",
        busy: false,
        onInstall: () => {},
      }),
    );

    // OSS plugin keeps its version and Install button
    assert.match(html, /data-testid="available-plugin-row-compute-ssh"/);
    assert.match(html, /data-testid="plugin-install-btn-compute-ssh"/);
    assert.doesNotMatch(html, /data-testid="plugin-tier-badge-compute-ssh"/);

    // Pro plugin shows Pro badge and NO Install button
    assert.match(html, /data-testid="available-plugin-row-distill-sft"/);
    assert.match(html, /data-testid="plugin-tier-badge-distill-sft"[^>]*>Pro</);
    assert.doesNotMatch(html, /data-testid="plugin-install-btn-distill-sft"/);

    // Enterprise plugin shows Enterprise badge and NO Install button
    assert.match(html, /data-testid="available-plugin-row-compute-k8s"/);
    assert.match(html, /data-testid="plugin-tier-badge-compute-k8s"[^>]*>Enterprise</);
    assert.doesNotMatch(html, /data-testid="plugin-install-btn-compute-k8s"/);
  });
});
