#!/usr/bin/env node
// @ts-check
// Real-browser verification for Live Trace Agent Thread & Viewport-Locked Steering Composer.
// Runs outside `packages/*/tests/**/*.test.ts` so `npm test` stays fast and Node-only.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

/**
 * @typedef {{
 *   innerWidth: number;
 *   innerHeight: number;
 *   localStorage: { setItem(k: string, v: string): void };
 *   getComputedStyle(el: unknown): { fontSize: string };
 *   document: {
 *     documentElement: { scrollWidth: number; scrollHeight: number };
 *     querySelector(sel: string): BrowserElement | null;
 *     querySelectorAll(sel: string): Iterable<BrowserElement>;
 *   };
 * }} BrowserGlobals
 * @typedef {{
 *   scrollHeight: number;
 *   clientHeight: number;
 *   scrollTop: number;
 *   textContent: string | null;
 *   classList: { contains(c: string): boolean };
 *   getAttribute(name: string): string | null;
 *   getBoundingClientRect(): { width: number; height: number };
 *   closest(sel: string): unknown;
 * }} BrowserElement
 */

/**
 * Resolves a local Chromium executable when `playwright-core`'s exact pinned revision is absent
 * (e.g. a slightly newer cached `chromium-*` build in `ms-playwright`).
 * @returns {string | undefined}
 */
function resolveChromiumExecutable() {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && existsSync(defaultExe)) return undefined;
  } catch {
    // Fall through to cache discovery.
  }
  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return undefined;
  const entries = readdirSync(cacheDir);
  const headlessDirs = entries
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort()
    .reverse();
  for (const dir of headlessDirs) {
    const candidates = [
      join(cacheDir, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      join(cacheDir, dir, "chrome-linux", "headless_shell"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const fullDirs = entries
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse();
  for (const dir of fullDirs) {
    const candidates = [
      join(cacheDir, dir, "chrome-linux64", "chrome"),
      join(cacheDir, dir, "chrome-linux", "chrome"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let url = "";
  let screenshotsDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      url = argv[++i] ?? "";
    } else if (arg === "--screenshots-dir" && argv[i + 1]) {
      screenshotsDir = argv[++i] ?? "";
    }
  }
  return { url: url.replace(/\/+$/, ""), screenshotsDir };
}

/** @returns {Promise<number>} */
function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/**
 * @param {string} baseUrl
 * @param {number} timeoutMs
 */
async function waitForReady(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/v1/dev/demo-tokens`);
      if (res.ok) {
        const data =
          /** @type {{ ownerLogin?: { username?: string; password?: string }; seedIds?: { runId?: string } }} */ (
            await res.json()
          );
        if (data?.ownerLogin?.username && data?.seedIds?.runId) {
          return {
            username: data.ownerLogin.username,
            password: data.ownerLogin.password ?? "",
            runId: data.seedIds.runId,
          };
        }
      }
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for dev portal at ${baseUrl}`);
}

/**
 * @param {boolean} cond
 * @param {string} msg
 */
function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string} label
 */
async function assertViewportFit(page, label) {
  const metrics = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    return {
      innerWidth: g.innerWidth,
      innerHeight: g.innerHeight,
      scrollWidth: g.document.documentElement.scrollWidth,
      scrollHeight: g.document.documentElement.scrollHeight,
    };
  });
  assert(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
  );
  assert(
    metrics.scrollHeight <= metrics.innerHeight,
    `${label}: outer page scroll detected (${metrics.scrollHeight}px > ${metrics.innerHeight}px)`,
  );
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string} label
 */
async function assertSinglePrimaryCta(page, label) {
  const primaries = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    const out = [];
    for (const el of g.document.querySelectorAll("button, a")) {
      const role = el.getAttribute("role");
      if (role === "switch" || role === "checkbox") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (el.classList.contains("bg-primary")) {
        out.push({
          text: (el.textContent ?? "").trim(),
          inComposer: Boolean(el.closest('[data-testid="steering-composer"]')),
        });
      }
    }
    return out;
  });
  assert(
    primaries.length === 1 && primaries[0]?.inComposer === true,
    `${label}: expected exactly 1 primary CTA inside SteeringComposer, found ${JSON.stringify(primaries)}`,
  );
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string} screenshotsDir
 * @param {string} name
 */
async function maybeScreenshot(page, screenshotsDir, name) {
  if (!screenshotsDir) return;
  await page.screenshot({ path: join(screenshotsDir, `${name}.png`), fullPage: false });
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = process.cwd();
if (!existsSync(resolve(repoRoot, "packages/ui/dist/index.html"))) {
  throw new Error("packages/ui/dist/index.html missing — run `npm run build:ui` first.");
}
if (args.screenshotsDir) {
  await mkdir(args.screenshotsDir, { recursive: true });
}

/** @type {import("node:child_process").ChildProcess | null} */
let portalProc = null;
let baseUrl = args.url;

if (!baseUrl) {
  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  portalProc = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "scripts/dev-portal.mjs",
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, THERMITE_HOST: "127.0.0.1", THERMITE_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  portalProc.stderr?.on("data", (chunk) => {
    const s = String(chunk).trim();
    if (s) process.stderr.write(`[dev:portal] ${s}\n`);
  });
}

/** @type {import("playwright-core").Browser | null} */
let browser = null;

try {
  const { username, password, runId } = await waitForReady(baseUrl);
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    env: {
      ...process.env,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || tmpdir(),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || tmpdir(),
    },
  });

  /**
   * @param {"light" | "dark"} theme
   * @param {{ width: number; height: number }} viewport
   */
  async function openRunContext(theme, viewport) {
    if (!browser) throw new Error("Browser not initialized");
    const context = await browser.newContext({
      viewport,
      colorScheme: theme,
    });
    const page = await context.newPage();
    /** @type {string[]} */
    const consoleErrors = [];
    /** @type {string[]} */
    const pageErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.addInitScript((mode) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      g.localStorage.setItem("thermite-theme", mode);
      g.localStorage.setItem("thermite.liveTrace.viewMode", "agent");
    }, theme);

    const loginRes = await context.request.post(`${baseUrl}/v1/auth/login`, {
      data: { username, password },
    });
    assert(loginRes.ok(), `Owner login failed (${theme} ${viewport.width}x${viewport.height})`);

    await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(runId)}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("tab", { name: "Live trace" }).first().waitFor({ state: "visible" });
    return { context, page, consoleErrors, pageErrors };
  }

  // -------------------------------------------------------------------------
  // 1. Desktop 1440x900 Light + Dark
  // -------------------------------------------------------------------------
  for (const theme of /** @type {const} */ (["light", "dark"])) {
    const label = `desktop-1440-${theme}`;
    const { context, page, consoleErrors, pageErrors } = await openRunContext(theme, {
      width: 1440,
      height: 900,
    });
    try {
      // Summary tab: KPI strip visible & 3-tab Inspector intact
      await page.getByLabel("Run summary metrics").waitFor({ state: "visible" });
      const summaryInspectorTabs = page.locator('[aria-label="Inspector views"] [role="tab"]');
      assert(
        (await summaryInspectorTabs.count()) === 3,
        `${label}: Summary Inspector should show 3 tabs`,
      );

      // Inspector Live trace tab is read-only (no composer inside Inspector)
      await page
        .locator('[aria-label="Inspector views"] [role="tab"]', { hasText: "Live trace" })
        .click();
      await page.locator('[aria-label="Inspector live trace"]').waitFor({ state: "visible" });
      assert(
        (await page
          .locator('[aria-label="Inspector live trace"] [data-testid="steering-composer"]')
          .count()) === 0,
        `${label}: Inspector Live trace tab must be read-only without SteeringComposer`,
      );

      // Switch main tab to Live trace
      await page
        .locator('[aria-label="Run views"] [role="tab"]', { hasText: "Live trace" })
        .click();
      await page.getByTestId("agent-thread-view").waitFor({ state: "visible" });
      await page.getByTestId("steering-composer").waitFor({ state: "visible" });

      // KPI strip hidden, 0 outer scroll, 0 overflow, single primary CTA
      assert(
        (await page.getByLabel("Run summary metrics").count()) === 0,
        `${label}: M.KpiStrip must be hidden on Live trace tab`,
      );
      await assertViewportFit(page, `${label}-agent`);
      await assertSinglePrimaryCta(page, `${label}-agent`);

      // Inspector deduplication on tab === "live": ONLY Diff tab shown (trace + steer hidden)
      const liveInspectorTabs = page.locator('[aria-label="Inspector views"] [role="tab"]');
      assert(
        (await liveInspectorTabs.count()) === 1,
        `${label}: Live trace Inspector must show only Diff tab (got ${await liveInspectorTabs.count()})`,
      );
      const onlyTabText = (await liveInspectorTabs.first().textContent()) ?? "";
      assert(
        onlyTabText.toLowerCase().includes("diff"),
        `${label}: Only visible Inspector tab on live must be Diff (got "${onlyTabText}")`,
      );

      // Agent view single-lane switcher: no "All" tab, syncs composer target on lane switch
      const laneTabs = page.locator('[data-testid="agent-lane-tabs"] [role="tab"]');
      const laneCount = await laneTabs.count();
      assert(laneCount >= 2, `${label}: expected >= 2 lane tabs in Agent view (got ${laneCount})`);
      const laneLabels = await laneTabs.allTextContents();
      assert(
        !laneLabels.some((t) => t.trim().toLowerCase() === "all"),
        `${label}: Agent view must not include an interleaved "All" tab`,
      );

      const targetSelect = page.getByTestId("composer-target");
      const secondLane = laneTabs.nth(1);
      const secondLaneId = (await secondLane.getAttribute("data-lane-id")) ?? "";
      await secondLane.click();
      assert(
        (await targetSelect.inputValue()) === secondLaneId,
        `${label}: switching Agent lane to "${secondLaneId}" should sync composer target (got "${await targetSelect.inputValue()}")`,
      );

      const firstLane = laneTabs.first();
      const firstLaneId = (await firstLane.getAttribute("data-lane-id")) ?? "";
      await firstLane.click();
      assert(
        (await targetSelect.inputValue()) === firstLaneId,
        `${label}: switching Agent lane to "${firstLaneId}" should sync composer target`,
      );

      // Override composer target to "All lanes"
      await targetSelect.selectOption("");
      assert(
        (await targetSelect.inputValue()) === "",
        `${label}: composer target should allow explicit "All lanes" override`,
      );

      await page.waitForTimeout(200);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-agent`);

      // Interactive steering + Keep as active rule auto-reset + Rules popover (run once on light)
      if (theme === "light") {
        const textarea = page.getByTestId("composer-textarea");
        const keepCheckbox = page.getByTestId("keep-as-rule");
        assert(
          (await keepCheckbox.getAttribute("data-state")) === "unchecked",
          `${label}: Keep as active rule must start unchecked (OFF)`,
        );

        // Shift+Enter inserts newline without sending
        await textarea.click();
        await textarea.type("Line one");
        await page.keyboard.press("Shift+Enter");
        await textarea.type("Line two");
        assert(
          (await textarea.inputValue()).includes("\n"),
          `${label}: Shift+Enter should insert newline`,
        );

        // Enter submits steer via terminal.input
        await page.keyboard.press("Enter");
        await page.getByTestId("delivery-badge").waitFor({ state: "visible" });
        const badgeText = ((await page.getByTestId("delivery-badge").textContent()) ?? "").trim();
        assert(
          badgeText === "Live" || badgeText === "Queued",
          `${label}: expected Live or Queued badge after Enter send, got "${badgeText}"`,
        );
        assert((await textarea.inputValue()) === "", `${label}: textarea should clear after send`);

        // Keep as active rule: check, send, verify Saved rule + auto-reset OFF + Rules popover dismiss
        await keepCheckbox.click();
        assert(
          (await keepCheckbox.getAttribute("data-state")) === "checked",
          `${label}: Keep as active rule should check when clicked`,
        );
        await textarea.fill("Avoid unaligned loads in inner tile loop");
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => {
            const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
            return g.document
              .querySelector('[data-testid="delivery-badge"]')
              ?.textContent?.includes("Saved rule");
          },
          undefined,
          { timeout: 10_000 },
        );
        assert(
          (await keepCheckbox.getAttribute("data-state")) === "unchecked",
          `${label}: Keep as active rule must auto-reset OFF after saving a rule`,
        );

        // Open topbar Rules popover and verify rule appears + 1-click dismiss works
        await page.getByTestId("topbar-rules-btn").click();
        await page.getByTestId("rules-popover").waitFor({ state: "visible" });
        const ruleItem = page.getByTestId("rules-popover-item").first();
        await ruleItem.waitFor({ state: "visible" });
        await page.waitForTimeout(200);
        await maybeScreenshot(page, args.screenshotsDir, `${label}-rules-popover`);
        await ruleItem.getByRole("button", { name: /Remove directive/i }).click();
        await page.waitForFunction(
          () => {
            const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
            return (
              Array.from(g.document.querySelectorAll('[data-testid="rules-popover-item"]'))
                .length === 0
            );
          },
          undefined,
          { timeout: 10_000 },
        );
        await page.keyboard.press("Escape");
        await page.getByTestId("rules-popover").waitFor({ state: "detached" });
      }

      // Switch to Events view
      await page
        .locator('[aria-label="Live trace view mode"] [role="radio"]', { hasText: "Events" })
        .click();
      await page.getByTestId("events-stream-view").waitFor({ state: "visible" });
      await page.getByTestId("steering-composer").waitFor({ state: "visible" });
      await assertViewportFit(page, `${label}-events`);
      await assertSinglePrimaryCta(page, `${label}-events`);

      const eventFilterBtns = page.locator('[data-testid="events-lane-filters"] button');
      const firstFilterText = ((await eventFilterBtns.first().textContent()) ?? "").trim();
      assert(firstFilterText === "All", `${label}: Events view must start with "All" filter pill`);
      await page.waitForTimeout(200);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-events`);

      // Verify initial bottom scroll & Jump to latest visibility on scroll-up if scrollable
      const scrollMetrics = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        const vp = g.document.querySelector('[aria-label="Chronological events stream"]');
        if (!vp) return null;
        return {
          scrollHeight: vp.scrollHeight,
          clientHeight: vp.clientHeight,
          scrollTop: vp.scrollTop,
        };
      });
      if (scrollMetrics && scrollMetrics.scrollHeight > scrollMetrics.clientHeight + 80) {
        const jumpBtn = page.getByTestId("jump-to-latest");
        assert(
          (await jumpBtn.getAttribute("data-active")) === "false",
          `${label}: Jump to latest must be hidden on initial bottom load`,
        );
        const vp = page.getByLabel("Chronological events stream");
        const vpBox = await vp.boundingBox();
        if (vpBox) {
          await page.mouse.move(vpBox.x + vpBox.width / 2, vpBox.y + vpBox.height / 2);
          await page.mouse.wheel(0, -900);
        }
        await page.waitForFunction(
          () => {
            const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
            return (
              g.document
                .querySelector('[data-testid="jump-to-latest"]')
                ?.getAttribute("data-active") === "true"
            );
          },
          undefined,
          { timeout: 5_000 },
        );
        const jumpRect = await jumpBtn.boundingBox();
        assert(
          Boolean(jumpRect && jumpRect.width >= 90 && jumpRect.height >= 26),
          `${label}: Jump to latest pill should be unclipped size="sm" (${JSON.stringify(jumpRect)})`,
        );
        await jumpBtn.click();
      }

      // Switch back to Summary: verify KPI strip & 3-tab Inspector restored
      await page.locator('[aria-label="Run views"] [role="tab"]', { hasText: "Summary" }).click();
      await page.getByLabel("Run summary metrics").waitFor({ state: "visible" });
      assert(
        (await page.locator('[aria-label="Inspector views"] [role="tab"]').count()) === 3,
        `${label}: Summary must restore all 3 Inspector tabs`,
      );

      assert(consoleErrors.length === 0, `${label}: console errors: ${consoleErrors.join(" | ")}`);
      assert(pageErrors.length === 0, `${label}: page errors: ${pageErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
  }

  // -------------------------------------------------------------------------
  // 2. Mobile 390x844 Light + Dark
  // -------------------------------------------------------------------------
  for (const theme of /** @type {const} */ (["light", "dark"])) {
    const label = `mobile-390-${theme}`;
    const { context, page, consoleErrors, pageErrors } = await openRunContext(theme, {
      width: 390,
      height: 844,
    });
    try {
      await page
        .locator('[aria-label="Run views"] [role="tab"]', { hasText: "Live trace" })
        .click();
      await page.getByTestId("agent-thread-view").waitFor({ state: "visible" });
      await page.getByTestId("steering-composer").waitFor({ state: "visible" });

      assert(
        (await page.getByLabel("Run summary metrics").count()) === 0,
        `${label}: M.KpiStrip must be hidden on mobile Live trace`,
      );
      await assertViewportFit(page, `${label}-agent`);
      await assertSinglePrimaryCta(page, `${label}-agent`);

      // Mobile composer textarea must be >= 16px (prevents iOS Safari auto-zoom)
      const mobileFontSize = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        const ta = g.document.querySelector('[data-testid="composer-textarea"]');
        return ta ? Number.parseFloat(g.getComputedStyle(ta).fontSize) : 0;
      });
      assert(
        mobileFontSize >= 16,
        `${label}: mobile composer font-size must be >= 16px (got ${mobileFontSize}px)`,
      );

      // Composer fits inside mobile viewport
      const composerBox = await page.getByTestId("steering-composer").boundingBox();
      assert(
        Boolean(composerBox && composerBox.y + composerBox.height <= 845),
        `${label}: SteeringComposer overflows mobile viewport (${JSON.stringify(composerBox)})`,
      );

      await page.waitForTimeout(200);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-agent`);

      // Switch to Events view on mobile
      await page
        .locator('[aria-label="Live trace view mode"] [role="radio"]', { hasText: "Events" })
        .click();
      await page.getByTestId("events-stream-view").waitFor({ state: "visible" });
      await assertViewportFit(page, `${label}-events`);
      await page.waitForTimeout(200);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-events`);

      assert(consoleErrors.length === 0, `${label}: console errors: ${consoleErrors.join(" | ")}`);
      assert(pageErrors.length === 0, `${label}: page errors: ${pageErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
  }

  console.log(
    "agent-thread.playwright: ok (1440x900 & 390x844 Light/Dark; Agent & Events views; lane sync; steering & rule auto-reset; deduplicated Inspector & Rules popover; 0 console/page errors; 0 overflow/outer scroll)",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (portalProc) {
    portalProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (!portalProc.killed) portalProc.kill("SIGKILL");
  }
}
