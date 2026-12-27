#!/usr/bin/env node
// @ts-check
// Deterministic Playwright + sharp screenshot capture for Thermite v1 documentation.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import { bootstrapOwner, createControlServer } from "@thermite/control";
import { createPluginHost } from "@thermite/core/plugin";
import { chromium } from "playwright-core";
import sharp from "sharp";

/** @typedef {"light" | "dark"} ColorMode */
/** @typedef {"desktop" | "mobile"} ViewportKind */
/** @typedef {import("playwright-core").Page} Page */
/** @typedef {{ ownerLogin: { username: string; password: string }; tokens: { owner: string }; seedIds: Record<string, string> }} DevDemoPayload */
/** @typedef {{ devBaseUrl: string; demo: DevDemoPayload; onboardingBaseUrl: string; onboardingCreds: { username: string; password: string } }} CaptureEnv */
/** @typedef {{ id: string; group: number; server?: "onboarding"; mobile?: boolean; themePlugin?: string; prepare: (page: Page, env: CaptureEnv) => Promise<void> }} ShotTarget */

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_OUT_DIR = resolve(REPO_ROOT, "docs/assets/screenshots");
const DESKTOP_BUDGET = 120 * 1024;
const MOBILE_BUDGET = 60 * 1024;
const TOTAL_BUDGET = 3 * 1024 * 1024;
const VIEWPORTS = /** @type {const} */ ({
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
});
const SECRET_PATTERNS = [
  { label: "raw Thermite token", re: /\bthm_(?:tok|join|pair)_[A-Za-z0-9_-]{6,}\b/ },
  {
    label: "API key shape",
    re: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/,
  },
  { label: "private key block", re: /BEGIN [A-Z ]*PRIVATE KEY/ },
  { label: "private IPv4 (10/8)", re: /\b10\.(?:\d{1,3}\.){2}\d{1,3}\b/ },
  { label: "private IPv4 (172.16/12)", re: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/ },
  { label: "private IPv4 (192.168/16)", re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  {
    label: "CGNAT IPv4 (100.64/10)",
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  },
];

/** @param {boolean} cond @param {string} msg */
const assert = (cond, msg) => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};
/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {Page} page @param {string} testId */
const waitId = (page, testId) =>
  page.getByTestId(testId).waitFor({ state: "visible", timeout: 15_000 });
/** @param {Page} page @param {string} url */
const goto = (page, url) => page.goto(url, { waitUntil: "domcontentloaded" });

function resolveChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // Fall back to cache scan below.
  }
  const dir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(dir)) return undefined;
  for (const pre of ["chromium_headless_shell-", "chromium-"]) {
    for (const d of readdirSync(dir)
      .filter((n) => n.startsWith(pre))
      .sort()
      .reverse()) {
      for (const rel of [
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
      ]) {
        const p = join(dir, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

/** @returns {Promise<number>} */
function reserveEphemeralPort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

/** @param {Page} page @param {number} [extraMs] */
async function settle(page, extraMs = 350) {
  await page.evaluate(async () => {
    const g = /** @type {any} */ (globalThis);
    if (g.document?.fonts?.ready) await g.document.fonts.ready;
    await new Promise((r) => g.requestAnimationFrame(() => g.requestAnimationFrame(r)));
  });
  if (extraMs > 0) await sleep(extraMs);
}

/** @param {Page} page @param {string} targetId @param {string} [scopeSelector] */
async function waitChartPaint(page, targetId, scopeSelector = "") {
  try {
    await page.waitForFunction(
      (selector) => {
        const g = /** @type {any} */ (globalThis);
        const root = selector ? g.document.querySelector(selector) : g.document;
        if (!root) return false;
        const hasCanvas = Array.from(root.querySelectorAll("canvas")).some(
          (/** @type {any} */ c) =>
            c.width > 0 && c.height > 0 && c.getBoundingClientRect().width > 20,
        );
        if (hasCanvas) return true;
        return Array.from(root.querySelectorAll("svg")).some((/** @type {any} */ svg) => {
          const rect = svg.getBoundingClientRect();
          return (
            rect.width > 80 &&
            rect.height > 60 &&
            svg.querySelector("path, circle, polyline, line") !== null
          );
        });
      },
      scopeSelector,
      { timeout: 15_000 },
    );
  } catch (err) {
    throw new Error(
      `[${targetId}] Timed out waiting for chart (<canvas> or <svg>) paint: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** @param {Page} page @param {string} targetId */
async function waitCanvas(page, targetId) {
  try {
    await page.waitForFunction(
      () => {
        const g = /** @type {any} */ (globalThis);
        return Array.from(g.document.querySelectorAll("canvas")).some(
          (c) => c.width > 0 && c.height > 0 && c.getBoundingClientRect().width > 20,
        );
      },
      { timeout: 15_000 },
    );
  } catch (err) {
    throw new Error(
      `[${targetId}] Timed out waiting for chart <canvas> paint: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** @param {string} url @param {string} token @param {string} method @param {unknown} body @param {number[]} [okStatuses] */
async function apiJson(url, token, method, body, okStatuses = []) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok && !okStatuses.includes(res.status)) {
    throw new Error(`${method} ${url} failed (${res.status}): ${await res.text()}`);
  }
  return res;
}

async function startDevPortalServer() {
  const port = await reserveEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  /** @type {string[]} */
  const stderr = [];
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "scripts/dev-portal.mjs",
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, THERMITE_HOST: "127.0.0.1", THERMITE_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (buf) => stderr.push(String(buf)));
  /** @type {number | null} */
  let exitCode = null;
  child.on("exit", (code) => {
    exitCode = code;
  });

  const deadline = Date.now() + 60_000;
  /** @type {DevDemoPayload | null} */
  let demo = null;
  while (Date.now() < deadline) {
    if (exitCode !== null)
      throw new Error(`dev-portal exited (${exitCode}):\n${stderr.join("").slice(-2000)}`);
    try {
      const res = await fetch(`${baseUrl}/v1/dev/demo-tokens`);
      if (res.ok) {
        const parsed = /** @type {DevDemoPayload} */ (await res.json());
        if (parsed?.seedIds?.runId && parsed?.tokens?.owner) {
          demo = parsed;
          break;
        }
      }
    } catch {
      // Still booting.
    }
    await sleep(250);
  }
  if (!demo) {
    child.kill("SIGTERM");
    throw new Error(
      `Timed out waiting for dev-portal on ${baseUrl}:\n${stderr.join("").slice(-2000)}`,
    );
  }

  const tok = demo.tokens.owner;
  await apiJson(`${baseUrl}/v1/settings`, tok, "PATCH", {
    patch: { registries: { offlineMode: true } },
  });
  const existing = await fetch(`${baseUrl}/v1/plugins/notebooks/items`, {
    headers: { authorization: `Bearer ${tok}` },
  });
  const nbList = existing.ok
    ? /** @type {{ notebooks?: unknown[] }} */ (await existing.json()).notebooks
    : [];
  if (!Array.isArray(nbList) || nbList.length === 0) {
    for (const body of [
      {
        title: "Profile matmul champion",
        description: "Inspect the promoted 4x4 tiled kernel and plot latency across matrix sizes.",
        template: "champion_inspect",
        scope: "run",
        scopeId: demo.seedIds.runId,
        defaultTarget: {
          machineId: demo.seedIds.gpuMachineId,
          deviceIds: ["cuda-0:mig-0"],
          networkMode: "offline",
          attachRun: { runId: demo.seedIds.runId },
        },
      },
      {
        title: "A100 MIG memory bandwidth sweep",
        description: "Compare fused INT4 dequantization throughput on A100 MIG 3g.40gb.",
        template: "gpu_benchmark",
        scope: "workspace",
        defaultTarget: {
          machineId: demo.seedIds.gpuMachineId,
          deviceIds: ["cuda-1"],
          networkMode: "offline",
        },
      },
    ]) {
      await apiJson(`${baseUrl}/v1/plugins/notebooks/items`, tok, "POST", body);
    }
  }

  const stop = async () => {
    if (exitCode !== null) return;
    child.kill("SIGTERM");
    const end = Date.now() + 5_000;
    while (exitCode === null && Date.now() < end) await sleep(100);
    if (exitCode === null) child.kill("SIGKILL");
  };
  return { baseUrl, demo, stop };
}

async function startOnboardingServer() {
  const tempDir = await mkdtemp(join(tmpdir(), "thermite-docs-onboard-"));
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  let sp = 0;
  /** @param {any} t */
  const wrap = (t) => {
    const fn = async (/** @type {TemplateStringsArray} */ s, /** @type {unknown[]} */ ...v) => {
      let q = s[0] ?? "";
      for (let i = 0; i < v.length; i += 1) q += `$${i + 1}${s[i + 1] ?? ""}`;
      return (await t.query(q, v)).rows;
    };
    fn.unsafe = async (/** @type {string} */ q, /** @type {readonly unknown[] | undefined} */ p) =>
      (await t.query(q, p ? [...p] : undefined)).rows;
    fn.begin = async (/** @type {(tx: any) => Promise<any>} */ cb) => {
      if (t === db) return db.transaction((tx) => cb(wrap(tx)));
      const name = `sp_${++sp}`;
      await t.query(`SAVEPOINT ${name}`);
      try {
        const out = await cb(wrap(t));
        await t.query(`RELEASE SAVEPOINT ${name}`);
        return out;
      } catch (e) {
        await t.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw e;
      }
    };
    return /** @type {any} */ (fn);
  };
  const sql = wrap(db);
  const noop = async () => {};
  const unsub = async () => ({ unsubscribe() {} });
  const noopBus = /** @type {any} */ ({
    provisionStreams: noop,
    ensureRunnerConsumer: noop,
    publishEvent: noop,
    dispatchJob: async () => ({ duplicate: false }),
    cancelJob: noop,
    publishLive: noop,
    subscribeJobResults: unsub,
    subscribeHeartbeats: unsub,
    subscribeLive: unsub,
    reloadServer: noop,
    syncUsersConfig: noop,
    close: noop,
  });
  /** @type {import("@thermite/core/api").DoorExecutor | null} */
  let doorRef = null;
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: (n, i, g) => {
      if (!doorRef) throw new Error("door not ready");
      return doorRef.execute(n, i, { principalId: "plugin:docs", grant: g, nowMs: Date.now() });
    },
    registerPluginActions: (p, b) => doorRef?.registerPluginActions(p, b),
    unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  });
  const ctl = await createControlServer({
    sql,
    bus: noopBus,
    pluginHost,
    host: "127.0.0.1",
    port: 0,
    reposDir: join(tempDir, "repos"),
    dataDir: tempDir,
    secretKeyPath: join(tempDir, "secret.key"),
    natsUrl: "nats://127.0.0.1:4222",
    natsUsersConfig: {
      configPath: join(tempDir, "nats.conf"),
      controlPubKey: createUser().getPublicKey(),
      systemPubKey: createUser().getPublicKey(),
    },
    noAuthLoopback: false,
  });
  doorRef = ctl.door;
  const creds = { username: "owner", password: "thermite-docs-onboarding" };
  await bootstrapOwner(sql, creds.username, creds.password);
  const stop = async () => {
    await ctl.close().catch(() => {});
    await db.close().catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };
  return { baseUrl: ctl.url, creds, stop };
}

/** @param {string} baseUrl @param {string} token @param {string | null} pluginName */
async function configureThemePlugin(baseUrl, token, pluginName) {
  if (pluginName) {
    await apiJson(`${baseUrl}/v1/plugins/install`, token, "POST", { source: pluginName }, [409]);
    await apiJson(`${baseUrl}/v1/plugins/${encodeURIComponent(pluginName)}`, token, "PATCH", {
      enabled: true,
    });
  }
  await apiJson(`${baseUrl}/v1/settings`, token, "PATCH", {
    patch: { theme: { plugin: pluginName, surface: "cozy" } },
  });
}

/** @param {Buffer} png @param {{ width: number; maxBytes: number; targetBytes: number }} opts */
async function encodeWebpWithinBudget(png, opts) {
  const nativeWidth = (await sharp(png).metadata()).width ?? opts.width * 2;
  const tiers =
    opts.width >= 1000
      ? [
          { width: opts.width, qualities: [84, 78, 72], limit: opts.targetBytes },
          { width: opts.width, qualities: [84, 78, 72, 66, 60], limit: opts.maxBytes },
        ]
      : [
          { width: Math.round(opts.width * 1.5), qualities: [84, 78, 72], limit: opts.targetBytes },
          { width: opts.width, qualities: [84, 78, 72, 66, 60], limit: opts.maxBytes },
        ];
  let smallest = Infinity;
  for (const tier of tiers) {
    for (const quality of tier.qualities) {
      let p = sharp(png);
      if (tier.width < nativeWidth)
        p = p.resize({ width: tier.width, kernel: sharp.kernel.lanczos3 });
      const buffer = await p.webp({ quality, effort: 6, smartSubsample: true }).toBuffer();
      smallest = Math.min(smallest, buffer.length);
      if (buffer.length <= tier.limit && buffer.length <= opts.maxBytes)
        return { buffer, quality, width: tier.width };
    }
  }
  throw new Error(`Unable to fit WebP under ${opts.maxBytes} bytes (smallest: ${smallest} bytes)`);
}

/** @type {readonly ShotTarget[]} */
const TARGETS = [
  {
    id: "home-morning-desk",
    group: 1,
    mobile: true,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/home`);
      await page
        .getByText("matmul-cpu-demo")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await page.locator("textarea").first().waitFor({ state: "visible", timeout: 15_000 });
      await settle(page);
    },
  },
  {
    id: "onboarding-provider",
    group: 2,
    server: "onboarding",
    prepare: async (page, env) => {
      await goto(page, `${env.onboardingBaseUrl}/#/onboarding`);
      await waitId(page, "onboarding-step-flow");
      await page.getByText("Anthropic").first().waitFor({ state: "visible", timeout: 15_000 });
      await settle(page, 300);
    },
  },
  {
    id: "campaign-new-v3-paths",
    group: 3,
    mobile: true,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/campaigns/new`);
      await waitId(page, "new-campaign-step-1");
      await waitId(page, "new-campaign-path-guided");
      await settle(page, 300);
    },
  },
  {
    id: "campaign-new-v3-studio",
    group: 4,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/campaigns/new?path=guided`);
      await waitId(page, "campaigns-guided-studio");
      await waitId(page, "guided-live-draft-pane");
      await waitId(page, "thermy-guided-studio-pane");
      await settle(page, 400);
    },
  },
  {
    id: "run-summary-hillclimb",
    group: 5,
    mobile: true,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.runId ?? "")}`,
      );
      await waitId(page, "summary-hill-climb");
      await waitChartPaint(page, "run-summary-hillclimb", '[data-testid="summary-hill-climb"]');
      await settle(page);
    },
  },
  {
    id: "run-live-trace-steer",
    group: 6,
    mobile: true,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.runId ?? "")}?tab=live`,
      );
      await waitId(page, "trace-filter-bar");
      await waitId(page, "agent-thread-view");
      await settle(page);
    },
  },
  {
    id: "run-config-edit",
    group: 7,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.runId ?? "")}?config=paths`,
      );
      await waitId(page, "run-config-sheet");
      await settle(page);
    },
  },
  {
    id: "run-mode-goal",
    group: 8,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.goalRunId ?? "")}`,
      );
      await waitId(page, "summary-goal");
      await settle(page, 300);
    },
  },
  {
    id: "run-mode-research",
    group: 8,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.researchRunId ?? "")}`,
      );
      const summary = page.getByTestId("summary-research");
      const openBtn = page.getByTestId("startup-open-workspace-btn");
      await Promise.race([
        summary.waitFor({ state: "visible", timeout: 15_000 }),
        openBtn.waitFor({ state: "visible", timeout: 15_000 }),
      ]);
      if (await openBtn.isVisible().catch(() => false)) await openBtn.click();
      await summary.waitFor({ state: "visible", timeout: 15_000 });
      await settle(page, 300);
    },
  },
  {
    id: "thermy-corner-overlay",
    group: 9,
    mobile: true,
    prepare: async (page, env) => {
      await goto(
        page,
        `${env.devBaseUrl}/#/runs/${encodeURIComponent(env.demo.seedIds.runId ?? "")}`,
      );
      await waitId(page, "summary-hill-climb");
      const trigger = page.locator('button[aria-label^="Open Thermy"]').first();
      await trigger.waitFor({ state: "visible", timeout: 15_000 });
      await trigger.click();
      await waitId(page, "thermy-corner-popover");
      await settle(page);
    },
  },
  {
    id: "thermy-inbox",
    group: 9,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/plugins/inbox`);
      const firstRow = page.locator('[data-testid^="inbox-row-"]').first();
      await firstRow.waitFor({ state: "visible", timeout: 15_000 });
      const splitBtn = page.getByRole("button", { name: "Split" }).first();
      if (await splitBtn.isVisible().catch(() => false)) {
        await splitBtn.click();
        await sleep(150);
      }
      await firstRow.click();
      await settle(page);
    },
  },
  {
    id: "compute-add-machine",
    group: 10,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/compute`);
      await waitId(page, "compute-machine-table");
      await page.getByRole("button", { name: "Add machine" }).first().click();
      await page
        .getByText("Add compute machine")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await page.getByLabel("Machine label").first().fill("gpu-node-02");
      await page.getByRole("button", { name: "Mint join token" }).click();
      await page
        .getByText("One-time join token (copy-only)")
        .waitFor({ state: "visible", timeout: 15_000 });
      await page.evaluate(() => {
        const dialog = /** @type {any} */ (globalThis).document.querySelector('[role="dialog"]');
        if (!dialog) return;
        for (const el of dialog.querySelectorAll("code, span")) {
          if (el.childElementCount > 0) continue;
          const txt = el.textContent ?? "";
          if (txt.includes("127.0.0.1:"))
            el.textContent = txt.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:8800");
          else if (txt.startsWith("Expires ")) el.textContent = "Expires 2026-06-01T12:15:00.000Z";
        }
      });
      await settle(page, 300);
    },
  },
  {
    id: "knowledge-search",
    group: 11,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/knowledge`);
      await waitId(page, "kb-tree-rail");
      const colBtn = page.getByTestId("kb-tree-rail").getByText("matmul-cpu-demo").first();
      if (await colBtn.isVisible().catch(() => false)) {
        await colBtn.click();
        await sleep(200);
      }
      const searchInput = page.getByTestId("kb-search-input");
      await searchInput.fill("tiling");
      await searchInput.press("Enter");
      await waitId(page, "kb-search-results");
      await settle(page);
    },
  },
  {
    id: "explorer-logs-llm",
    group: 12,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/explorer?view=view_llm_spend`);
      await waitId(page, "explorer-stream-pane");
      const row = page
        .locator(
          '[data-testid="explorer-stream-pane"] tr[data-testid^="log-row-"], [data-testid="explorer-stream-pane"] .divide-y button',
        )
        .locator("visible=true")
        .first();
      await row.waitFor({ state: "visible", timeout: 15_000 });
      await row.click();
      await waitId(page, "explorer-inspector-tabs");
      await settle(page);
    },
  },
  {
    id: "plugin-dashboards",
    group: 13,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/plugins/dashboards`);
      await waitId(page, "dashboards-plugin-canvas");
      await waitCanvas(page, "plugin-dashboards");
      await settle(page, 450);
    },
  },
  {
    id: "plugin-notebooks",
    group: 13,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/plugins/notebooks`);
      await page
        .locator('[data-testid^="notebook-rail-item-"]')
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await waitId(page, "notebooks-canvas");
      const iframe = page.getByTestId("jupyter-nb7-iframe");
      await iframe.waitFor({ state: "visible", timeout: 15_000 });
      await iframe
        .contentFrame()
        .locator(".jp-Notebook, .jp-Cell, body")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await sleep(600);
      await settle(page, 400);
    },
  },
  {
    id: "setup-plugins",
    group: 14,
    mobile: true,
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/setup/plugins`);
      await page
        .getByText("Installed plugins")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await page
        .getByText("Available plugins")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });
      await settle(page);
    },
  },
  {
    id: "setup-appearance",
    group: 14,
    themePlugin: "theme-cobalt",
    prepare: async (page, env) => {
      await goto(page, `${env.devBaseUrl}/#/setup/appearance`);
      await waitId(page, "surface-style-picker");
      await page.waitForFunction(
        () =>
          /** @type {any} */ (globalThis).document.documentElement.getAttribute("data-theme") ===
          "theme-cobalt",
        { timeout: 15_000 },
      );
      await settle(page);
    },
  },
];

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {string[]} */
  const filters = [];
  let dryRun = false;
  let outDir = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "--dry-run") dryRun = true;
    else if (a === "--filter") {
      const next = argv[++i];
      if (!next) throw new Error("--filter requires a value");
      filters.push(
        ...next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a.startsWith("--filter=")) {
      filters.push(
        ...a
          .slice(9)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--out-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--out-dir requires a path");
      outDir = resolve(REPO_ROOT, next);
    } else if (a.startsWith("--out-dir=")) outDir = resolve(REPO_ROOT, a.slice(10));
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: npm run docs:screenshots -- [--filter id1,id2] [--dry-run] [--out-dir path]",
      );
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return { filters, dryRun, outDir };
}

async function main() {
  const { filters, dryRun, outDir } = parseArgs(process.argv.slice(2));
  const selected =
    filters.length === 0
      ? TARGETS
      : TARGETS.filter((t) => filters.some((f) => t.id === f || t.id.includes(f)));
  assert(selected.length > 0, `No screenshot targets matched --filter ${filters.join(",")}`);

  /** @type {Array<{ target: ShotTarget; viewport: ViewportKind; mode: ColorMode; file: string }>} */
  const plan = [];
  for (const target of selected) {
    for (const viewport of /** @type {readonly ViewportKind[]} */ (
      target.mobile ? ["desktop", "mobile"] : ["desktop"]
    )) {
      for (const mode of /** @type {readonly ColorMode[]} */ (["light", "dark"])) {
        plan.push({
          target,
          viewport,
          mode,
          file:
            viewport === "mobile"
              ? `${target.id}-${mode}-mobile.webp`
              : `${target.id}-${mode}.webp`,
        });
      }
    }
  }
  if (dryRun) {
    console.log(`Dry run: ${selected.length} targets, ${plan.length} WebP files -> ${outDir}`);
    for (const item of plan)
      console.log(`  [${item.target.group}] ${item.file} (${item.viewport}, ${item.mode})`);
    return;
  }

  assert(
    existsSync(resolve(REPO_ROOT, "packages/ui/dist/index.html")),
    "packages/ui/dist/index.html missing — run `npm run build:ui` first.",
  );
  await mkdir(outDir, { recursive: true });

  const devServer = selected.some((t) => t.server !== "onboarding")
    ? await startDevPortalServer()
    : null;
  const onboardingServer = selected.some((t) => t.server === "onboarding")
    ? await startOnboardingServer()
    : null;
  /** @type {import("playwright-core").Browser | null} */
  let browser = null;

  try {
    /** @type {CaptureEnv} */
    const env = {
      devBaseUrl: devServer?.baseUrl ?? "",
      demo: devServer?.demo ?? /** @type {any} */ (null),
      onboardingBaseUrl: onboardingServer?.baseUrl ?? "",
      onboardingCreds: onboardingServer?.creds ?? { username: "", password: "" },
    };
    const exe = resolveChromium();
    browser = await chromium.launch({
      headless: true,
      ...(exe ? { executablePath: exe } : {}),
      args: ["--disable-lcd-text", "--font-render-hinting=none"],
    });
    const frozenNowMs = Date.now() + 5_000;
    /** @type {string | null} */
    let activeTheme = null;
    let runBytes = 0;

    for (const item of plan) {
      const { target, viewport, mode, file } = item;
      const desiredTheme = target.themePlugin ?? null;
      if (target.server !== "onboarding" && devServer && desiredTheme !== activeTheme) {
        await configureThemePlugin(devServer.baseUrl, devServer.demo.tokens.owner, desiredTheme);
        activeTheme = desiredTheme;
      }

      const vp = VIEWPORTS[viewport];
      const ctx = await browser.newContext({
        viewport: vp,
        deviceScaleFactor: 2,
        colorScheme: mode,
        locale: "en-US",
        timezoneId: "UTC",
        reducedMotion: "reduce",
      });
      try {
        const page = await ctx.newPage();
        await page.clock.setFixedTime(frozenNowMs);
        /** @type {string[]} */
        const errors = [];
        page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
        page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
        page.on(
          "response",
          (r) => r.status() >= 400 && errors.push(`http ${r.status()}: ${r.url()}`),
        );
        await page.addInitScript((m) => {
          const g = /** @type {any} */ (globalThis);
          g.localStorage.setItem("thermite-theme", m);
          g.localStorage.setItem("thermite-portal-theme", m);
          g.localStorage.setItem("thermite-theme-surface", "cozy");
        }, mode);

        const loginUrl =
          target.server === "onboarding"
            ? `${env.onboardingBaseUrl}/v1/auth/login`
            : `${env.devBaseUrl}/v1/auth/login`;
        const loginRes = await ctx.request.post(loginUrl, {
          data: target.server === "onboarding" ? env.onboardingCreds : env.demo.ownerLogin,
        });
        assert(loginRes.ok(), `${file}: owner login failed (${loginRes.status()})`);

        await target.prepare(page, env);
        const metrics = await page.evaluate(() => {
          const g = /** @type {any} */ (globalThis);
          return {
            iw: g.innerWidth,
            sw: g.document.documentElement.scrollWidth,
            text: String(g.document.body?.textContent ?? ""),
          };
        });
        assert(
          metrics.sw <= metrics.iw,
          `${file}: horizontal overflow ${metrics.sw} > ${metrics.iw}`,
        );
        assert(metrics.text.trim().length > 20, `${file}: blank rendered body`);
        for (const { label, re } of SECRET_PATTERNS) {
          const hit = re.exec(metrics.text);
          assert(!hit, `${file}: secret/private leak (${label}): "${hit?.[0]}"`);
        }
        assert(errors.length === 0, `${file}: runtime errors: ${errors.join(" | ")}`);

        const png = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
        const maxBytes = viewport === "mobile" ? MOBILE_BUDGET : DESKTOP_BUDGET;
        const targetBytes = viewport === "mobile" ? 42 * 1024 : 76 * 1024;
        const encoded = await encodeWebpWithinBudget(png, {
          width: vp.width,
          maxBytes,
          targetBytes,
        });
        await writeFile(join(outDir, file), encoded.buffer);
        runBytes += encoded.buffer.length;
        console.log(
          `  captured ${file.padEnd(42)} ${(encoded.buffer.length / 1024).toFixed(1).padStart(5)} KiB (q=${encoded.quality}, w=${encoded.width})`,
        );
      } finally {
        await ctx.close();
      }
    }

    if (devServer && activeTheme !== null) {
      await configureThemePlugin(devServer.baseUrl, devServer.demo.tokens.owner, null);
    }
    const allFiles = readdirSync(outDir).filter((f) => f.endsWith(".webp"));
    let dirTotal = 0;
    for (const f of allFiles) dirTotal += (await stat(join(outDir, f))).size;
    console.log(
      `\nCaptured ${plan.length} WebP files (${(runBytes / 1024).toFixed(1)} KiB); directory total: ${allFiles.length} files (${(dirTotal / (1024 * 1024)).toFixed(2)} MiB / 3.00 MiB budget).`,
    );
    assert(
      dirTotal <= TOTAL_BUDGET,
      `Total size ${dirTotal} bytes exceeds 3 MiB (${TOTAL_BUDGET})`,
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (onboardingServer) await onboardingServer.stop().catch(() => {});
    if (devServer) await devServer.stop().catch(() => {});
  }
}

await main();
