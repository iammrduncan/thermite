import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("Providers page subscription API pricing toggle", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let setupMod: typeof SetupMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("re-exports pricing helpers from api.ts with default ON", () => {
    assert.equal(apiMod.PRICING_SETTING_KEY, "pricing");
    assert.deepEqual(apiMod.DEFAULT_PRICING_SETTINGS, {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(apiMod.resolvePricingSettings(), {
      modelSubscriptionCostWithApiPricing: true,
    });
    assert.deepEqual(
      apiMod.resolvePricingSettings({ modelSubscriptionCostWithApiPricing: false }),
      {
        modelSubscriptionCostWithApiPricing: false,
      },
    );
  });

  it("renders the Magnesium subscription pricing Switch checked by default on ProvidersTab", () => {
    const html = renderToStaticMarkup(
      createElement(setupMod.ProvidersTab, {
        setErr: () => {},
        setNote: () => {},
      }),
    );
    assert.match(html, /data-testid="provider-subscription-pricing-row"/);
    assert.match(html, /Use API price to model cost for subscription-based plans/);
    assert.match(
      html,
      /role="switch"[^>]*aria-checked="true"[^>]*data-slot="switch"[^>]*data-testid="providers-subscription-pricing-switch"/,
    );
  });
});
