#!/usr/bin/env node
// @ts-check
// Real-browser verification for Live Trace Agent Thread & Viewport-Locked Steering Composer.
// Runs outside `packages/*/tests/**/*.test.ts` so `npm test` stays fast and Node-only.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

/**
 * @typedef {{
 *   innerWidth: number;
 *   innerHeight: number;
 *   localStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
 *   dispatchEvent(ev: Event): boolean;
 *   EventSource: {
 *     new (url: string, init?: { withCredentials?: boolean }): BrowserEventSource;
 *     prototype: unknown;
 *     readonly CONNECTING: number;
 *     readonly OPEN: number;
 *     readonly CLOSED: number;
 *   };
 *   __thermiteLiveES?: BrowserEventSource[];
 *   __emitTestLive?: (frame: Record<string, unknown>) => number;
 *   getComputedStyle(el: unknown): {
 *     fontSize: string;
 *     borderLeftWidth: string;
 *     borderTopWidth: string;
 *     borderRightWidth: string;
 *     borderBottomWidth: string;
 *     borderLeftColor: string;
 *     borderTopColor: string;
 *     boxShadow: string;
 *     getPropertyValue(prop: string): string;
 *   };
 *   document: {
 *     documentElement: {
 *       scrollWidth: number;
 *       scrollHeight: number;
 *       classList: { contains(c: string): boolean };
 *       getAttribute(name: string): string | null;
 *       setAttribute(name: string, val: string): void;
 *     };
 *     querySelector(sel: string): BrowserElement | null;
 *     querySelectorAll(sel: string): Iterable<BrowserElement>;
 *   };
 * }} BrowserGlobals
 * @typedef {{
 *   readyState: number;
 *   dispatchEvent(ev: Event): boolean;
 * }} BrowserEventSource
 * @typedef {{
 *   scrollHeight: number;
 *   clientHeight: number;
 *   scrollTop: number;
 *   textContent: string | null;
 *   classList: { contains(c: string): boolean };
 *   getAttribute(name: string): string | null;
 *   getBoundingClientRect(): { width: number; height: number };
 *   closest(sel: string): unknown;
 *   querySelector(sel: string): BrowserElement | null;
 *   querySelectorAll(sel: string): Iterable<BrowserElement>;
 *   children: Iterable<BrowserElement>;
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
 * @param {string} label
 */
async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    return {
      innerWidth: g.innerWidth,
      scrollWidth: g.document.documentElement.scrollWidth,
    };
  });
  assert(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
  );
}

/**
 * Verifies M.NeedCard renders with uniform 1px hairline border and zero thick/colored left stripe.
 * @param {import("playwright-core").Page} page
 * @param {string} label
 */
async function assertNeedCardsClean(page, label) {
  await page.locator('[data-slot="need-card"]').first().waitFor({ state: "visible" });
  const cards = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    const out = [];
    for (const el of g.document.querySelectorAll('[data-slot="need-card"]')) {
      const cs = g.getComputedStyle(el);
      out.push({
        leftW: cs.borderLeftWidth,
        topW: cs.borderTopWidth,
        rightW: cs.borderRightWidth,
        bottomW: cs.borderBottomWidth,
        leftC: cs.borderLeftColor,
        topC: cs.borderTopColor,
        shadow: cs.boxShadow,
      });
    }
    return out;
  });
  assert(cards.length >= 1, `${label}: expected at least 1 M.NeedCard`);
  for (const [idx, c] of cards.entries()) {
    assert(
      c.leftW === "1px" && c.topW === "1px" && c.rightW === "1px" && c.bottomW === "1px",
      `${label}: NeedCard[${idx}] must have uniform 1px border (got ${JSON.stringify(c)})`,
    );
    assert(
      c.leftC === c.topC,
      `${label}: NeedCard[${idx}] must not have a distinct colored left stripe (${c.leftC} !== ${c.topC})`,
    );
    assert(
      c.shadow === "none",
      `${label}: NeedCard[${idx}] must not use inset left shadow (got "${c.shadow}")`,
    );
  }
}

/**
 * Verifies Agent-view scroll stability under >40px streaming bursts + forced syncSidebar() re-render,
 * scrolled-up (-200px) stability across 10 live deltas + syncSidebar(), monotonic rendered timestamps,
 * and flat expandable milestone rows.
 * @param {import("playwright-core").Page} page
 * @param {string} runId
 * @param {string} label
 * @param {number} seqBase
 */
async function assertAgentStreamBehavior(page, runId, label, seqBase) {
  let seq = seqBase;
  let now = Date.now() + 1_000;
  const nextAt = () => {
    now += 1_000;
    return now;
  };
  const sessionId = `sess-pw-${seqBase}`;
  const agentSubject = `t.run.${runId}.live.agent.lane-1`;
  const needSubject = `t.run.${runId}.live.need`;

  /** @param {Record<string, unknown>} frame */
  const emitLive = async (frame) => {
    const delivered = await page.evaluate((payload) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      return g.__emitTestLive ? g.__emitTestLive(payload) : 0;
    }, frame);
    assert(delivered >= 1, `${label}: expected active EventSource for live SSE injection`);
  };

  const triggerSidebarRefresh = async () => {
    const runsListPromise = page
      .waitForResponse(
        (res) => res.url().includes("/v1/runs") && res.request().method() === "GET",
        { timeout: 5_000 },
      )
      .catch(() => null);
    await page.evaluate(() => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      g.dispatchEvent(new Event("thermite:runs-changed"));
    });
    await runsListPromise;
    await page.waitForTimeout(80);
  };

  const readViewport = () =>
    page.evaluate(() => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      const vp = g.document.querySelector('[aria-label="lane-1 agent stream"]');
      const btn = g.document.querySelector('[data-testid="jump-to-latest"]');
      if (!vp) return null;
      return {
        scrollHeight: vp.scrollHeight,
        clientHeight: vp.clientHeight,
        scrollTop: vp.scrollTop,
        jumpActive: btn?.getAttribute("data-active") ?? null,
      };
    });

  // Wait for SSE connected so live EventSource is active.
  await page.waitForFunction(
    () => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      return Boolean(g.__thermiteLiveES?.some((es) => es.readyState === 1));
    },
    undefined,
    { timeout: 10_000 },
  );

  // 1. Hands-off bottom pinning across >40px streaming bursts + mid-turn milestone + syncSidebar()
  const beforeBurst = await readViewport();
  assert(Boolean(beforeBurst), `${label}: lane-1 agent stream viewport missing`);
  const beforeBurstHeight = beforeBurst?.scrollHeight ?? 0;

  await emitLive({
    seq: ++seq,
    subject: agentSubject,
    at: nextAt(),
    data: {
      type: "text_delta",
      sessionId,
      laneId: "lane-1",
      role: "worker",
      delta: [
        "Analyzing cache blocking behavior across L1d and L2 tile dimensions.",
        "",
        "Measured inner micro-kernel loop latency across 64x64 and 32x32 tiles with aligned buffers.",
        "",
        "Preparing candidate patch with unrolled accumulator registers for the hot k-loop.",
      ].join("\n"),
    },
  });
  await page.waitForTimeout(80);

  // Mid-turn broadcast milestone (tests B1 continuation split + B2 domain formatting + flat TraceItem)
  await emitLive({
    seq: ++seq,
    subject: needSubject,
    at: nextAt(),
    data: {
      type: "need.resolved",
      runId,
      needId: `need_pw_${seqBase}`,
      resolution: "dismiss",
      note: "Playwright mid-turn dismiss verification",
    },
  });
  await page.waitForTimeout(80);

  // Post-milestone continuation (>40px burst + provider_wait notice) must render BELOW need.resolved
  await emitLive({
    seq: ++seq,
    subject: agentSubject,
    at: nextAt(),
    data: {
      type: "text_delta",
      sessionId,
      laneId: "lane-1",
      role: "worker",
      delta: [
        "Continuation segment after mid-turn milestone resolution.",
        "",
        "Validating numerical accuracy across odd matrix dimensions and edge remainder tails.",
        "",
        "Benchmarking throughput delta against champion commit before submission.",
      ].join("\n"),
    },
  });
  await emitLive({
    seq: ++seq,
    subject: agentSubject,
    at: nextAt(),
    data: {
      type: "provider_wait",
      sessionId,
      laneId: "lane-1",
      role: "worker",
      reason: "stream_retry",
    },
  });
  await page.waitForTimeout(150);

  // Force App.tsx syncSidebar() re-render while hands-off at bottom
  await triggerSidebarRefresh();

  const afterBurst = await readViewport();
  assert(Boolean(afterBurst), `${label}: viewport missing after burst`);
  if (afterBurst) {
    assert(
      afterBurst.scrollHeight - beforeBurstHeight > 40,
      `${label}: expected >40px streaming burst growth (grew ${afterBurst.scrollHeight - beforeBurstHeight}px)`,
    );
    assert(
      afterBurst.scrollTop > 0,
      `${label}: hands-off pinned Agent view jumped to scrollTop=0 (got ${afterBurst.scrollTop})`,
    );
    const distFromBottom = afterBurst.scrollHeight - afterBurst.scrollTop - afterBurst.clientHeight;
    assert(
      distFromBottom <= 32,
      `${label}: hands-off Agent view lost bottom pin (distFromBottom=${distFromBottom}px)`,
    );
    assert(
      afterBurst.jumpActive === "false",
      `${label}: Jump to latest must stay hidden while hands-off pinned (got data-active="${afterBurst.jumpActive}")`,
    );
  }

  // 2. Scrolled-up (-200px from bottom) stays within +-2px across 10 live deltas + syncSidebar()
  const vpLoc = page.getByLabel("lane-1 agent stream");
  const vpBox = await vpLoc.boundingBox();
  assert(Boolean(vpBox), `${label}: lane-1 viewport bounding box missing`);
  if (vpBox) {
    await page.mouse.move(vpBox.x + vpBox.width / 2, vpBox.y + vpBox.height / 2);
    await page.mouse.wheel(0, -200);
  }
  await page.waitForFunction(
    () => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      const vp = g.document.querySelector('[aria-label="lane-1 agent stream"]');
      const btn = g.document.querySelector('[data-testid="jump-to-latest"]');
      return Boolean(
        vp &&
          vp.scrollTop > 20 &&
          vp.scrollHeight - vp.scrollTop - vp.clientHeight >= 100 &&
          btn?.getAttribute("data-active") === "true",
      );
    },
    undefined,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(80);

  const pinnedBeforeDeltas = await readViewport();
  assert(Boolean(pinnedBeforeDeltas), `${label}: viewport missing after scroll-up`);
  const readOffset = pinnedBeforeDeltas?.scrollTop ?? 0;
  const heightBeforeDeltas = pinnedBeforeDeltas?.scrollHeight ?? 0;
  assert(readOffset > 20, `${label}: expected scrolled-up read offset > 20px (got ${readOffset})`);

  for (let i = 1; i <= 10; i += 1) {
    await emitLive({
      seq: ++seq,
      subject: agentSubject,
      at: nextAt(),
      data: {
        type: "text_delta",
        sessionId,
        laneId: "lane-1",
        role: "worker",
        delta: `\n\nStreaming delta #${i}: measuring tile throughput and cache miss ratio.`,
      },
    });
    if (i === 5) await triggerSidebarRefresh();
    else await page.waitForTimeout(35);
  }
  await triggerSidebarRefresh();
  await page.waitForTimeout(120);

  const afterDeltas = await readViewport();
  assert(Boolean(afterDeltas), `${label}: viewport missing after 10 live deltas`);
  if (afterDeltas) {
    assert(
      afterDeltas.scrollHeight > heightBeforeDeltas + 40,
      `${label}: expected 10 live deltas to grow content height (${heightBeforeDeltas} -> ${afterDeltas.scrollHeight})`,
    );
    assert(
      afterDeltas.scrollTop > 0,
      `${label}: scrolled-up Agent view snapped to scrollTop=0 during live deltas / syncSidebar()`,
    );
    const drift = Math.abs(afterDeltas.scrollTop - readOffset);
    assert(
      drift <= 2,
      `${label}: scrolled-up Agent view drifted by ${drift.toFixed(1)}px (before=${readOffset}, after=${afterDeltas.scrollTop})`,
    );
    assert(
      afterDeltas.jumpActive === "true",
      `${label}: Jump to latest must remain data-active="true" while scrolled up (got "${afterDeltas.jumpActive}")`,
    );
  }

  // Finish the injected turn and click Jump to latest to return cleanly to bottom
  await emitLive({
    seq: ++seq,
    subject: agentSubject,
    at: nextAt(),
    data: { type: "turn_end", sessionId, laneId: "lane-1", role: "worker", stopReason: "end_turn" },
  });
  await page.getByTestId("jump-to-latest").click();
  await page.waitForFunction(
    () => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      return (
        g.document.querySelector('[data-testid="jump-to-latest"]')?.getAttribute("data-active") ===
        "false"
      );
    },
    undefined,
    { timeout: 5_000 },
  );

  // 3. Monotonic rendered Agent-view timestamps + mid-turn ordering + zero raw need.resolved duplicate
  const threadAudit = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    const content = g.document.querySelector(
      '[data-testid="agent-thread-view"] [data-slot="message-scroller-content"]',
    );
    if (!content) return null;
    /** @type {Array<{ id: string; kind: string; clock: string; text: string; borderLeftWidth: string }>} */
    const items = [];
    const clockRe = /^\d{2}:\d{2}:\d{2}$/;
    for (const child of content.children) {
      const id = child.getAttribute("data-message-id");
      if (!id) continue;
      const turnKind = child.getAttribute("data-turn-kind");
      const slot = child.getAttribute("data-slot");
      const kind = turnKind ?? (slot === "trace-item" ? "milestone" : "unknown");
      const scope = (kind === "agent" ? child.querySelector("header") : null) ?? child;
      let clock = "";
      for (const sp of scope.querySelectorAll("span")) {
        const txt = (sp.textContent ?? "").trim();
        if (clockRe.test(txt)) {
          clock = txt;
          break;
        }
      }
      items.push({
        id,
        kind,
        clock,
        text: (child.textContent ?? "").trim(),
        borderLeftWidth: g.getComputedStyle(child).borderLeftWidth,
      });
    }
    return items;
  });
  assert(
    Boolean(threadAudit && threadAudit.length >= 4),
    `${label}: expected >=4 direct [data-message-id] Agent turns`,
  );
  if (threadAudit) {
    /** @param {string} hhmmss */
    const toSec = (hhmmss) => {
      const [h = 0, m = 0, s = 0] = hhmmss.split(":").map((n) => Number.parseInt(n, 10));
      return h * 3600 + m * 60 + s;
    };
    let prevSec = -1;
    let prevClock = "";
    let needResolvedIdx = -1;
    let providerWaitIdx = -1;
    for (const [idx, item] of threadAudit.entries()) {
      assert(item.clock.length === 8, `${label}: turn[${idx}] (${item.id}) missing HH:MM:SS clock`);
      const sec = toSec(item.clock);
      // Allow a 24h midnight wraparound (e.g. 23:59:59 -> 00:00:01) while rejecting backwards jumps.
      if (prevSec >= 0) {
        const backwards = sec < prevSec && prevSec - sec < 43_200;
        assert(
          !backwards,
          `${label}: non-monotonic Agent timestamps at index ${idx} (${prevClock} -> ${item.clock})`,
        );
      }
      prevSec = sec;
      prevClock = item.clock;
      if (item.kind === "milestone") {
        assert(
          item.borderLeftWidth === "0px",
          `${label}: milestone row "${item.id}" must render flat with borderLeftWidth === "0px" (got "${item.borderLeftWidth}")`,
        );
        assert(
          !item.text.includes("need.resolved (need)"),
          `${label}: duplicate raw "need.resolved (need)" leaked into Agent view`,
        );
      }
      if (item.text.includes("Playwright mid-turn dismiss verification")) needResolvedIdx = idx;
      if (item.text.includes("Waiting on provider (stream_retry)")) providerWaitIdx = idx;
    }
    assert(
      needResolvedIdx >= 0 && providerWaitIdx > needResolvedIdx,
      `${label}: expected provider_wait continuation (${providerWaitIdx}) strictly after mid-turn need.resolved (${needResolvedIdx})`,
    );
  }

  // 4. Flat milestone row expands monospace payload details (<pre>) on click
  const milestoneRow = page
    .locator(
      '[data-testid="agent-thread-view"] [data-testid="milestone-row"]:has(button[aria-expanded])',
    )
    .last();
  const expandBtn = milestoneRow.locator("button[aria-expanded]");
  await expandBtn.waitFor({ state: "visible" });
  assert(
    (await expandBtn.getAttribute("aria-expanded")) === "false",
    `${label}: milestone row should start collapsed`,
  );
  await expandBtn.click();
  assert(
    (await expandBtn.getAttribute("aria-expanded")) === "true",
    `${label}: clicking milestone row must expand aria-expanded="true"`,
  );
  const preText = ((await milestoneRow.locator("pre").textContent()) ?? "").trim();
  assert(
    preText.length > 0,
    `${label}: expanded milestone row must reveal non-empty monospace <pre> payload`,
  );
  await expandBtn.click();
  assert(
    (await expandBtn.getAttribute("aria-expanded")) === "false",
    `${label}: clicking expanded milestone row must collapse aria-expanded="false"`,
  );
}

/**
 * Verifies sidebar omits Light/Dark theme toggle, HomeView & RunView NeedCard render cleanly,
 * #/setup/theme routes to Setup > Appearance, #/setup/appearance switches color mode, and
 * #/profile shows link-only Manage appearance without duplicate Color mode control.
 * @param {import("playwright-core").Page} page
 * @param {string} baseUrl
 * @param {string} label
 * @param {"light" | "dark"} initialMode
 * @param {boolean} isMobile
 */
async function assertChromeAndAppearance(page, baseUrl, label, initialMode, isMobile) {
  // 1. Sidebar omits Light theme / Dark theme (desktop sidebar or mobile slide-over drawer)
  if (isMobile) {
    await page.locator('[data-sidebar="trigger"]').click();
    const drawer = page.locator('[data-sidebar="sidebar"][data-mobile="true"]');
    await drawer.waitFor({ state: "visible" });
    const drawerText = (await drawer.textContent()) ?? "";
    assert(
      !/Light theme|Dark theme/i.test(drawerText),
      `${label}: mobile sidebar drawer must omit Light/Dark theme toggle`,
    );
    assert(drawerText.includes("Setup"), `${label}: mobile sidebar drawer missing Setup link`);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
  } else {
    const sidebarText = (await page.locator('[data-sidebar="sidebar"]').textContent()) ?? "";
    assert(
      !/Light theme|Dark theme/i.test(sidebarText),
      `${label}: desktop sidebar must omit Light/Dark theme toggle`,
    );
  }

  // 2. HomeView NeedCard uniform 1px hairline + 0px horizontal overflow
  await page.goto(`${baseUrl}/#/home`, { waitUntil: "domcontentloaded" });
  await assertNeedCardsClean(page, `${label}-home`);
  await assertNoHorizontalOverflow(page, `${label}-home`);

  // 3. #/setup/theme deep-link alias routes to Setup > Appearance
  await page.goto(`${baseUrl}/#/setup/theme`, { waitUntil: "domcontentloaded" });
  const colorModeGroup = page.locator('[aria-label="Color mode"]');
  await colorModeGroup.waitFor({ state: "visible" });
  await assertNoHorizontalOverflow(page, `${label}-setup-theme`);

  // 4. #/setup/appearance switches color mode cleanly
  await page.goto(`${baseUrl}/#/setup/appearance`, { waitUntil: "domcontentloaded" });
  await colorModeGroup.waitFor({ state: "visible" });
  const targetMode = initialMode === "dark" ? "light" : "dark";
  const targetLabel = targetMode === "dark" ? "Dark" : "Light";
  const initialLabel = initialMode === "dark" ? "Dark" : "Light";
  await colorModeGroup.locator('[role="radio"]', { hasText: targetLabel }).click();
  await page.waitForFunction(
    (expected) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      return (
        g.localStorage.getItem("thermite-theme") === expected &&
        g.document.documentElement.classList.contains("dark") === (expected === "dark")
      );
    },
    targetMode,
    { timeout: 5_000 },
  );
  // Restore initial color mode
  await colorModeGroup.locator('[role="radio"]', { hasText: initialLabel }).click();
  await page.waitForFunction(
    (expected) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      return (
        g.localStorage.getItem("thermite-theme") === expected &&
        g.document.documentElement.classList.contains("dark") === (expected === "dark")
      );
    },
    initialMode,
    { timeout: 5_000 },
  );
  await assertNoHorizontalOverflow(page, `${label}-setup-appearance`);

  // 5. #/profile shows link-only Manage appearance (no duplicate Color mode segmented control)
  await page.goto(`${baseUrl}/#/profile`, { waitUntil: "domcontentloaded" });
  const manageLink = page.locator('a[href="#/setup/appearance"]', { hasText: "Manage appearance" });
  await manageLink.waitFor({ state: "visible" });
  const linkText = ((await manageLink.textContent()) ?? "").trim();
  assert(
    linkText === "Manage appearance",
    `${label}: Profile link should read "Manage appearance" without trailing arrow (got "${linkText}")`,
  );
  assert(
    (await page.locator('[aria-label="Color mode"]').count()) === 0,
    `${label}: ProfileView must not duplicate the Color mode segmented control`,
  );
  await assertNoHorizontalOverflow(page, `${label}-profile`);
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

const draculaThemePath = resolve(repoRoot, "plugins/theme-dracula/theme.css");
if (!existsSync(draculaThemePath)) {
  throw new Error("plugins/theme-dracula/theme.css missing.");
}
const draculaThemeCss = readFileSync(draculaThemePath, "utf8");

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
   * @param {"light" | "dark"} colorScheme
   * @param {{ width: number; height: number }} viewport
   * @param {string | null} [expectedPluginTheme]
   */
  async function openRunContext(colorScheme, viewport, expectedPluginTheme = null) {
    if (!browser) throw new Error("Browser not initialized");
    const context = await browser.newContext({
      viewport,
      colorScheme,
    });
    const page = await context.newPage();
    /** @type {string[]} */
    const consoleErrors = [];
    /** @type {string[]} */
    const pageErrors = [];
    /** @type {string[]} */
    const httpErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    await page.addInitScript((mode) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      g.localStorage.setItem("thermite-theme", mode);
      g.localStorage.setItem("thermite.liveTrace.viewMode", "agent");
      const NativeES = g.EventSource;
      /** @type {BrowserEventSource[]} */
      const tracked = [];
      g.__thermiteLiveES = tracked;
      g.__emitTestLive = (frame) => {
        const data = JSON.stringify(frame);
        let delivered = 0;
        for (const es of tracked) {
          if (es.readyState !== 2) {
            es.dispatchEvent(new MessageEvent("live", { data }));
            delivered += 1;
          }
        }
        return delivered;
      };
      const PatchedES = /** @type {BrowserGlobals["EventSource"]} */ (
        /** @type {unknown} */ (
          function ThermiteTestEventSource(
            /** @type {string} */ url,
            /** @type {{ withCredentials?: boolean } | undefined} */ init,
          ) {
            const es = new NativeES(url, init);
            if (typeof url === "string" && /\/v1\/runs\/[^/]+\/live/.test(url)) {
              tracked.push(es);
            }
            return es;
          }
        )
      );
      PatchedES.prototype = NativeES.prototype;
      Object.defineProperties(PatchedES, {
        CONNECTING: { value: NativeES.CONNECTING },
        OPEN: { value: NativeES.OPEN },
        CLOSED: { value: NativeES.CLOSED },
      });
      g.EventSource = PatchedES;
    }, colorScheme);

    const loginRes = await context.request.post(`${baseUrl}/v1/auth/login`, {
      data: { username, password },
    });
    assert(
      loginRes.ok(),
      `Owner login failed (${colorScheme} ${viewport.width}x${viewport.height})`,
    );

    await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(runId)}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("tab", { name: "Live trace" }).first().waitFor({ state: "visible" });
    if (expectedPluginTheme === "theme-dracula") {
      await page.addStyleTag({ content: draculaThemeCss });
      await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        g.document.documentElement.setAttribute("data-theme", "theme-dracula");
      });
      const draculaBg = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        return g
          .getComputedStyle(g.document.documentElement)
          .getPropertyValue("--background")
          .trim()
          .toLowerCase();
      });
      assert(
        draculaBg === "#282a36",
        `Expected theme-dracula --background "#282a36" (got "${draculaBg}")`,
      );
    }
    return { context, page, consoleErrors, pageErrors, httpErrors };
  }

  /** @type {readonly { key: string; colorScheme: "light" | "dark"; pluginTheme: string | null }[]} */
  const themes = [
    { key: "light", colorScheme: "light", pluginTheme: null },
    { key: "dark", colorScheme: "dark", pluginTheme: null },
    { key: "dracula", colorScheme: "dark", pluginTheme: "theme-dracula" },
  ];
  let seqCursor = 10_000;

  // -------------------------------------------------------------------------
  // 1. Desktop 1440x900 Light + Dark + theme-dracula
  // -------------------------------------------------------------------------
  for (const t of themes) {
    const label = `desktop-1440-${t.key}`;
    const { context, page, consoleErrors, pageErrors, httpErrors } = await openRunContext(
      t.colorScheme,
      { width: 1440, height: 900 },
      t.pluginTheme,
    );
    try {
      // Summary tab: KPI strip visible, RunView M.NeedCard uniform 1px hairline & 3-tab Inspector intact
      await page.getByLabel("Run summary metrics").waitFor({ state: "visible" });
      await assertNeedCardsClean(page, `${label}-run-summary`);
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
        !laneLabels.some((x) => x.trim().toLowerCase() === "all"),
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

      // Stream scroll stability (>40px bursts + syncSidebar, -200px 10-delta stability),
      // monotonic timestamps, and flat expandable milestone rows
      await assertAgentStreamBehavior(page, runId, label, seqCursor);
      seqCursor += 100;

      await page.waitForTimeout(200);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-agent`);

      // Interactive steering + Keep as active rule auto-reset + Rules popover (run once on light)
      if (t.key === "light") {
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

      // Sidebar omits Light/Dark toggle; HomeView NeedCard; Setup > Appearance; Profile link-only
      await assertChromeAndAppearance(page, baseUrl, label, t.colorScheme, false);

      assert(consoleErrors.length === 0, `${label}: console errors: ${consoleErrors.join(" | ")}`);
      assert(pageErrors.length === 0, `${label}: page errors: ${pageErrors.join(" | ")}`);
      assert(httpErrors.length === 0, `${label}: HTTP errors: ${httpErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
  }

  // -------------------------------------------------------------------------
  // 2. Mobile 390x844 Light + Dark + theme-dracula
  // -------------------------------------------------------------------------
  for (const t of themes) {
    const label = `mobile-390-${t.key}`;
    const { context, page, consoleErrors, pageErrors, httpErrors } = await openRunContext(
      t.colorScheme,
      { width: 390, height: 844 },
      t.pluginTheme,
    );
    try {
      await assertNeedCardsClean(page, `${label}-run-summary`);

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

      // Stream scroll stability, monotonic timestamps, and flat expandable milestone rows on mobile
      await assertAgentStreamBehavior(page, runId, label, seqCursor);
      seqCursor += 100;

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

      // Mobile drawer omits Light/Dark toggle; HomeView NeedCard; Setup > Appearance; Profile link-only
      await assertChromeAndAppearance(page, baseUrl, label, t.colorScheme, true);

      assert(consoleErrors.length === 0, `${label}: console errors: ${consoleErrors.join(" | ")}`);
      assert(pageErrors.length === 0, `${label}: page errors: ${pageErrors.join(" | ")}`);
      assert(httpErrors.length === 0, `${label}: HTTP errors: ${httpErrors.join(" | ")}`);
    } finally {
      await context.close();
    }
  }

  console.log(
    "agent-thread.playwright: ok (1440x900 & 390x844 Light/Dark/Dracula; Agent scroll pinning & -200px stability across bursts/syncSidebar; monotonic timestamps & flat expandable milestones; Home/Run NeedCard; sidebar/Setup Appearance/Profile; 0 console/page/HTTP errors; 0 overflow)",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (portalProc) {
    portalProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (!portalProc.killed) portalProc.kill("SIGKILL");
  }
}
