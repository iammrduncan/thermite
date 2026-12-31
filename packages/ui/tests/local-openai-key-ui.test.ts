import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ProvidersCatalogMod from "../../design-system/src/providers/catalog.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");
const REGISTRY_PATH = resolve(UI_ROOT, "../control/src/providers/providers-registry.json");

describe("Issue #157: Custom OpenAI-compatible (local-openai) optional API key & Add/Update key", () => {
  let vite: ViteDevServer;
  let catalogMod: typeof ProvidersCatalogMod;
  let setupMod: typeof SetupMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    catalogMod = (await vite.ssrLoadModule(
      "@iammrduncan/magnesium/providers",
    )) as typeof ProvidersCatalogMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders optional API key input on ProviderConnectCard for local-openai and other keyless URL presets", () => {
    const registry = JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as {
      providers: Array<{
        id: string;
        name: string;
        about: string;
        group: string;
        keyless?: boolean;
        baseUrl?: string;
        hint?: string;
      }>;
    };

    for (const id of ["local-openai", "vllm", "llamacpp", "ollama", "lmstudio"]) {
      const raw = registry.providers.find((p) => p.id === id);
      assert.ok(raw, `Expected ${id} in providers-registry.json`);
      const entry = {
        ...raw,
        connect: "url" as const,
      };
      const html = renderToStaticMarkup(
        createElement(catalogMod.ProviderConnectCard, {
          entry,
          onConnect: () => {},
        }),
      );
      assert.match(
        html,
        /API key \(optional for local servers\)/,
        `Expected optional API key label for ${id}`,
      );
      const pwInput = html.match(/<input[^>]*type="password"[^>]*>/);
      assert.ok(pwInput, `Expected optional password input for ${id}`);
      assert.doesNotMatch(
        pwInput[0],
        /\brequired(?:=""|\b)/,
        `Optional API key input for ${id} must not be required`,
      );
    }
  });

  it("forwards apiKey when provided and omits it when blank for keyless URL providers", () => {
    const build = catalogMod.buildProviderConnectPayload;
    assert.equal(typeof build, "function", "buildProviderConnectPayload should be exported");

    const localOpenAi = {
      id: "local-openai",
      name: "Custom OpenAI-compatible",
      connect: "url" as const,
      keyless: true,
    };

    const withKey = build({
      entry: localOpenAi,
      name: "Remote HTTPS vLLM",
      baseUrl: "https://llm.example.com/v1",
      apiKey: "  sk-local-example-123  ",
      serviceAccount: "",
      fields: {},
      modelIds: "",
      context: "",
    });
    assert.equal(withKey.apiKey, "sk-local-example-123");
    assert.equal(withKey.baseUrl, "https://llm.example.com/v1");

    const withoutKey = build({
      entry: localOpenAi,
      name: "LAN Ollama",
      baseUrl: "http://192.0.2.10:11434/v1",
      apiKey: "   ",
      serviceAccount: "",
      fields: {},
      modelIds: "",
      context: "",
    });
    assert.equal("apiKey" in withoutKey, false, "Blank optional API key must be omitted");

    const nonUrlKeyless = build({
      entry: { id: "local-keyless", name: "Keyless", connect: "key" as const, keyless: true },
      name: "Keyless",
      baseUrl: "",
      apiKey: "ignored",
      serviceAccount: "",
      fields: {},
      modelIds: "",
      context: "",
    });
    assert.equal("apiKey" in nonUrlKeyless, false);
  });

  it("allows adding and updating API keys on local_http providers in Setup even when hasSecret is false", () => {
    const fn = setupMod.supportsProviderKeyUpdate;
    assert.equal(typeof fn, "function", "supportsProviderKeyUpdate should be exported");

    assert.equal(
      fn({ authKind: "local_http", hasSecret: false }, { connect: "url" }),
      true,
      "Keyless local_http provider must allow adding a key in Setup",
    );
    assert.equal(
      fn({ authKind: "local_http", hasSecret: true }, { connect: "url" }),
      true,
      "Sealed local_http provider must allow updating its key in Setup",
    );
    assert.equal(fn({ authKind: "chatgpt_plan", hasSecret: true }), false);
    assert.equal(fn({ authKind: "grok_plan", hasSecret: true }), false);
    assert.equal(fn({ authKind: "api_key", hasSecret: true }), true);
    assert.equal(fn({ authKind: "service_account", hasSecret: true }), true);
    assert.equal(fn({ authKind: "gateway", hasSecret: true }, { connect: "device" }), false);
    assert.equal(fn({ authKind: "gateway", hasSecret: true }, { connect: "key" }), true);
  });

  it("uses honest Add key vs Update key label for local_http providers", () => {
    const setupSrc = readFileSync(resolve(UI_ROOT, "src/app/SetupView.tsx"), "utf8");
    assert.match(
      setupSrc,
      /"Add key"/,
      "SetupView should show Add key when local_http has no secret",
    );
  });
});
