#!/usr/bin/env node
// @ts-check
// Real headless Playwright Chromium verification for Campaign-Customizable Run Home.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import { bootstrapOwner, createControlServer, createMatmulSampleBareRepo } from "@thermite/control";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { chromium } from "playwright-core";

/** @param {boolean} c @param {string} m */
const assert = (c, m) => {
  if (!c) throw new Error(`Assertion failed: ${m}`);
};

function resolveChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {}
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

/** @returns {Promise<import("@thermite/core/plugin").PluginSql & { end(): Promise<void> }>} */
async function createPgSql() {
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
  sql.end = () => db.close();
  return sql;
}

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

const repoRoot = process.cwd();
assert(
  existsSync(resolve(repoRoot, "packages/ui/dist/index.html")),
  "packages/ui/dist/index.html missing — run `npm run build:ui` first.",
);
const tempDir = await mkdtemp(join(tmpdir(), "thermite-crh-pw-"));
const sql = await createPgSql();
const sampleRepo = await createMatmulSampleBareRepo(join(tempDir, "repos"), "crh-demo");
const commitRef = sampleRepo.initialCommit;

/** @type {import("@thermite/core/api").DoorExecutor | null} */
let doorRef = null;
const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  callAction: (n, i, g) => {
    if (!doorRef) throw new Error("door not ready");
    return doorRef.execute(n, i, { principalId: "plugin:pw", grant: g, nowMs: Date.now() });
  },
  registerPluginActions: (p, b) => doorRef?.registerPluginActions(p, b),
  unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
});

const draculaCss = await readFile(resolve(repoRoot, "plugins/theme-dracula/theme.css"), "utf8");
await pluginHost.load({
  manifest: {
    name: "theme-dracula",
    version: "1.0.0",
    description: "Dracula theme",
    extensions: { "com.usethermite": { minThermite: "1.0.0", css: "./theme.css" } },
  },
  setup: (t) => {
    t.route(
      "GET",
      "/theme.css",
      () => ({ status: 200, headers: { "content-type": "text/css" }, body: draculaCss }),
      { auth: "public" },
    );
  },
});

const paretoJs = `const rt=window.__THERMITE_PLUGIN_RUNTIME__;const h=rt.React.createElement;
function ParetoView(){if(localStorage.getItem("pw_crash_pareto")==="1")throw new Error("pareto-crash");
return h("div",{"data-testid":"custom-pareto-ui",className:"rounded-md border bg-card p-4 text-sm font-semibold text-foreground"},"Pareto Custom UI (run.summary.main)");}
rt.registerSlot({id:"pareto:summary",pluginName:"pareto-frontier",slot:"run.summary.main",campaignMode:"pareto_frontier",order:100,render:()=>h(ParetoView)});`;

const loadPareto = () =>
  pluginHost.load({
    manifest: {
      name: "pareto-frontier",
      version: "0.4.0",
      description: "Pareto plugin",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0",
          uiEntry: "/v1/plugins/pareto-frontier/ui.js",
          uiSlots: ["run.summary.main"],
        },
      },
    },
    setup: (t) => {
      t.registerCampaign({
        id: "pareto-frontier",
        version: "0.4.0",
        mode: "pareto_frontier",
        label: "Pareto Frontier",
        summarizeRun: () => ({
          summary: "5 Pareto-optimal candidates",
          metrics: { Hypervolume: "0.842", Latency: "9.2 ms" },
          items: [
            { id: "acc", label: "Top-1 Accuracy", state: "met", value: "94.6%", target: ">= 92%" },
          ],
        }),
      });
      t.route(
        "GET",
        "/ui.js",
        () => ({
          status: 200,
          headers: { "content-type": "application/javascript" },
          body: paretoJs,
        }),
        { auth: "public" },
      );
    },
  });
await loadPareto();

await pluginHost.load({
  manifest: {
    name: "zero-js-plugin",
    version: "0.1.0",
    description: "Zero-JS campaign",
    extensions: { "com.usethermite": { minThermite: "1.0.0" } },
  },
  setup: (t) => {
    t.registerCampaign({
      id: "zero-js-plugin",
      version: "0.1.0",
      mode: "zero_js_mode",
      label: "Zero-JS Mode",
      summarizeRun: () => ({
        summary: "Zero-JS domain summary",
        metrics: { Coverage: "94%" },
        items: [{ id: "z1", label: "Zero-JS constraint", state: "met", value: "94%" }],
      }),
    });
  },
});

const ctl = await createControlServer({
  sql,
  bus: noopBus,
  pluginHost,
  host: "127.0.0.1",
  port: 0,
  reposDir: join(tempDir, "repos"),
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

/** @type {import("playwright-core").Browser | null} */
let browser = null;
try {
  const creds = { username: "owner", password: "thermite-pw-password" };
  await bootstrapOwner(sql, creds.username, creds.password);
  const auth = {
    principalId: "owner:owner",
    grant: createGrantFromProfile({
      id: "gr-pw",
      label: "pw",
      profile: "owner",
      grantedBy: "owner",
    }),
    nowMs: Date.now(),
  };
  const actor = /** @type {const} */ ({
    principalId: "owner:owner",
    principalKind: "owner_session",
  });
  await ctl.door.execute(
    "settings.update",
    { patch: { onboarding: { step: 3, completed: true } } },
    auth,
  );
  if (ctl.providerStore) {
    const pv = await ctl.providerStore.connectProvider({
      id: "prv_pw",
      kind: "ollama",
      name: "Local Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "qwen2.5-coder:7b", modelIds: ["qwen2.5-coder:7b"] },
      enabled: true,
    });
    await ctl.providerStore.setWorkspaceDefaultProviderId(pv.id);
  }

  /** @param {string} name @param {string} yaml */
  const startRun = async (name, yaml) => {
    const c = await ctl.door.execute("campaigns.create", { name, yaml }, auth);
    const r = await ctl.door.execute("runs.start", { campaignId: c.campaignId, live: false }, auth);
    return { campaignId: c.campaignId, runId: r.runId };
  };

  // 1. Paused-on-error Goal run (5 goals, no review panel)
  const g5 = await startRun(
    "goal-paused",
    `name: goal-paused\nmode: goal\ndevice: cpu\nobjective: Pass all 5 parser goals.\ngoals:\n  - { id: unit-tests, run: "cargo test" }\n  - { id: throughput, run: "bench/parse.sh", metric: mb_s, op: ">=", value: 400 }\n  - { id: wasm-size, run: "scripts/size.sh", metric: kib, op: "<=", value: 128 }\n  - { id: utf8-fuzz, run: "cargo test fuzz" }\n  - { id: bench-smoke, run: "bench/smoke.sh" }\n`,
  );
  await ctl.record.dispatch({
    type: "need.opened",
    runId: g5.runId,
    needId: "need_err_1",
    kind: "custom",
    scope: {},
    summary: "Trial loop paused after 3 errors: Model turn failed: HostStreamFailed",
  });
  await ctl.record.dispatch({
    type: "run.status_changed",
    runId: g5.runId,
    status: "paused",
    reason: "trial_err",
    actor,
  });

  // 2. Dense 14-goal run with judged attempt + goalChecks (incl. pending_validation <= target)
  const g14Lines = Array.from({ length: 14 }, (_, i) =>
    i === 9
      ? `  - { id: wasm-size, run: "scripts/size.sh", metric: kib, op: "<=", value: 128, review: true }`
      : `  - { id: goal-${i + 1}, run: "check-${i + 1}.sh", metric: score_${i + 1}, op: ">=", value: 100 }`,
  ).join("\n");
  const g14 = await startRun(
    "goal-dense",
    `name: goal-dense\nmode: goal\ndevice: cpu\nobjective: Dense 14-goal verification.\ngoals:\n${g14Lines}\n`,
  );
  await ctl.record.dispatch({
    type: "attempt.submitted",
    runId: g14.runId,
    attemptId: "att_g14_1",
    laneId: "lane-1",
    commitRef,
    summary: "Implement SIMD pass",
  });
  await ctl.record.dispatch({
    type: "attempt.judged",
    runId: g14.runId,
    attemptId: "att_g14_1",
    verdict: {
      outcome: "fail",
      metrics: { extra: { verifiersPassed: 0, thresholdsPassed: 0 } },
      details: {
        reviewStatus: "pending",
        goalChecks: Array.from({ length: 14 }, (_, i) =>
          i === 9
            ? {
                goalId: "wasm-size",
                command: "scripts/size.sh",
                passed: true,
                metric: "kib",
                op: "<=",
                target: 128,
                actual: 114,
              }
            : {
                goalId: `goal-${i + 1}`,
                command: `check-${i + 1}.sh`,
                passed: i < 9,
                metric: `score_${i + 1}`,
                op: ">=",
                target: 100,
                actual: i < 9 ? 112 : 84,
              },
        ),
      },
    },
    judgePlugin: "default",
    judgeVersion: "1.0.0",
  });

  // 3. Deep Research run (repo-less, with oscillating hyp-3)
  const rRes = await startRun(
    "lsm-research",
    `name: lsm-research\nmode: research\ntopic: NVMe LSM compaction trade-offs\nquestions:\n  - Does lazy leveling cut write amplification?\n  - Do ZNS zones remove GC cliffs?\n  - Does RocksDB ribbon filter beat Bloom on point lookups?\nseeds:\n  - https://example.org/dostoevsky\n  - https://example.org/paywalled.pdf\n`,
  );
  await ctl.record.dispatch({
    type: "research.round_recorded",
    runId: rRes.runId,
    hypothesisId: "hyp-1",
    decision: "support",
    certainty: "verified",
    summary: "Confirmed 36% write-amp drop.",
  });
  await ctl.record.dispatch({
    type: "research.round_recorded",
    runId: rRes.runId,
    hypothesisId: "hyp-2",
    decision: "inconclusive",
    certainty: "low",
    summary: "Checking small SSTable reset cost.",
  });
  for (const dec of /** @type {const} */ (["support", "refute", "support"])) {
    await ctl.record.dispatch({
      type: "research.round_recorded",
      runId: rRes.runId,
      hypothesisId: "hyp-3",
      decision: dec,
      certainty: "medium",
      summary: `Round decision: ${dec}.`,
    });
  }
  const kbCol =
    (await ctl.kb.listCollections({ campaignId: rRes.campaignId }))[0] ??
    (await ctl.kb.createCollection({
      name: "lsm-research",
      kind: "campaign",
      campaignId: rRes.campaignId,
    }));
  await ctl.kb.setRunScope(rRes.runId, { ownRunOnly: false, collections: [kbCol.collectionId] });
  await ctl.kb.writeItem({
    collectionId: kbCol.collectionId,
    runId: rRes.runId,
    slot: "records",
    kind: "doc",
    ref: `report:${rRes.runId}`,
    title: "LSM Research Synthesis",
    content: "# Synthesis Report\n\nVerified **36% write-amp drop** on NVMe.",
    by: "research",
    syncIndex: true,
  });
  await ctl.kb.writeItem({
    collectionId: kbCol.collectionId,
    runId: rRes.runId,
    slot: "research",
    kind: "note",
    title: "Research scratchpad",
    content: "Primary source notes.",
    by: "research",
    syncIndex: true,
  });
  await ctl.record.dispatch({
    type: "attempt.submitted",
    runId: rRes.runId,
    attemptId: `${rRes.runId}:report`,
    laneId: "research",
    commitRef: "",
    summary: "Research synthesis",
  });
  await ctl.record.dispatch({
    type: "attempt.judged",
    runId: rRes.runId,
    attemptId: `${rRes.runId}:report`,
    verdict: {
      outcome: "pass",
      metrics: { extra: { sourcesArchived: 1, verifiedQuotes: 2, fabricatedQuotes: 1 } },
      details: {
        research: {
          topic: "NVMe LSM compaction trade-offs",
          reportRef: `report:${rRes.runId}`,
          archived: [
            {
              sourceId: "src_1",
              url: "https://example.org/dostoevsky",
              title: "Dostoevsky SIGMOD",
              sha256Short: "8f41c2",
            },
          ],
          blocked: [{ url: "https://example.org/paywalled.pdf", reason: "HTTP 403 Forbidden" }],
          verifiedCitations: [
            {
              sourceId: "src_1",
              url: "https://example.org/dostoevsky",
              title: "Dostoevsky SIGMOD",
              quote: "Lazy leveling cuts write amplification.",
            },
          ],
          rejectedCitations: [{ quote: "Unverified claim", reason: "Not verbatim" }],
        },
      },
    },
    judgePlugin: "default",
    judgeVersion: "1.0.0",
  });

  // 4. Hill Climb run with guards + secondary metrics
  const rHill = await startRun(
    "query-hill",
    `name: query-hill\nmode: hill_climb\ndevice: cpu\nrun: node bench.mjs\nscore: { metric: query_ms, direction: min }\nguards:\n  - { metric: peak_mem_mb, op: "<=", value: 512 }\nsecondaryMetrics:\n  - { metric: cache_hit, unit: "%" }\n`,
  );
  await ctl.record.dispatch({
    type: "attempt.submitted",
    runId: rHill.runId,
    attemptId: "att_hc_1",
    laneId: "lane-1",
    commitRef,
    summary: "Vectorized filter scan",
  });
  await ctl.record.dispatch({
    type: "attempt.judged",
    runId: rHill.runId,
    attemptId: "att_hc_1",
    verdict: {
      outcome: "improve",
      metricDelta: -0.25,
      metrics: {
        primary: 18.4,
        extra: { baselinePrimary: 24.5, peak_mem_mb: 312, cache_hit: 94.2 },
      },
    },
    judgePlugin: "default",
    judgeVersion: "1.0.0",
  });
  await ctl.record.dispatch({
    type: "attempt.promoted",
    runId: rHill.runId,
    attemptId: "att_hc_1",
    commitRef,
    metricDelta: -0.25,
    actor,
  });

  // 5. Custom plugin runs (Pareto UI override + Zero-JS fallback)
  /** @param {string} id @param {string} mode */
  const seedCustom = async (id, mode) => {
    await sql`INSERT INTO thermite_campaigns (campaign_id, name, mode, yaml, created_at) VALUES (${`cmp_${id}`}, ${id}, ${mode}, ${`name: ${id}\nmode: ${mode}\n`}, NOW())`;
    await ctl.record.dispatch(
      /** @type {any} */ ({
        type: "run.created",
        runId: `run_${id}`,
        campaignId: `cmp_${id}`,
        mode,
        config: { mode, live: false, gitPolicy: { onChampion: "none" } },
        actor,
      }),
    );
    return `run_${id}`;
  };
  const rPareto = await seedCustom("pareto", "pareto_frontier");
  const rZeroJs = await seedCustom("zerojs", "zero_js_mode");

  const exe = resolveChromium();
  browser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) });

  /** @param {import("playwright-core").Page} page @param {string} lbl @param {boolean} [lockY] */
  const checkFit = async (page, lbl, lockY = false) => {
    const m = await page.evaluate(() => {
      const g = /** @type {any} */ (globalThis);
      return {
        iw: g.innerWidth,
        ih: g.innerHeight,
        sw: g.document.documentElement.scrollWidth,
        sh: g.document.documentElement.scrollHeight,
      };
    });
    assert(m.sw <= m.iw, `${lbl}: horizontal overflow ${m.sw} > ${m.iw}`);
    if (lockY) assert(m.sh <= m.ih, `${lbl}: Live trace outer scroll ${m.sh} > ${m.ih}`);
  };

  for (const vp of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    for (const theme of /** @type {const} */ (["light", "dark", "dracula"])) {
      const lbl = `${vp.width}x${vp.height}-${theme}`;
      await ctl.door.execute(
        "settings.update",
        { patch: { theme: { plugin: theme === "dracula" ? "theme-dracula" : null } } },
        auth,
      );
      const ctx = await browser.newContext({
        viewport: vp,
        colorScheme: theme === "light" ? "light" : "dark",
      });
      const page = await ctx.newPage();
      /** @type {string[]} */
      const errs = [];
      let allowBoundaryErr = false;
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        if (allowBoundaryErr && m.text().includes("pareto-crash")) return;
        errs.push(m.text());
      });
      page.on("pageerror", (e) => {
        if (allowBoundaryErr && e.message.includes("pareto-crash")) return;
        errs.push(e.message);
      });
      page.on("response", (r) => r.status() >= 400 && errs.push(`${r.status()} ${r.url()}`));
      await page.addInitScript(
        (m) => {
          /** @type {any} */ (globalThis).localStorage.setItem("thermite-theme", m);
        },
        theme === "light" ? "light" : "dark",
      );
      assert(
        (await ctx.request.post(`${ctl.url}/v1/auth/login`, { data: creds })).ok(),
        `login failed (${lbl})`,
      );

      // Paused-on-error Goal
      await page.goto(`${ctl.url}/#/runs/${g5.runId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("summary-goal").waitFor({ state: "visible" });
      if (theme === "dracula") {
        await page.waitForFunction(
          () =>
            /** @type {any} */ (globalThis).document.documentElement.getAttribute("data-theme") ===
            "theme-dracula",
        );
      }
      await page.getByTestId("model-error-banner").waitFor({ state: "visible" });
      assert(
        await page.evaluate(() =>
          Boolean(
            /** @type {any} */ (globalThis).document
              .querySelector('[data-testid="model-error-banner"]')
              ?.closest("[data-chat]"),
          ),
        ),
        `${lbl}: modelError must be inside BesideHost [data-chat]`,
      );
      await page
        .getByTestId("model-error-banner")
        .getByRole("button", { name: "Change model" })
        .waitFor({ state: "visible" });
      await page
        .getByTestId("model-error-banner")
        .getByRole("button", { name: "Resume" })
        .waitFor({ state: "visible" });
      if (vp.width === 390) {
        const bannerLayout = await page.evaluate(() => {
          const b = /** @type {any} */ (globalThis).document.querySelector(
            '[data-testid="model-error-banner"]',
          );
          const txt = b?.querySelector('[role="alert"] > span')?.getBoundingClientRect();
          const btn = b?.querySelector("button")?.getBoundingClientRect();
          return txt && btn
            ? { txtWidth: txt.width, txtBottom: txt.bottom, btnTop: btn.top }
            : null;
        });
        assert(
          Boolean(
            bannerLayout &&
              bannerLayout.txtWidth > 200 &&
              bannerLayout.btnTop >= bannerLayout.txtBottom - 2,
          ),
          `${lbl}: mobile model-error-banner squished/overlapped: ${JSON.stringify(bannerLayout)}`,
        );
      }
      const railTxt = (await page.getByTestId("run-ops-rail").textContent()) ?? "";
      assert(
        railTxt.includes("Breakers: Tripped") && !railTxt.includes("Noise &"),
        `${lbl}: bad goal rail "${railTxt}"`,
      );
      await page.getByTestId("goal-segmented-bar").waitFor({ state: "visible" });
      const g5Foot = (await page.getByTestId("goal-review-footer").textContent()) ?? "";
      assert(
        g5Foot.includes("paused before first evaluation") && !g5Foot.includes("Review panel"),
        `${lbl}: non-review paused goal showed wrong footer "${g5Foot}"`,
      );
      assert(
        !((await page.locator("body").textContent()) ?? "").includes("time_s"),
        `${lbl}: time_s leaked on Goal`,
      );
      await checkFit(page, `${lbl}-goal-paused`);

      // Dense 14-goal run
      await page.goto(`${ctl.url}/#/runs/${g14.runId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("goal-util-bar").waitFor({ state: "visible" });
      assert(
        (await page.getByTestId("goal-segmented-bar").count()) === 0,
        `${lbl}: >12 goals must use UtilBar`,
      );
      const g14Txt = (await page.getByTestId("summary-goal").textContent()) ?? "";
      assert(
        g14Txt.includes("-14 under") && !g14Txt.includes("+14 over"),
        `${lbl}: pending_validation <= target distance sign wrong`,
      );
      assert(
        ((await page.getByTestId("goal-review-footer").textContent()) ?? "").includes(
          "Review panel: Pending",
        ),
        `${lbl}: review-required goal run missing Review panel footer`,
      );
      await page
        .getByTestId("goal-filter-bar")
        .getByRole("button", { name: /Met \(9\)/ })
        .click();
      await page.getByText("goal-1").first().click();
      await page.getByTestId("attempt-goal-checks").waitFor({ state: "visible" });
      assert(
        (await page.getByRole("button", { name: "Promote champion" }).count()) === 0,
        `${lbl}: Promote hidden on Goal`,
      );
      await checkFit(page, `${lbl}-goal-dense`);

      // Deep Research run
      await page.goto(`${ctl.url}/#/runs/${rRes.runId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("summary-research").waitFor({ state: "visible" });
      const resTxt = (await page.getByTestId("summary-research").textContent()) ?? "";
      assert(
        resTxt.includes("1 / 3 questions supported") && resTxt.includes("Oscillating"),
        `${lbl}: oscillating hypothesis miscounted/mislabeled in "${resTxt.slice(0, 180)}"`,
      );
      await page.getByTestId("research-rejected-quotes").waitFor({ state: "visible" });
      await page.getByTestId("research-sources-section").waitFor({ state: "visible" });
      assert(
        (await page.getByTestId("git-sync-trigger").count()) === 0,
        `${lbl}: git-sync hidden on repo-less research`,
      );
      assert(
        (await page
          .locator('[aria-label="Run views"] [role="tab"]', { hasText: "Attempts" })
          .count()) === 0,
        `${lbl}: Attempts tab hidden on repo-less research`,
      );
      await page.getByTestId("btn-read-report").click();
      await page
        .getByTestId("research-report-panel")
        .getByText("Synthesis Report")
        .waitFor({ state: "visible" });
      await checkFit(page, `${lbl}-research`);
      await page.locator('[aria-label="Run views"] [role="tab"]', { hasText: "Journal" }).click();
      await page.getByRole("button", { name: /Research \(1\)/ }).click();
      await page.getByText("Research scratchpad").first().waitFor({ state: "visible" });
      await checkFit(page, `${lbl}-research-journal`);

      // Hill Climb run + Live trace REQ-056 lock
      await page.goto(`${ctl.url}/#/runs/${rHill.runId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("summary-hill-climb").waitFor({ state: "visible" });
      await page.getByTestId("hill-guards-strip").waitFor({ state: "visible" });
      assert(
        ((await page.getByTestId("run-ops-rail").textContent()) ?? "").includes("Noise & Breakers"),
        `${lbl}: Hill Climb keeps Noise & Breakers`,
      );
      await checkFit(page, `${lbl}-hill`);
      await page
        .locator('[aria-label="Run views"] [role="tab"]', { hasText: "Live trace" })
        .click();
      await page.getByTestId("agent-thread-view").waitFor({ state: "visible" });
      assert(
        (await page.getByTestId("run-ops-rail").count()) === 0,
        `${lbl}: ops rail hidden on Live trace`,
      );
      await checkFit(page, `${lbl}-hill-live`, true);

      // Zero-JS custom plugin fallback
      await page.goto(`${ctl.url}/#/runs/${rZeroJs}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("generic-run-summary-fallback").waitFor({ state: "visible" });
      assert(
        ((await page.getByTestId("generic-run-summary-fallback").textContent()) ?? "").includes(
          "Zero-JS domain summary",
        ),
        `${lbl}: 0-JS fallback missing`,
      );
      await checkFit(page, `${lbl}-zerojs`);

      // Custom UI override + PluginErrorBoundary + disabled 0 DOM (once on 1440 light)
      if (vp.width === 1440 && theme === "light") {
        await page.goto(`${ctl.url}/#/runs/${rPareto}`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("custom-pareto-ui").waitFor({ state: "visible" });
        await checkFit(page, `${lbl}-pareto-ui`);
        allowBoundaryErr = true;
        await page.evaluate(() => {
          /** @type {any} */ (globalThis).localStorage.setItem("pw_crash_pareto", "1");
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("plugin-error-fallback").waitFor({ state: "visible" });
        await page.getByTestId("generic-run-summary-fallback").waitFor({ state: "visible" });
        await page.getByRole("button", { name: "Retry plugin" }).waitFor({ state: "visible" });
        allowBoundaryErr = false;
        await pluginHost.unload("pareto-frontier");
        await page.evaluate(() => {
          /** @type {any} */ (globalThis).localStorage.removeItem("pw_crash_pareto");
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("generic-run-summary-fallback").waitFor({ state: "visible" });
        assert(
          (await page.getByTestId("custom-pareto-ui").count()) === 0,
          `${lbl}: disabled plugin left DOM`,
        );
        await loadPareto();
      }
      assert(errs.length === 0, `${lbl}: errors: ${errs.join(" | ")}`);
      await ctx.close();
    }
  }
  console.log(
    "campaign-run-home.playwright: ok (1440x900 & 390x844; Light/Dark/Dracula; Goal/Dense/Paused, Research, Hill Climb + REQ-056, Custom Plugin + Fallback + ErrorBoundary + 0 DOM)",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  await ctl.close().catch(() => {});
  await sql.end().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
