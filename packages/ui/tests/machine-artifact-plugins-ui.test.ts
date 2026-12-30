import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type * as ClientMod from "@thermite/core/client";
import type * as ErrorsMod from "@thermite/core/errors";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as MachineDetailMod from "../src/app/MachineDetailView.tsx";
import {
  createMockControlHandler,
  type MockControlOptions,
  type MockRouteOverride,
} from "../src/mockup/mock-control.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("MachineDetailView runner artifact providers UI & live toggle (REQ-193)", () => {
  let vite: ViteDevServer;
  let detailMod: typeof MachineDetailMod;
  let apiMod: typeof ApiMod;
  let errorsMod: typeof ErrorsMod;
  let clientMod: typeof ClientMod;

  function makeMockClient(opts: MockControlOptions = {}) {
    const ctrl = createMockControlHandler(opts);
    const client = clientMod.createThermiteClient({
      baseUrl: "http://mockup.local",
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const handled = await ctrl.handleRequest(url, init);
        assert.ok(handled, `Expected mock handler response for ${url}`);
        return new Response(JSON.stringify(handled.body), {
          status: handled.status ?? 200,
          headers: { "content-type": "application/json", ...handled.headers },
        });
      },
    });
    return { ctrl, client };
  }

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    detailMod = (await vite.ssrLoadModule(
      "/src/app/MachineDetailView.tsx",
    )) as typeof MachineDetailMod;
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    errorsMod = (await vite.ssrLoadModule("@thermite/core/errors")) as typeof ErrorsMod;
    clientMod = (await vite.ssrLoadModule("@thermite/core/client")) as typeof ClientMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders zero DOM when no runner artifact providers are available or enabled", () => {
    const html = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersRows, {
        availableArtifactProviders: [],
        artifactProviders: [],
        artifactPluginsLocked: false,
        machineStatus: "online",
        providerBusySlug: null,
        onToggle: () => {},
      }),
    );
    assert.equal(html, "", "Artifact providers row must render 0 DOM when no providers exist");
  });

  it("renders provider off, provider on, busy, locked, and offline/retired switch states cleanly without colored left borders", () => {
    // 1. Provider off (installed on runner, disabled)
    const offHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersRows, {
        availableArtifactProviders: ["artifact-beta", "artifact-alpha"],
        artifactProviders: [],
        artifactPluginsLocked: false,
        machineStatus: "online",
        providerBusySlug: null,
        onToggle: () => {},
      }),
    );
    assert.match(offHtml, /data-testid="machine-artifact-providers"/);
    assert.match(offHtml, /Live runner config · no restart/);
    assert.doesNotMatch(offHtml, /artifact-providers-locked-badge/);
    assert.match(offHtml, /Installed on runner · off/);
    assert.match(offHtml, /data-testid="artifact-provider-toggle-artifact-alpha"/);
    assert.match(offHtml, /aria-checked="false"/);
    assert.doesNotMatch(offHtml, /\bdisabled=""/);
    // Sorted alphabetically
    assert.ok(
      offHtml.indexOf("artifact-provider-row-artifact-alpha") <
        offHtml.indexOf("artifact-provider-row-artifact-beta"),
      "Provider rows must be sorted deterministically",
    );
    assert.doesNotMatch(offHtml, /border-[ls]-(?:needs|wrong|good|working|brand-accent|primary)/);
    assert.doesNotMatch(offHtml, /inset_2px_0_0/);

    // 2. Provider on (active) + enabled-only slug preserved so operator can toggle it off
    const onHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersRows, {
        availableArtifactProviders: ["artifact-alpha"],
        artifactProviders: ["artifact-alpha", "artifact-legacy"],
        artifactPluginsLocked: false,
        machineStatus: "online",
        providerBusySlug: null,
        onToggle: () => {},
      }),
    );
    assert.match(onHtml, /Active · stages :ro mounts/);
    assert.match(onHtml, /data-testid="artifact-provider-row-artifact-legacy"/);
    assert.match(onHtml, /aria-checked="true"/);

    // 3. Busy updating
    const busyHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersRows, {
        availableArtifactProviders: ["artifact-alpha"],
        artifactProviders: [],
        artifactPluginsLocked: false,
        machineStatus: "online",
        providerBusySlug: "artifact-alpha",
        onToggle: () => {},
      }),
    );
    assert.match(busyHtml, /Updating runner…/);
    assert.match(busyHtml, /\bdisabled=""/);

    // 4. Locked by host
    const lockedHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersRows, {
        availableArtifactProviders: ["artifact-alpha"],
        artifactProviders: ["artifact-alpha"],
        artifactPluginsLocked: true,
        machineStatus: "online",
        providerBusySlug: null,
        onToggle: () => {},
      }),
    );
    assert.match(lockedHtml, /data-testid="artifact-providers-locked-badge"/);
    assert.match(lockedHtml, /Locked by host/);
    assert.doesNotMatch(lockedHtml, /Live runner config · no restart/);
    assert.match(lockedHtml, /\bdisabled=""/);

    // 5. Offline and retired machines disable switches
    for (const status of ["offline", "retired"] as const) {
      const html = renderToStaticMarkup(
        createElement(detailMod.MachineArtifactProvidersRows, {
          availableArtifactProviders: ["artifact-alpha"],
          artifactProviders: [],
          artifactPluginsLocked: false,
          machineStatus: status,
          providerBusySlug: null,
          onToggle: () => {},
        }),
      );
      assert.match(html, /\bdisabled=""/, `Expected disabled switch for ${status} machine`);
    }
  });

  it("classifies and renders 409 active jobs, 409 upgrade required, 403 locked, 404 not found, and generic errors with flat hairlines", () => {
    // Null error renders 0 DOM
    assert.equal(
      renderToStaticMarkup(
        createElement(detailMod.MachineArtifactProvidersErrorCallout, { error: null }),
      ),
      "",
    );

    const upgradeCmd = "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade";

    // 409 active jobs
    const activeJobsErr = detailMod.classifyArtifactProviderError(
      new errorsMod.ThermiteError("CONFLICT", "Machine has active jobs holding mounts."),
    );
    assert.equal(activeJobsErr.kind, "conflict");
    const activeJobsHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersErrorCallout, {
        error: activeJobsErr,
        upgradeCommand: upgradeCmd,
      }),
    );
    assert.match(activeJobsHtml, /data-testid="artifact-providers-error"/);
    assert.match(activeJobsHtml, /data-tone="needs"/);
    assert.match(activeJobsHtml, /Active jobs hold artifact mounts \(409\)/);
    assert.doesNotMatch(activeJobsHtml, /join\.sh.*--upgrade/);
    assert.doesNotMatch(activeJobsHtml, /border-[ls]-(?:needs|wrong|good|working|brand-accent)/);

    // 409 upgrade required
    const upgradeErr = detailMod.classifyArtifactProviderError(
      new errorsMod.ThermiteError(
        "CONFLICT",
        "Runner does not support live artifact plugin updates; run join.sh --upgrade.",
      ),
    );
    assert.equal(upgradeErr.kind, "upgrade");
    const upgradeHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersErrorCallout, {
        error: upgradeErr,
        upgradeCommand: upgradeCmd,
      }),
    );
    assert.match(upgradeHtml, /data-tone="needs"/);
    assert.match(upgradeHtml, /Runner upgrade required \(409\)/);
    assert.match(upgradeHtml, /join\.sh \| sh -s -- --upgrade/);

    // 403 locked
    const lockedErr = detailMod.classifyArtifactProviderError(
      new errorsMod.ThermiteError("FORBIDDEN", "Artifact providers are locked by host policy."),
    );
    assert.equal(lockedErr.kind, "forbidden");
    const lockedHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersErrorCallout, { error: lockedErr }),
    );
    assert.match(lockedHtml, /data-tone="needs"/);
    assert.match(lockedHtml, /Artifact providers locked on host \(403\)/);

    // 404 plugin not installed on runner
    const notFoundErr = detailMod.classifyArtifactProviderError(
      new errorsMod.ThermiteError("NOT_FOUND", 'Plugin "artifact-s3" is not installed on runner.'),
    );
    assert.equal(notFoundErr.kind, "not_found");
    const notFoundHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersErrorCallout, { error: notFoundErr }),
    );
    assert.match(notFoundHtml, /data-tone="wrong"/);
    assert.match(notFoundHtml, /Plugin not installed on runner \(404\)/);

    // Generic error
    const genericErr = detailMod.classifyArtifactProviderError(new Error("NATS RPC timed out"));
    assert.equal(genericErr.kind, "error");
    const genericHtml = renderToStaticMarkup(
      createElement(detailMod.MachineArtifactProvidersErrorCallout, { error: genericErr }),
    );
    assert.match(genericHtml, /data-tone="wrong"/);
    assert.match(genericHtml, /Could not update artifact providers/);
    assert.match(genericHtml, /NATS RPC timed out/);
  });

  it("supports live toggle and all error paths end-to-end through api.ts and mock-control", async () => {
    assert.deepEqual(detailMod.computeNextArtifactProviders(["a"], "b", true), ["a", "b"]);
    assert.deepEqual(detailMod.computeNextArtifactProviders(["a"], "a", true), ["a"]);
    assert.deepEqual(detailMod.computeNextArtifactProviders(["a", "b"], "a", false), ["b"]);

    const { ctrl, client } = makeMockClient({ scenario: "active-lab" });

    // Initial state on m_mac_01: installed on runner, currently off
    const beforeMac = await apiMod.getMachineWithArtifactProviders("m_mac_01", client);
    assert.ok(beforeMac);
    assert.deepEqual(beforeMac.runtimeCapabilities?.artifactProviders, []);
    assert.deepEqual(beforeMac.runtimeCapabilities?.availableArtifactProviders, [
      "machinelearning-models",
    ]);
    assert.equal(beforeMac.runtimeCapabilities?.artifactPluginsLocked, false);

    // Live toggle ON
    const enabled = await apiMod.setMachineArtifactPlugins(
      "m_mac_01",
      ["machinelearning-models"],
      client,
    );
    assert.equal(enabled.machineId, "m_mac_01");
    assert.deepEqual(enabled.artifactPlugins, ["machinelearning-models"]);
    assert.deepEqual(enabled.previousArtifactPlugins, []);
    assert.deepEqual(enabled.availableArtifactProviders, ["machinelearning-models"]);
    assert.ok(enabled.updatedAt);

    const afterEnable = await apiMod.getMachineWithArtifactProviders("m_mac_01", client);
    assert.deepEqual(afterEnable?.runtimeCapabilities?.artifactProviders, [
      "machinelearning-models",
    ]);

    // Live toggle OFF
    const disabled = await apiMod.setMachineArtifactPlugins("m_mac_01", [], client);
    assert.deepEqual(disabled.artifactPlugins, []);
    assert.deepEqual(disabled.previousArtifactPlugins, ["machinelearning-models"]);
    const afterDisable = await apiMod.getMachineWithArtifactProviders("m_mac_01", client);
    assert.deepEqual(afterDisable?.runtimeCapabilities?.artifactProviders, []);

    // 409 active jobs on m_gpu_a (has activeJobs: ["job_cuda_09"])
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_gpu_a", [], client),
      (err: unknown) =>
        errorsMod.isThermiteError(err) &&
        err.code === "CONFLICT" &&
        detailMod.classifyArtifactProviderError(err).kind === "conflict",
    );

    // 403 locked on host
    const gpuB = ctrl.getState().machines.find((m) => m.machineId === "m_gpu_b");
    assert.ok(gpuB?.runtimeCapabilities);
    (gpuB.runtimeCapabilities as { artifactPluginsLocked?: boolean }).artifactPluginsLocked = true;
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_gpu_b", [], client),
      (err: unknown) =>
        errorsMod.isThermiteError(err) &&
        err.code === "FORBIDDEN" &&
        detailMod.classifyArtifactProviderError(err).kind === "forbidden",
    );

    // 404 plugin not installed on runner
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_mac_01", ["artifact-s3"], client),
      (err: unknown) =>
        errorsMod.isThermiteError(err) &&
        err.code === "NOT_FOUND" &&
        detailMod.classifyArtifactProviderError(err).kind === "not_found",
    );

    // 404 unknown machine
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_does_not_exist", [], client),
      (err: unknown) => errorsMod.isThermiteError(err) && err.code === "NOT_FOUND",
    );

    // 400 invalid plugin slug
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_mac_01", ["Invalid_Slug!"], client),
      (err: unknown) => errorsMod.isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // 409 offline machine (attention-needed m_gpu_a is offline)
    const { client: degradedClient } = makeMockClient({ scenario: "attention-needed" });
    await assert.rejects(
      () => apiMod.setMachineArtifactPlugins("m_gpu_a", [], degradedClient),
      (err: unknown) => errorsMod.isThermiteError(err) && err.code === "CONFLICT",
    );

    // 409 older runner upgrade required (via routeOverride)
    const upgradeOverride: MockRouteOverride = (ctx) => {
      if (ctx.method === "PATCH" && ctx.pathname === "/v1/machines/m_mac_01/artifact-plugins") {
        return {
          status: 409,
          body: {
            error: {
              code: "CONFLICT",
              message:
                "Runner mac-studio-01 (v1.0.0-alpha.2) requires join.sh --upgrade for live artifact plugin updates.",
            },
          },
        };
      }
      return null;
    };
    const { client: oldRunnerClient } = makeMockClient({
      scenario: "active-lab",
      routeOverrides: [upgradeOverride],
    });
    await assert.rejects(
      () =>
        apiMod.setMachineArtifactPlugins("m_mac_01", ["machinelearning-models"], oldRunnerClient),
      (err: unknown) =>
        errorsMod.isThermiteError(err) &&
        err.code === "CONFLICT" &&
        detailMod.classifyArtifactProviderError(err).kind === "upgrade",
    );
  });

  it("keeps MachineDetailView and api.ts free of hardcoded optional plugin names and raw fetch", () => {
    const detailSrc = readFileSync(resolve(UI_ROOT, "src/app/MachineDetailView.tsx"), "utf8");
    const apiSrc = readFileSync(resolve(UI_ROOT, "src/app/api.ts"), "utf8");

    assert.doesNotMatch(detailSrc, /machinelearning-models|ml-models|ML Models/i);
    assert.doesNotMatch(apiSrc, /machinelearning-models|ml-models|ML Models/i);
    assert.doesNotMatch(detailSrc, /\bfetch\s*\(/);
    assert.match(detailSrc, /Api\.getMachineWithArtifactProviders\(/);
    assert.match(detailSrc, /Api\.setMachineArtifactPlugins\(/);
  });
});
