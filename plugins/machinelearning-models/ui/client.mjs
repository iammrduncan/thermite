// Zero-bare-import browser ESM module served at /v1/plugins/machinelearning-models/ui.js.
// Reads React, Magnesium parts/primitives, client, and slot/tab registries from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "machinelearning-models";
const TAB_ID = "ml-models";
const SETUP_SLOT_ID = "machinelearning-models";
const WEIGHT_EXT_RE = /\.(?:safetensors|gguf|ggml|bin|pt|pth|ckpt|tffp6|onnx|npz)$/i;
const SHARD_RE =
  /^(.+?)[-_](\d{2,6})-of-(\d{2,6})(\.(?:safetensors|gguf|ggml|bin|pt|pth|ckpt|tffp6))$/i;
const FMT_LBL = {
  gguf: "GGUF",
  safetensors: "Safetensors",
  mlx: "MLX",
  tffp6: "TFFP6",
  pickle_legacy: "Pickle",
  mixed: "Mixed",
  unknown: "Unknown",
};
const STG_LBL = { container_volume: "Container volume", runner_host: "Runner host" };
const ROW_CLS =
  "cursor-pointer transition-colors hover:bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const LNK_CLS =
  "truncate font-mono text-xs font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring";

const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const fmtLabel = (f) => FMT_LBL[f] ?? (f ? String(f).toUpperCase() : "Unknown");
const stgLabel = (s) => STG_LBL[s] ?? s ?? "Container volume";
const shortSlug = (s) => String(s ?? "").replace(/^ml\/(?:local\/)?/, "");
const isWeight = (p) => WEIGHT_EXT_RE.test(String(p ?? ""));
const isDot = (p) =>
  (
    String(p ?? "")
      .split("/")
      .pop() ?? ""
  ).startsWith(".");

function formatBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function cmpFile(a, b) {
  const aw = isWeight(a.path) ? 0 : isDot(a.path) ? 2 : 1;
  const bw = isWeight(b.path) ? 0 : isDot(b.path) ? 2 : 1;
  if (aw !== bw) return aw - bw;
  const d = Number(b.sizeBytes ?? 0) - Number(a.sizeBytes ?? 0);
  return aw < 2 && d !== 0 ? d : String(a.path).localeCompare(String(b.path));
}

export function organizeModelFiles(rawFiles) {
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  const buckets = new Map();
  const standalone = [];
  for (const f of list) {
    const m = SHARD_RE.exec(String(f?.path ?? ""));
    if (!m) {
      standalone.push(f);
      continue;
    }
    const key = `${m[1].toLowerCase()}::${m[3]}::${m[4].toLowerCase()}`;
    const arr = buckets.get(key) ?? [];
    arr.push({ file: f, idx: Number.parseInt(m[2], 10) || 0 });
    buckets.set(key, arr);
  }
  const shardGroups = [];
  for (const [key, entries] of buckets.entries()) {
    if (entries.length < 2) {
      for (const e of entries) standalone.push(e.file);
      continue;
    }
    entries.sort((a, b) => a.idx - b.idx || a.file.path.localeCompare(b.file.path));
    const files = entries.map((e) => ({ ...e.file, isWeight: true }));
    const totalBytes = files.reduce((s, f) => s + Number(f.sizeBytes ?? 0), 0);
    shardGroups.push({
      key,
      label: `${files.length} weight shards · ${formatBytes(totalBytes)}`,
      totalBytes,
      files,
    });
  }
  shardGroups.sort((a, b) => b.totalBytes - a.totalBytes || a.key.localeCompare(b.key));
  const tag = (f) => ({ ...f, isWeight: isWeight(f.path) });
  return {
    shardGroups,
    files: standalone.map(tag).sort(cmpFile),
    allSorted: list.map(tag).sort(cmpFile),
  };
}

async function apiJson(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = {};
  try {
    if (text) data = JSON.parse(text);
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const callPluginRoute = (rt, m, p, b) =>
  typeof rt?.client?.callPlugin === "function" && p.startsWith("/v1/plugins/")
    ? rt.client.callPlugin(m, p, b)
    : apiJson(m, p, b);

function useIsMobile(rt) {
  const { useState, useEffect } = rt.React;
  const [mob, setMob] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 767px)");
    const on = () => setMob(window.innerWidth < 768);
    on();
    mql.addEventListener("change", on);
    return () => mql.removeEventListener("change", on);
  }, []);
  return mob;
}

function hwShort(mc) {
  const devs = Array.isArray(mc?.devices) ? mc.devices : [];
  const gpus = devs.filter((d) => d.kind && d.kind !== "cpu");
  return gpus.length > 0
    ? `${gpus.length}× ${String(gpus[0].kind).toUpperCase()}`
    : devs.find((d) => d.kind === "cpu")?.name || "CPU";
}

function readinessOf(item, onlineN, tokOk) {
  if (item.gated && tokOk === false) return { tone: "needs", label: "Token needed" };
  const ms = Array.isArray(item.machines) ? item.machines : [];
  if (ms.some((p) => p.status === "error")) return { tone: "wrong", label: "Error" };
  if (ms.some((p) => p.status === "warming")) return { tone: "working", label: "Warming" };
  const ok = ms.filter((p) => p.status === "verified").length;
  const pool = Math.max(onlineN, ms.length);
  return ok > 0
    ? { tone: "good", label: pool > 0 ? `Ready (${ok}/${pool})` : `Ready (${ok})` }
    : { tone: "none", label: "Not cached" };
}

const localDetail = (i) => ({
  model: i,
  files: [],
  machines: Array.isArray(i.machines) ? i.machines : [],
  manifestPreview: {
    schemaVersion: 1,
    provider: PLUGIN_NAME,
    artifact: i.slug,
    source: i.sourceKind,
    manifestDigest: i.manifestDigest,
    totalBytes: i.totalBytes,
    defaultTarget: i.defaultTarget,
    defaultEnv: i.defaultEnv,
    files: [],
  },
});

function makeKit(rt) {
  const h = rt.React.createElement;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const div = (className, ...c) => h("div", className ? { className } : null, ...c);
  const span = (className, ...c) => h("span", className ? { className } : null, ...c);
  const btn = (lbl, props) => h(P.Button, { type: "button", ...props }, lbl);
  const slugEl = (slug) => {
    const t = String(slug ?? "");
    return t.startsWith("ml/")
      ? span(
          "truncate text-[13.5px] font-semibold text-foreground",
          span("font-mono font-normal text-quiet", "ml/"),
          t.slice(3),
        )
      : span("truncate text-[13.5px] font-semibold text-foreground", t);
  };
  return { h, F: rt.React.Fragment, M, P, div, span, btn, slugEl };
}

function renderInspector(k, st) {
  const { h, F, M, P, div, span, btn } = k;
  const {
    detail,
    activeRuns,
    tokOk,
    rows,
    org,
    fq,
    setFq,
    tab,
    setTab,
    copied,
    setCopied,
    busy,
    nav,
    onPrewarm,
    onVerify,
    onPrune,
    onAskUnpin,
  } = st;
  if (!detail) return null;
  const m = detail.model;
  const fileCount = detail.files?.length || m.fileCount || 0;
  const manifestJson = JSON.stringify(detail.manifestPreview ?? {}, null, 2);
  const uncachedIds = rows
    .filter((r) => r.mc.status === "online" && r.p?.status !== "verified")
    .map((r) => r.mc.machineId);
  const srcText = m.repoId || m.sourceUrl || "On-disk local";
  const goMach = (id) => nav?.(`#/compute/${encodeURIComponent(id)}`);
  const goSetup = () => nav?.(`#/setup/${SETUP_SLOT_ID}`);

  let body;
  if (tab === "overview") {
    const facts = [
      { label: "Slug", value: h(M.CopyId, { id: m.slug, label: "model slug" }) },
      {
        label: "Source",
        value: h(
          "span",
          { className: "block truncate font-mono text-xs text-foreground", title: srcText },
          srcText,
        ),
      },
      {
        label: "Revision",
        value: m.revision
          ? h(M.CopyId, { id: m.revision, label: "commit SHA" })
          : span("font-mono text-xs text-quiet", "—"),
      },
      {
        label: "Mount",
        value: span("font-mono text-xs text-foreground", `${m.defaultTarget}:ro · ${m.defaultEnv}`),
      },
      {
        label: "Bundle",
        value: span(
          "font-mono text-xs text-foreground tabular-nums",
          `${formatBytes(m.totalBytes)} · ${fileCount} ${fileCount === 1 ? "file" : "files"} · ${fmtLabel(m.format)}`,
        ),
      },
    ];
    const machList = rows.map(({ mc, p }) => {
      const tone =
        p?.status === "verified"
          ? "good"
          : p?.status === "warming"
            ? "working"
            : p?.status === "error"
              ? "wrong"
              : "none";
      const nm = mc.name || mc.machineId;
      const end =
        p?.status === "verified"
          ? span(
              "shrink-0 font-mono text-[11.5px] text-good tabular-nums",
              `Verified · ${formatBytes(p.sizeBytes)}`,
            )
          : p?.status === "warming"
            ? span("shrink-0 font-mono text-[11.5px] text-working", "Warming")
            : btn("Pre-warm", {
                variant: "outline",
                size: "xs",
                disabled: busy || mc.status !== "online",
                onClick: () => void onPrewarm(m.slug, [mc.machineId], nm),
              });
      return h(
        "div",
        { key: mc.machineId, className: "flex items-center justify-between gap-2 py-2 text-xs" },
        div(
          "flex min-w-0 items-center gap-2",
          h(M.Dot, { tone, className: "size-1.5" }),
          h(
            "button",
            { type: "button", className: LNK_CLS, onClick: () => goMach(mc.machineId) },
            nm,
          ),
        ),
        end,
      );
    });
    body = div(
      "flex min-w-0 flex-col gap-4",
      m.hasPickleWeights &&
        h(
          M.Callout,
          { tone: "needs", eyebrow: "Legacy pickle weights" },
          "Contains legacy pickle weights. Prefer Safetensors or GGUF where available; offline walls still isolate runs.",
        ),
      Boolean(m.gated) &&
        tokOk === false &&
        h(
          M.Callout,
          {
            tone: "needs",
            eyebrow: "Gated repository",
            action: h(
              M.Act,
              { look: "main", type: "button", className: "h-7.5 px-3 text-xs", onClick: goSetup },
              "Configure HF token",
            ),
          },
          "Requires a read-only Hugging Face token with accepted license terms before runners can download shards.",
        ),
      activeRuns > 0 &&
        h(
          M.Callout,
          { tone: "info", eyebrow: "Mounted in active campaign" },
          `Mounted read-only across ${activeRuns} active run${activeRuns === 1 ? "" : "s"}.`,
        ),
      h(M.Facts, { facts }),
      div(
        "flex min-w-0 flex-col gap-2 border-t pt-3",
        div(
          "flex items-center justify-between gap-2",
          span("text-xs font-semibold text-foreground", "Machine readiness"),
          h(
            M.Act,
            {
              look: "text",
              type: "button",
              className: "h-6 text-xs",
              onClick: () => setTab("machines"),
            },
            `Manage all (${rows.length})`,
          ),
        ),
        machList.length === 0
          ? h(M.Nothing, null, "No machines enrolled yet.")
          : div("divide-y divide-border border-y", ...machList),
      ),
    );
  } else if (tab === "machines") {
    body =
      rows.length === 0
        ? h(M.Nothing, null, "No machines enrolled yet. Add a machine in Compute to stage weights.")
        : div(
            "divide-y divide-border border-y",
            ...rows.map(({ mc, p }) => {
              const nm = mc.name || mc.machineId;
              const tgt = stgLabel(
                p?.storageTarget ?? mc.runtimeCapabilities?.artifactStorage ?? "container_volume",
              );
              const actN = Number(p?.activeRunCount ?? 0);
              const ctrls =
                p?.status === "verified"
                  ? h(
                      F,
                      null,
                      h(M.Status, { tone: "good", className: "text-[11.5px]" }, "Verified"),
                      btn("Verify", {
                        variant: "ghost",
                        size: "xs",
                        disabled: busy,
                        onClick: () => void onVerify(m.slug, mc.machineId, nm),
                      }),
                      btn("Prune", {
                        variant: "ghost",
                        size: "xs",
                        disabled: busy || actN > 0,
                        title: actN > 0 ? "In use by active run" : `Prune ${m.slug} on ${nm}`,
                        onClick: () => void onPrune(m.slug, mc.machineId, nm),
                      }),
                    )
                  : p?.status === "warming"
                    ? h(M.Status, { tone: "working", className: "text-[11.5px]" }, "Warming")
                    : h(
                        F,
                        null,
                        h(
                          M.Status,
                          {
                            tone: p?.status === "error" ? "wrong" : "none",
                            className: "text-[11.5px]",
                          },
                          p?.status === "error" ? "Error" : "Not cached",
                        ),
                        btn("Pre-warm", {
                          variant: "outline",
                          size: "xs",
                          disabled: busy || mc.status !== "online",
                          onClick: () => void onPrewarm(m.slug, [mc.machineId], nm),
                        }),
                      );
              return h(
                "div",
                {
                  key: mc.machineId,
                  className: "flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs",
                },
                div(
                  "flex min-w-0 flex-col gap-0.5",
                  h(
                    "button",
                    {
                      type: "button",
                      className: `${LNK_CLS} text-left font-semibold`,
                      onClick: () => goMach(mc.machineId),
                    },
                    nm,
                  ),
                  span("truncate font-mono text-[11px] text-quiet", `${tgt} · ${hwShort(mc)}`),
                ),
                div("flex shrink-0 items-center gap-1.5", ctrls),
              );
            }),
          );
  } else if (tab === "files") {
    const qLow = fq.trim().toLowerCase();
    const flat = qLow
      ? org.allSorted.filter((f) => f.path.toLowerCase().includes(qLow))
      : org.files;
    const fRow = (f) =>
      h(
        "div",
        { key: f.path, className: "flex items-center justify-between gap-2 py-1.5 font-mono" },
        h(
          "span",
          {
            className: f.isWeight
              ? "min-w-0 truncate font-semibold text-foreground"
              : "min-w-0 truncate text-soft",
            title: f.path,
          },
          f.path,
        ),
        span("shrink-0 text-quiet tabular-nums", formatBytes(f.sizeBytes)),
      );
    body =
      org.allSorted.length === 0
        ? h(M.Nothing, null, "No file manifest recorded for this model.")
        : div(
            "flex min-w-0 flex-col gap-2.5",
            org.allSorted.length > 10 &&
              h(P.Input, {
                type: "search",
                "aria-label": "Filter model files",
                placeholder: `Filter ${org.allSorted.length} files…`,
                value: fq,
                onChange: (e) => setFq(e.target.value),
                className: "h-8 bg-background text-base sm:text-xs",
              }),
            div(
              "flex max-h-[380px] min-w-0 flex-col gap-2 overflow-y-auto",
              !qLow &&
                org.shardGroups.length > 0 &&
                div(
                  "flex flex-col gap-1.5",
                  ...org.shardGroups.map((g) =>
                    h(
                      M.Fold,
                      { key: g.key, title: g.label },
                      div(
                        "flex flex-col divide-y divide-border text-[11.5px]",
                        ...g.files.map(fRow),
                      ),
                    ),
                  ),
                ),
              flat.length === 0 && qLow
                ? h(M.Nothing, null, "No files match your filter.")
                : flat.length > 0 &&
                    div("divide-y divide-border border-y text-[11.5px]", ...flat.map(fRow)),
            ),
          );
  } else {
    const copyJson = () => {
      if (typeof M.copyText !== "function") return;
      void M.copyText(manifestJson).then((ok) => {
        if (!ok) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      });
    };
    body = div(
      "flex min-w-0 flex-col gap-2",
      div(
        "flex items-center justify-between gap-2",
        span("text-xs text-quiet", "Immutable pinned manifest"),
        btn(copied ? "Copied" : "Copy JSON", { variant: "outline", size: "xs", onClick: copyJson }),
      ),
      h(
        "pre",
        {
          className:
            "max-h-[380px] overflow-y-auto rounded-md border bg-sidebar p-3 font-mono text-[11px] text-soft",
        },
        manifestJson,
      ),
    );
  }

  return h(
    F,
    null,
    div(
      "flex flex-none flex-col border-b",
      h(M.ScreenHeader, { title: shortSlug(m.slug), className: "h-auto px-4 pt-3 pb-1" }),
      h(
        "div",
        { className: "truncate px-4 pb-2 font-mono text-[11px] text-quiet", title: m.slug },
        m.slug,
      ),
      div(
        "px-4",
        h(M.Tabs, {
          bare: true,
          label: "Model inspector sections",
          chosen: tab,
          onChoose: setTab,
          tabs: [
            { id: "overview", label: "Overview" },
            { id: "machines", label: "Machines", count: rows.length },
            { id: "files", label: "Files", count: fileCount },
            { id: "manifest", label: "Manifest" },
          ],
        }),
      ),
    ),
    div("flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4", body),
    div(
      "flex flex-none items-center justify-between gap-2 border-t bg-sidebar/50 px-4 py-2.5",
      div(
        "flex items-center gap-1.5",
        btn("Pre-warm", {
          variant: "outline",
          size: "sm",
          disabled: busy || !m.pinned,
          onClick: () =>
            void onPrewarm(
              m.slug,
              uncachedIds,
              `${uncachedIds.length} machine${uncachedIds.length === 1 ? "" : "s"}`,
            ),
        }),
        btn("Use in campaign", {
          variant: "ghost",
          size: "sm",
          onClick: () => nav?.("#/campaigns/new"),
        }),
      ),
      m.pinned &&
        h(
          M.Act,
          {
            look: "red",
            type: "button",
            disabled: busy,
            className: "h-7.5 px-3 text-xs",
            onClick: () => onAskUnpin(m.slug),
          },
          "Unpin",
        ),
    ),
  );
}

function makeModelsWorkspace(rt) {
  const k = makeKit(rt);
  const { h, F, M, P, div, span, btn, slugEl } = k;
  const { useState, useEffect, useCallback, useMemo, useRef } = rt.React;

  return function MlModelsWorkspace(ctx) {
    const nav = ctx?.navigate ?? rt.navigate;
    const isMobile = useIsMobile(rt);
    const [allItems, setAllItems] = useState([]);
    const [summary, setSummary] = useState(null);
    const [machines, setMachines] = useState([]);
    const [tokOk, setTokOk] = useState(null);
    const [loading, setLoading] = useState(true);
    const [filter, setFilter] = useState("all");
    const [machFilter, setMachFilter] = useState("all");
    const [q, setQ] = useState("");
    const [selSlug, setSelSlug] = useState("");
    const [panelOpen, setPanelOpen] = useState(false);
    const userClosed = useRef(false);
    const allItemsRef = useRef([]);
    const detailReqRef = useRef(0);
    const [detail, setDetail] = useState(null);
    const [tab, setTab] = useState("overview");
    const [fq, setFq] = useState("");
    const [copied, setCopied] = useState(false);
    const [pinOpen, setPinOpen] = useState(false);
    const [pin, setPin] = useState({
      kind: "huggingface",
      repo: "",
      rev: "main",
      url: "",
      files: "",
    });
    const [resolved, setResolved] = useState(null);
    const [pinErr, setPinErr] = useState("");
    const [unpinSlug, setUnpinSlug] = useState("");
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [note, setNote] = useState("");

    const loadAll = useCallback(async () => {
      setErr("");
      try {
        const [mRes, mcRes, tRes] = await Promise.all([
          apiJson("GET", "/v1/ml/models?limit=200"),
          rt.client?.call ? rt.client.call("machines.list", {}).catch(() => null) : null,
          callPluginRoute(rt, "GET", "/v1/plugins/machinelearning-models/token").catch(() => null),
        ]);
        const nextItems = Array.isArray(mRes?.items) ? mRes.items : [];
        allItemsRef.current = nextItems;
        setAllItems(nextItems);
        setSummary(mRes?.cacheSummary ?? null);
        if (Array.isArray(mcRes?.machines)) setMachines(mcRes.machines);
        if (typeof tRes?.configured === "boolean") setTokOk(tRes.configured);
        return nextItems;
      } catch (e) {
        setErr(errMsg(e));
        return allItemsRef.current;
      } finally {
        setLoading(false);
      }
    }, []);

    const loadDetail = useCallback(async (slug) => {
      const reqId = ++detailReqRef.current;
      if (!slug) {
        setDetail(null);
        return;
      }
      const known = allItemsRef.current.find((i) => i.slug === slug);
      if (known && known.pinned === false) {
        setDetail(localDetail(known));
        return;
      }
      try {
        const res = await apiJson("GET", `/v1/ml/models/${encodeURIComponent(slug)}`);
        if (reqId !== detailReqRef.current) return;
        setDetail(res);
      } catch (e) {
        if (reqId !== detailReqRef.current) return;
        const fb = allItemsRef.current.find((i) => i.slug === slug);
        setDetail(e?.status === 404 && fb ? localDetail(fb) : null);
      }
    }, []);

    useEffect(() => {
      void loadAll();
    }, [loadAll]);

    useEffect(() => {
      if (allItems.length === 0) {
        setSelSlug("");
        setPanelOpen(false);
        return;
      }
      const has = selSlug && allItems.some((i) => i.slug === selSlug);
      if (!has) {
        if (!isMobile && !userClosed.current) {
          setSelSlug(allItems[0].slug);
          setPanelOpen(true);
        } else {
          setSelSlug("");
          setPanelOpen(false);
        }
      } else if (!isMobile && !panelOpen && !userClosed.current) {
        setPanelOpen(true);
      }
    }, [allItems, isMobile, selSlug, panelOpen]);

    useEffect(() => {
      setFq("");
      setCopied(false);
      void loadDetail(selSlug);
    }, [selSlug, loadDetail]);

    const online = useMemo(() => machines.filter((m) => m.status === "online"), [machines]);
    const machMap = useMemo(() => new Map(machines.map((m) => [m.machineId, m])), [machines]);
    const counts = useMemo(
      () => ({
        all: allItems.length,
        huggingface: allItems.filter((i) => i.sourceKind === "huggingface").length,
        local: allItems.filter((i) => i.sourceKind === "local").length,
        active: allItems.filter((i) => Number(i.activeRunCount ?? 0) > 0).length,
      }),
      [allItems],
    );
    const visible = useMemo(() => {
      const needle = q.trim().toLowerCase();
      return allItems.filter((i) => {
        if (filter === "huggingface" && i.sourceKind !== "huggingface") return false;
        if (filter === "local" && i.sourceKind !== "local") return false;
        if (filter === "active" && Number(i.activeRunCount ?? 0) <= 0) return false;
        if (
          machFilter !== "all" &&
          !(i.machines ?? []).some((p) => p.machineId === machFilter && p.status === "verified")
        )
          return false;
        return (
          !needle ||
          `${i.slug} ${i.repoId ?? ""} ${i.sourceUrl ?? ""} ${i.format}`
            .toLowerCase()
            .includes(needle)
        );
      });
    }, [allItems, filter, machFilter, q]);

    const selItem = useMemo(
      () => allItems.find((i) => i.slug === selSlug) ?? null,
      [allItems, selSlug],
    );
    const activeDetail =
      detail?.model?.slug === selSlug ? detail : selItem ? localDetail(selItem) : null;
    const inspRows = useMemo(() => {
      const pMap = new Map((activeDetail?.machines ?? []).map((p) => [p.machineId, p]));
      const seen = new Set();
      const out = [];
      for (const mc of online) {
        seen.add(mc.machineId);
        out.push({ mc, p: pMap.get(mc.machineId) ?? null });
      }
      for (const p of activeDetail?.machines ?? []) {
        if (seen.has(p.machineId)) continue;
        seen.add(p.machineId);
        out.push({
          mc: machMap.get(p.machineId) ?? {
            machineId: p.machineId,
            name: p.machineId,
            status: "offline",
            devices: [],
            runtimeCapabilities: { artifactStorage: p.storageTarget },
          },
          p,
        });
      }
      return out;
    }, [activeDetail, online, machMap]);
    const org = useMemo(() => organizeModelFiles(activeDetail?.files ?? []), [activeDetail]);

    const meta = useMemo(() => {
      if (loading && allItems.length === 0) return null;
      if (allItems.length === 0) return "0 pinned";
      const total = allItems.reduce((s, i) => s + Number(i.totalBytes ?? 0), 0);
      const pinned = summary?.pinnedCount ?? allItems.filter((i) => i.pinned).length;
      const local = summary?.localCount ?? counts.local;
      const cached = summary?.totalCachedBytes ?? 0;
      const parts = [
        pinned > 0 && `${pinned} pinned`,
        local > 0 && `${local} local`,
        total > 0 && formatBytes(total),
        cached > 0 && `${formatBytes(cached)} cached`,
      ].filter(Boolean);
      return parts.join(" · ") || `${allItems.length} models`;
    }, [loading, allItems, summary, counts.local]);

    const runOp = async (slug, fn, okNote) => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        await fn();
        setNote(okNote);
        await loadAll();
        if (slug) await loadDetail(slug);
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };
    const onPrewarm = (slug, ids, lbl) => {
      if (!ids.length) {
        setTab("machines");
        return Promise.resolve();
      }
      return runOp(
        slug,
        () =>
          apiJson("POST", `/v1/ml/models/${encodeURIComponent(slug)}/prewarm`, {
            machineIds: ids,
          }),
        `Pre-warm queued for ${lbl}.`,
      );
    };
    const onVerify = (slug, machineId, nm) =>
      runOp(
        slug,
        () => apiJson("POST", `/v1/ml/models/${encodeURIComponent(slug)}/verify`, { machineId }),
        `Verification queued on ${nm}.`,
      );
    const onPrune = (slug, machineId, nm) =>
      runOp(
        slug,
        () => apiJson("POST", "/v1/ml/cache/prune", { machineId, slug }),
        `Prune queued on ${nm}.`,
      );
    const onUnpin = (slug) =>
      runOp(
        "",
        async () => {
          await apiJson("DELETE", `/v1/ml/models/${encodeURIComponent(slug)}`);
          detailReqRef.current += 1;
          setUnpinSlug("");
          const remaining = allItemsRef.current.filter((i) => i.slug !== slug);
          allItemsRef.current = remaining;
          setAllItems(remaining);
          if (selSlug === slug) {
            setDetail(null);
            if (!isMobile && !userClosed.current && remaining.length > 0) {
              setSelSlug(remaining[0].slug);
            } else {
              setSelSlug("");
              setPanelOpen(false);
            }
          }
        },
        `Unpinned ${slug}.`,
      );

    const pinBody = (useSha) => {
      const files = pin.files
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return pin.kind === "huggingface"
        ? {
            sourceKind: "huggingface",
            repoId: pin.repo.trim(),
            revision: (useSha ? resolved?.commitSha : "") || pin.rev.trim() || "main",
            ...(files.length ? { files } : {}),
          }
        : { sourceKind: "url", url: pin.url.trim() };
    };
    const handleResolve = async () => {
      setBusy(true);
      setPinErr("");
      try {
        setResolved(await apiJson("POST", "/v1/ml/models/resolve", pinBody(false)));
      } catch (e) {
        setPinErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };
    const handlePin = async () => {
      setBusy(true);
      setPinErr("");
      setErr("");
      setNote("");
      try {
        const res = await apiJson("POST", "/v1/ml/models/pin", pinBody(true));
        setPinOpen(false);
        setResolved(null);
        setPin({ kind: "huggingface", repo: "", rev: "main", url: "", files: "" });
        userClosed.current = false;
        const slug = res.model?.slug ?? "";
        setNote(`Pinned ${slug || "model"}.`);
        const nextItems = await loadAll();
        if (slug) {
          if (!nextItems.some((i) => i.slug === slug) && res.model) {
            const merged = [{ ...res.model, machines: [], activeRunCount: 0 }, ...nextItems];
            allItemsRef.current = merged;
            setAllItems(merged);
          }
          const alreadySelected = selSlug === slug;
          setSelSlug(slug);
          setPanelOpen(true);
          if (alreadySelected) await loadDetail(slug);
        }
      } catch (e) {
        setPinErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const openRow = (slug) => {
      userClosed.current = false;
      setSelSlug(slug);
      setPanelOpen(true);
    };
    const openAdd = () => {
      setPinErr("");
      setResolved(null);
      setPinOpen(true);
    };
    const filterTabs = h(M.Tabs, {
      bare: true,
      label: "Filter models",
      chosen: filter,
      onChoose: setFilter,
      tabs: [
        { id: "all", label: "All", count: counts.all },
        { id: "huggingface", label: "Hugging Face", count: counts.huggingface },
        { id: "local", label: "Local", count: counts.local },
        { id: "active", label: "In use", count: counts.active },
      ],
    });
    const endCtrls = div(
      isMobile ? "flex min-w-0 flex-1 items-center gap-2" : "flex items-center gap-2",
      machines.length > 1 &&
        h(
          M.Select,
          {
            "aria-label": "Filter by machine cache",
            value: machFilter,
            onChange: (e) => setMachFilter(e.target.value),
            className:
              "w-auto min-w-[140px] max-w-[200px] sm:max-w-[215px] shrink-0 [&_select]:h-7.5 [&_select]:text-base sm:[&_select]:text-xs",
          },
          h("option", { value: "all" }, "All machines"),
          ...machines.map((mc) =>
            h("option", { key: mc.machineId, value: mc.machineId }, mc.name || mc.machineId),
          ),
        ),
      h(P.Input, {
        type: "search",
        "aria-label": "Filter models",
        placeholder: "Filter models…",
        value: q,
        onChange: (e) => setQ(e.target.value),
        className: isMobile
          ? "h-8 min-w-0 flex-1 bg-background text-base sm:text-xs"
          : "h-7.5 w-52 bg-background text-xs",
      }),
    );

    const listEl =
      loading && allItems.length === 0
        ? div("p-6", h(M.Loading, { what: "Loading models" }))
        : allItems.length === 0
          ? div(
              "mx-auto max-w-xl px-5 py-10",
              h(
                M.Empty,
                {
                  action: div(
                    "flex flex-wrap items-center justify-center gap-2",
                    h(
                      M.Act,
                      {
                        look: "main",
                        type: "button",
                        className: "h-8 px-3 text-xs",
                        onClick: openAdd,
                      },
                      "Add model",
                    ),
                    h(
                      M.Act,
                      {
                        type: "button",
                        className: "h-8 px-3 text-xs",
                        onClick: () => nav?.(`#/setup/${SETUP_SLOT_ID}`),
                      },
                      "Configure HF token",
                    ),
                  ),
                },
                "No models pinned or discovered yet. Pin a Hugging Face repository or direct HTTPS weights URL to resolve its immutable commit digest and stage read-only mounts across runners.",
              ),
            )
          : visible.length === 0
            ? div(
                "mx-auto max-w-xl px-5 py-10",
                h(
                  M.Empty,
                  {
                    action: h(
                      M.Act,
                      {
                        type: "button",
                        className: "h-8 px-3 text-xs",
                        onClick: () => {
                          setFilter("all");
                          setMachFilter("all");
                          setQ("");
                        },
                      },
                      "Clear filters",
                    ),
                  },
                  "No models match your current filter.",
                ),
              )
            : isMobile
              ? div(
                  "divide-y divide-border border-b",
                  ...visible.map((i) => {
                    const sel = Boolean(panelOpen && selSlug === i.slug);
                    const rdy = readinessOf(i, online.length, tokOk);
                    const sub = `${i.repoId || i.sourceUrl || "On-disk local"}${i.revision ? ` · @${i.revision.slice(0, 12)}` : ""}`;
                    return h(
                      "button",
                      {
                        key: i.slug,
                        type: "button",
                        "aria-pressed": sel,
                        "data-testid": `ml-model-row-${i.slug}`,
                        onClick: () => openRow(i.slug),
                        className: `flex w-full flex-col gap-1 px-4 py-3 text-left ${ROW_CLS} ${sel ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]" : ""}`,
                      },
                      div(
                        "flex min-w-0 items-baseline justify-between gap-2",
                        slugEl(i.slug),
                        span(
                          "shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums",
                          formatBytes(i.totalBytes),
                        ),
                      ),
                      div("truncate font-mono text-[11px] text-quiet", sub),
                      div(
                        "flex items-center justify-between gap-2 pt-0.5",
                        span(
                          "flex items-center gap-1.5 font-mono text-[11px] text-soft",
                          fmtLabel(i.format),
                          i.gated && span("text-needs", "· gated"),
                          i.hasPickleWeights && span("text-needs", "· pickle"),
                        ),
                        h(M.Status, { tone: rdy.tone, className: "text-[11.5px]" }, rdy.label),
                      ),
                    );
                  }),
                )
              : h(
                  "table",
                  {
                    "aria-label": "Models catalog",
                    className: "w-full border-collapse border-b text-left text-xs",
                  },
                  h(
                    "thead",
                    { className: "border-b bg-surface-header text-[11.5px] text-quiet" },
                    h(
                      "tr",
                      null,
                      h("th", { className: "px-5 py-2 font-semibold" }, "Model"),
                      h("th", { className: "px-3 py-2 font-semibold" }, "Format"),
                      h("th", { className: "px-3 py-2 text-right font-semibold" }, "Size"),
                      h("th", { className: "px-5 py-2 text-right font-semibold" }, "Readiness"),
                    ),
                  ),
                  h(
                    "tbody",
                    { className: "divide-y divide-border" },
                    ...visible.map((i) => {
                      const sel = Boolean(panelOpen && selSlug === i.slug);
                      const rdy = readinessOf(i, online.length, tokOk);
                      const sub = `${i.repoId || i.sourceUrl || "On-disk local"}${i.revision ? ` · @${i.revision.slice(0, 12)}` : ""}`;
                      return h(
                        "tr",
                        {
                          key: i.slug,
                          tabIndex: 0,
                          "aria-selected": sel,
                          "data-testid": `ml-model-row-${i.slug}`,
                          onClick: () => openRow(i.slug),
                          onKeyDown: (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              openRow(i.slug);
                            }
                          },
                          className: `${ROW_CLS} ${sel ? "bg-muted/60" : ""}`,
                        },
                        h(
                          "td",
                          {
                            style: { maxWidth: 0 },
                            className: `w-full px-5 py-3 ${sel ? "shadow-[inset_2px_0_0_var(--brand-accent)]" : ""}`,
                          },
                          div(
                            "flex min-w-0 flex-col gap-0.5",
                            div(
                              "flex min-w-0 items-baseline gap-2",
                              slugEl(i.slug),
                              i.gated && span("shrink-0 font-mono text-[11px] text-needs", "gated"),
                              i.hasPickleWeights &&
                                span("shrink-0 font-mono text-[11px] text-needs", "pickle"),
                            ),
                            span("truncate font-mono text-[11.5px] text-quiet", sub),
                          ),
                        ),
                        h(
                          "td",
                          { className: "px-3 py-3 font-mono text-xs whitespace-nowrap text-soft" },
                          fmtLabel(i.format),
                        ),
                        h(
                          "td",
                          {
                            className:
                              "px-3 py-3 text-right font-mono text-xs font-semibold whitespace-nowrap text-foreground tabular-nums",
                          },
                          formatBytes(i.totalBytes),
                        ),
                        h(
                          "td",
                          { className: "px-5 py-3 text-right whitespace-nowrap" },
                          h(M.Status, { tone: rdy.tone }, rdy.label),
                        ),
                      );
                    }),
                  ),
                );

    const isGatedErr = Boolean(err) && /\b401\b|gated|token|unauthorized/i.test(err);
    const canPin =
      !busy && (pin.kind === "huggingface" ? Boolean(pin.repo.trim()) : Boolean(pin.url.trim()));
    return h(
      M.Workbench,
      null,
      h(M.WorkbenchBar, {
        title: "Models",
        meta,
        actions: div(
          "flex items-center gap-1.5",
          btn("Refresh", {
            variant: "ghost",
            size: "sm",
            disabled: busy,
            onClick: () => void loadAll(),
          }),
          h(
            M.Act,
            { look: "main", type: "button", className: "h-7.5 px-3 text-xs", onClick: openAdd },
            "Add model",
          ),
        ),
      }),
      isMobile
        ? h(
            F,
            null,
            h(M.WorkbenchSubbar, { tabs: filterTabs }),
            div("flex flex-none items-center gap-2 border-b bg-background px-4 py-2", endCtrls),
          )
        : h(M.WorkbenchSubbar, { tabs: filterTabs, end: endCtrls }),
      h(
        M.BesideHost,
        {
          panel: h(
            M.BesidePanel,
            {
              open: Boolean(panelOpen && activeDetail),
              label: "Model inspector",
              description: "Inspect model metadata, machine readiness, files, and manifest",
              storageKey: "ml-models-beside",
              defaultWidth: "410px",
              minWidth: 340,
              onClose: () => {
                userClosed.current = true;
                setPanelOpen(false);
              },
            },
            renderInspector(k, {
              detail: activeDetail,
              activeRuns: Number(selItem?.activeRunCount ?? 0),
              tokOk,
              rows: inspRows,
              org,
              fq,
              setFq,
              tab,
              setTab,
              copied,
              setCopied,
              busy,
              nav,
              onPrewarm,
              onVerify,
              onPrune,
              onAskUnpin: setUnpinSlug,
            }),
          ),
        },
        div(
          "min-h-0 flex-1 overflow-y-auto",
          err &&
            div(
              "px-4 pt-3 pb-1 md:px-5",
              isGatedErr
                ? h(
                    M.Callout,
                    {
                      tone: "needs",
                      eyebrow: "Hugging Face token required",
                      title: "Gated repository access failed",
                      action: h(
                        M.Act,
                        {
                          look: "main",
                          type: "button",
                          className: "h-7.5 px-3 text-xs",
                          onClick: () => nav?.(`#/setup/${SETUP_SLOT_ID}`),
                        },
                        "Configure HF token",
                      ),
                    },
                    err,
                  )
                : h(M.Callout, { tone: "wrong", eyebrow: "Catalog error" }, err),
            ),
          note &&
            div(
              "border-b bg-sidebar/40 px-4 py-1.5 md:px-5",
              h("p", { role: "status", className: "text-xs font-medium text-good" }, note),
            ),
          listEl,
        ),
      ),
      h(
        M.ResponsiveDialog,
        {
          open: pinOpen,
          onOpenChange: setPinOpen,
          title: "Add model",
          description: "Resolves immutable commit SHA & SHA-256 digests before read-only staging.",
        },
        div(
          "flex min-w-0 flex-col gap-4",
          pinErr && h(M.Callout, { tone: "wrong", eyebrow: "Resolution error" }, pinErr),
          h(M.Segmented, {
            label: "Model source",
            chosen: pin.kind,
            onChoose: (v) => {
              setPin((c) => ({ ...c, kind: v }));
              setResolved(null);
              setPinErr("");
            },
            options: [
              { value: "huggingface", label: "Hugging Face" },
              { value: "url", label: "Direct HTTPS URL" },
            ],
          }),
          pin.kind === "huggingface"
            ? div(
                "flex flex-col gap-3",
                h(
                  M.Field,
                  { label: "Repository ID", help: "e.g. Qwen/Qwen2.5-7B-Instruct-GGUF" },
                  h(M.TextInput, {
                    value: pin.repo,
                    placeholder: "org/model-repo",
                    onChange: (e) => setPin((c) => ({ ...c, repo: e.target.value })),
                  }),
                ),
                div(
                  "grid gap-3 sm:grid-cols-2",
                  h(
                    M.Field,
                    {
                      label: "Revision",
                      help: "Floating branch names resolve to a 40-char commit SHA.",
                    },
                    h(M.TextInput, {
                      value: pin.rev,
                      placeholder: "main",
                      onChange: (e) => setPin((c) => ({ ...c, rev: e.target.value })),
                    }),
                  ),
                  h(
                    M.Field,
                    {
                      label: "File filter globs (optional)",
                      help: "Comma-separated, e.g. *Q4_K_M*.gguf, config.json",
                    },
                    h(M.TextInput, {
                      value: pin.files,
                      placeholder: "*.safetensors, config.json",
                      onChange: (e) => setPin((c) => ({ ...c, files: e.target.value })),
                    }),
                  ),
                ),
              )
            : h(
                M.Field,
                {
                  label: "HTTPS artifact URL",
                  help: "HTTPS only; embedded credentials are rejected.",
                },
                h(M.TextInput, {
                  value: pin.url,
                  placeholder: "https://example.org/weights/model.gguf",
                  onChange: (e) => setPin((c) => ({ ...c, url: e.target.value })),
                }),
              ),
          resolved &&
            h(
              M.Callout,
              {
                tone: resolved.hasPickleWeights ? "needs" : "good",
                eyebrow: resolved.hasPickleWeights
                  ? "Resolved with legacy pickle weights"
                  : "Resolved immutable digest",
              },
              span(
                "font-mono text-xs",
                `${fmtLabel(resolved.format)} · ${resolved.files?.length ?? 0} file(s) · ${formatBytes(resolved.totalBytes)}${resolved.commitSha ? ` · commit ${resolved.commitSha.slice(0, 12)}` : ""}`,
              ),
            ),
          div(
            "flex items-center justify-end gap-2 pt-1",
            h(
              M.Act,
              { type: "button", disabled: !canPin, onClick: () => void handleResolve() },
              "Resolve",
            ),
            h(
              M.Act,
              { look: "main", type: "button", disabled: !canPin, onClick: () => void handlePin() },
              "Pin model",
            ),
          ),
        ),
      ),
      h(M.Confirm, {
        open: Boolean(unpinSlug),
        onOpenChange: (o) => {
          if (!o) setUnpinSlug("");
        },
        title: "Unpin model from catalog?",
        text: `Remove ${unpinSlug} from the pinned catalog. Cached weights on runners stay intact unless pruned.`,
        keep: "Keep pinned",
        lose: "Unpin model",
        onLose: () => void onUnpin(unpinSlug),
      }),
    );
  };
}

function makeRuntimeArtifactsSlot(rt) {
  const { createElement: h, useState } = rt.React;
  const M = rt.magnesium.parts;

  return function MlRuntimeArtifactsSlot(ctx) {
    const runtime = ctx?.runtime ?? {};
    const mounts = Array.isArray(runtime.mounts) ? runtime.mounts : [];
    const onRuntimeChange = ctx?.onRuntimeChange;
    const disabled = Boolean(ctx?.disabled) || ctx?.canEditJudge === false;

    const [editingIdx, setEditingIdx] = useState(null);
    const [sourceKind, setSourceKind] = useState("huggingface");
    const [repoOrUrl, setRepoOrUrl] = useState("");
    const [revision, setRevision] = useState("main");
    const [filesRaw, setFilesRaw] = useState("");
    const [target, setTarget] = useState("/models/model");
    const [envKey, setEnvKey] = useState("MODEL_PATH");
    const [resolving, setResolving] = useState(false);
    const [err, setErr] = useState("");

    const resetEditor = () => {
      setEditingIdx(null);
      setSourceKind("huggingface");
      setRepoOrUrl("");
      setRevision("main");
      setFilesRaw("");
      setTarget("/models/model");
      setEnvKey("MODEL_PATH");
      setErr("");
    };

    const startEdit = (idx) => {
      const m = mounts[idx];
      if (!m) return;
      setEditingIdx(idx);
      const src = String(m.source ?? "");
      if (src.startsWith("url:") || src.startsWith("https://")) {
        setSourceKind("url");
        setRepoOrUrl(src.replace(/^url:/, ""));
      } else {
        setSourceKind("huggingface");
        setRepoOrUrl(src.replace(/^(?:hf|huggingface):/, ""));
      }
      setRevision(m.revision ?? "main");
      setFilesRaw(Array.isArray(m.files) ? m.files.join(", ") : "");
      setTarget(m.target ?? "/models/model");
      setEnvKey(m.env ?? "MODEL_PATH");
      setErr("");
    };

    const saveMount = async (resolveFirst) => {
      if (!onRuntimeChange) return;
      setResolving(true);
      setErr("");
      try {
        const files = filesRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        let nextMount;
        if (resolveFirst) {
          const body =
            sourceKind === "huggingface"
              ? {
                  sourceKind: "huggingface",
                  repoId: repoOrUrl.trim(),
                  revision: revision.trim() || "main",
                  ...(files.length ? { files } : {}),
                }
              : { sourceKind: "url", url: repoOrUrl.trim() };
          const res = await apiJson("POST", "/v1/ml/models/resolve", body);
          nextMount = {
            artifact: res.suggestedSlug,
            target: target.trim() || res.suggestedTarget,
            env: envKey.trim() || "MODEL_PATH",
            provider: PLUGIN_NAME,
            source:
              sourceKind === "huggingface" ? `hf:${repoOrUrl.trim()}` : `url:${repoOrUrl.trim()}`,
            ...(res.commitSha ? { revision: res.commitSha } : {}),
            digest: res.manifestDigest,
            ...(files.length ? { files } : {}),
          };
        } else {
          const existing = editingIdx !== null ? mounts[editingIdx] : null;
          const cleanRef = repoOrUrl.trim();
          const slug =
            existing?.artifact ||
            `ml/${
              cleanRef
                .toLowerCase()
                .replace(/[^a-z0-9._-]+/g, "-")
                .slice(0, 80) || "model"
            }`;
          nextMount = {
            ...(existing ?? {}),
            artifact: slug,
            target: target.trim() || `/models/${slug.replace(/^ml\//, "")}`,
            env: envKey.trim() || "MODEL_PATH",
            provider: PLUGIN_NAME,
            ...(cleanRef
              ? { source: sourceKind === "huggingface" ? `hf:${cleanRef}` : `url:${cleanRef}` }
              : {}),
            ...(revision.trim() ? { revision: revision.trim() } : {}),
            ...(files.length ? { files } : {}),
          };
        }
        const nextMounts =
          editingIdx !== null
            ? mounts.map((m, i) => (i === editingIdx ? nextMount : m))
            : [...mounts, nextMount];
        onRuntimeChange({ ...runtime, mounts: nextMounts });
        resetEditor();
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setResolving(false);
      }
    };

    const removeMount = (idx) => {
      if (!onRuntimeChange) return;
      if (editingIdx === idx) resetEditor();
      onRuntimeChange({ ...runtime, mounts: mounts.filter((_, i) => i !== idx) });
    };

    return h(
      "div",
      {
        className: "flex min-w-0 flex-col gap-3 rounded-md border border-border bg-background p-3",
      },
      h(
        "div",
        { className: "flex items-center justify-between gap-2" },
        h(
          "span",
          { className: "text-xs font-semibold text-foreground" },
          "Model artifacts & weights (:ro)",
        ),
        h("span", { className: "font-mono text-[11px] text-quiet" }, `${mounts.length} mount(s)`),
      ),
      err && h(M.Wrong, { said: err }),
      mounts.length > 0 &&
        h(
          "div",
          { className: "flex flex-col divide-y divide-border text-xs" },
          ...mounts.map((m, idx) =>
            h(
              "div",
              {
                key: `${m.artifact}-${idx}`,
                className: `flex items-center justify-between gap-2 py-1.5 ${editingIdx === idx ? "bg-muted/60 px-2 shadow-[inset_2px_0_0_var(--brand-accent)]" : ""}`,
              },
              h(
                "div",
                { className: "min-w-0" },
                h(
                  "div",
                  { className: "truncate font-mono text-foreground" },
                  `${m.artifact} -> ${m.target}`,
                ),
                h(
                  "div",
                  { className: "truncate text-quiet" },
                  `${m.source || "local"}${m.revision ? ` @ ${m.revision.slice(0, 10)}` : ""}${Array.isArray(m.files) && m.files.length ? ` · ${m.files.join(", ")}` : ""}`,
                ),
              ),
              !disabled &&
                h(
                  "div",
                  { className: "flex shrink-0 items-center gap-1.5" },
                  h(M.Act, { type: "button", onClick: () => startEdit(idx) }, "Edit"),
                  h(M.Act, { type: "button", onClick: () => removeMount(idx) }, "Remove"),
                ),
            ),
          ),
        ),
      !disabled &&
        h(
          "div",
          { className: "flex flex-col gap-2 border-t border-border pt-2" },
          h(
            "div",
            { className: "flex items-center justify-between gap-2" },
            h(M.Segmented, {
              label: "Mount source",
              small: true,
              chosen: sourceKind,
              onChoose: setSourceKind,
              options: [
                { value: "huggingface", label: "HF Repo" },
                { value: "url", label: "Direct URL" },
              ],
            }),
            editingIdx !== null &&
              h(
                "span",
                { className: "text-[11px] text-quiet" },
                `Editing mount #${editingIdx + 1}`,
              ),
          ),
          h(
            "div",
            { className: "grid gap-2 sm:grid-cols-2" },
            h(M.TextInput, {
              "aria-label": "Model repo or URL",
              value: repoOrUrl,
              placeholder:
                sourceKind === "huggingface" ? "org/model-repo" : "https://.../model.gguf",
              onChange: (e) => setRepoOrUrl(e.target.value),
            }),
            h(M.TextInput, {
              "aria-label": "Mount target path",
              value: target,
              placeholder: "/models/my-model",
              onChange: (e) => setTarget(e.target.value),
            }),
            sourceKind === "huggingface" &&
              h(M.TextInput, {
                "aria-label": "Revision or commit SHA",
                value: revision,
                placeholder: "main",
                onChange: (e) => setRevision(e.target.value),
              }),
            h(M.TextInput, {
              "aria-label": "File or quant globs",
              value: filesRaw,
              placeholder: "*Q4_K_M*.gguf, config.json",
              onChange: (e) => setFilesRaw(e.target.value),
            }),
            h(M.TextInput, {
              "aria-label": "Container env var",
              value: envKey,
              placeholder: "MODEL_PATH",
              onChange: (e) => setEnvKey(e.target.value),
            }),
          ),
          h(
            M.Acts,
            null,
            h(
              M.Act,
              {
                type: "button",
                disabled: resolving || !repoOrUrl.trim(),
                onClick: () => void saveMount(true),
              },
              resolving
                ? "Resolving…"
                : editingIdx !== null
                  ? "Resolve & save mount"
                  : "Resolve & add mount",
            ),
            editingIdx !== null &&
              h(
                M.Act,
                {
                  type: "button",
                  disabled: resolving || !target.trim(),
                  onClick: () => void saveMount(false),
                },
                "Save changes",
              ),
            editingIdx !== null && h(M.Act, { type: "button", onClick: resetEditor }, "Cancel"),
          ),
        ),
    );
  };
}

function makeMachineSummarySlot(rt) {
  const { createElement: h } = rt.React;
  return function MlMachineSummarySlot(ctx) {
    const machine = ctx?.machine;
    const providers = machine?.runtimeCapabilities?.artifactProviders;
    const providerEnabled = Array.isArray(providers) && providers.includes(PLUGIN_NAME);
    const mlArtifacts = (machine?.artifacts ?? []).filter(
      (a) => a.provider === PLUGIN_NAME || String(a.name ?? "").startsWith("ml/"),
    );
    if (!providerEnabled && mlArtifacts.length === 0) {
      return h(
        "span",
        {
          className: "block truncate text-needs",
          title: "ML Models runner provider is disabled",
        },
        "Provider off",
      );
    }
    const used = machine?.runtimeCapabilities?.artifactCacheUsedBytes ?? 0;
    const limit = machine?.runtimeCapabilities?.artifactCacheLimitBytes ?? 0;
    const n = mlArtifacts.length;
    const usedLabel = used > 0 ? formatBytes(used) : "0 MiB";
    const usage = limit > 0 ? `${usedLabel} / ${formatBytes(limit)}` : used > 0 ? usedLabel : "";
    const label = `${n} ${n === 1 ? "ML model" : "ML models"}${usage ? ` · ${usage}` : ""}`;
    return h("span", { className: "block truncate", title: label }, label);
  };
}

function makeMachineDetailSlot(rt) {
  const { h, F, M, div, span, btn } = makeKit(rt);
  const { useState, useEffect } = rt.React;

  return function MlMachineDetailSlot(ctx) {
    const machine = ctx?.machine;
    const machineId = machine?.machineId ?? "";
    const machineName = machine?.name || machineId;
    const caps = machine?.runtimeCapabilities;
    const providers = Array.isArray(caps?.artifactProviders) ? caps.artifactProviders : [];
    const providerEnabled = providers.includes(PLUGIN_NAME);
    const locked = Boolean(caps?.artifactPluginsLocked);
    const machineUnavailable = machine?.status === "offline" || machine?.status === "retired";
    const storageTarget = caps?.artifactStorage ?? "container_volume";
    const used = caps?.artifactCacheUsedBytes ?? 0;
    const limit = caps?.artifactCacheLimitBytes ?? 0;
    const mlArtifacts = (machine?.artifacts ?? []).filter(
      (a) => a.provider === PLUGIN_NAME || String(a.name ?? "").startsWith("ml/"),
    );
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState("");
    const [err, setErr] = useState(null);

    useEffect(() => {
      setErr(null);
      setMsg("");
    }, [machineId]);

    const runAction = async (label, path, body) => {
      setBusy(true);
      setErr(null);
      setMsg("");
      try {
        await apiJson("POST", path, body);
        setMsg(`${label} queued.`);
        ctx?.onRefresh?.();
      } catch (e) {
        setErr({ kind: "error", message: errMsg(e) });
      } finally {
        setBusy(false);
      }
    };

    const handleEnableOnRunner = async () => {
      if (!machineId || busy || locked || machineUnavailable) return;
      setBusy(true);
      setErr(null);
      setMsg("");
      try {
        const next = [...new Set([...providers, PLUGIN_NAME])];
        await apiJson("PATCH", `/v1/machines/${encodeURIComponent(machineId)}/artifact-plugins`, {
          artifactPlugins: next,
        });
        setMsg(`Enabled ${PLUGIN_NAME} on ${machineName}.`);
        ctx?.onRefresh?.();
      } catch (e) {
        const text = errMsg(e);
        const isUpgrade =
          e?.status === 409 && /upgrade|older version|join\.sh --upgrade/i.test(text);
        let upgradeCommand =
          typeof e?.data?.error?.details?.upgradeCommand === "string"
            ? e.data.error.details.upgradeCommand
            : typeof e?.data?.upgradeCommand === "string"
              ? e.data.upgradeCommand
              : "";
        if (isUpgrade && !upgradeCommand) {
          try {
            const updates = await apiJson("GET", "/v1/system/updates");
            if (typeof updates?.upgradeCommand === "string" && updates.upgradeCommand) {
              upgradeCommand = updates.upgradeCommand;
            }
          } catch {
            // Keep upgrade guidance visible even if /v1/system/updates is unreachable.
          }
        }
        setErr({
          kind: isUpgrade ? "upgrade" : "error",
          message: text,
          ...(upgradeCommand ? { upgradeCommand } : {}),
        });
      } finally {
        setBusy(false);
      }
    };

    const goModels = () => ctx?.navigate?.(`#/plugins/${TAB_ID}`);
    const usedLabel = used > 0 ? formatBytes(used) : "0 MiB";
    const readout = providerEnabled
      ? `${mlArtifacts.length} cached${limit > 0 ? ` · ${usedLabel} / ${formatBytes(limit)}` : ""}`
      : "Provider off on runner";

    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-3", "data-testid": "ml-machine-detail-slot" },
      div(
        "flex flex-wrap items-center justify-between gap-2",
        div(
          "flex min-w-0 flex-wrap items-baseline gap-2.5",
          h("h2", { className: "text-sm font-semibold text-foreground" }, "ML Models & Cache"),
          span("font-mono text-xs text-quiet tabular-nums", readout),
        ),
        div(
          "flex flex-wrap items-center gap-1.5",
          btn("Rescan", {
            variant: "ghost",
            size: "xs",
            disabled: !providerEnabled || busy || !machineId || machineUnavailable,
            onClick: () =>
              void runAction("Scan", `/v1/ml/machines/${encodeURIComponent(machineId)}/scan`, {}),
          }),
          btn("Prune unused", {
            variant: "ghost",
            size: "xs",
            disabled:
              !providerEnabled ||
              busy ||
              !machineId ||
              machineUnavailable ||
              mlArtifacts.length === 0,
            onClick: () => void runAction("Prune", "/v1/ml/cache/prune", { machineId, all: true }),
          }),
          btn("Open Models", { variant: "outline", size: "xs", onClick: goModels }),
        ),
      ),
      providerEnabled &&
        err &&
        h(
          M.Callout,
          { tone: "wrong", eyebrow: "Cache action failed", "data-testid": "ml-cache-action-error" },
          err.message,
        ),
      msg && h("p", { role: "status", className: "text-xs font-medium text-good" }, msg),
      !providerEnabled
        ? h(
            M.Callout,
            {
              tone: err && err.kind !== "upgrade" ? "wrong" : "needs",
              eyebrow: err
                ? err.kind === "upgrade"
                  ? "Runner upgrade required (409)"
                  : "Could not enable provider"
                : "Runner artifact provider disabled",
              "data-testid": err ? "ml-provider-enable-error" : "ml-provider-disabled-callout",
              action:
                err?.kind === "upgrade"
                  ? undefined
                  : btn(
                      busy ? "Enabling…" : locked ? "Locked by host" : `Enable on ${machineName}`,
                      {
                        size: "xs",
                        variant: "default",
                        disabled: busy || locked || !machineId || machineUnavailable,
                        "data-testid": "ml-enable-provider-btn",
                        onClick: () => void handleEnableOnRunner(),
                      },
                    ),
            },
            err
              ? div(
                  "flex flex-col gap-2 text-xs",
                  span(null, err.message),
                  err.kind === "upgrade" &&
                    err.upgradeCommand &&
                    div(
                      "rounded-sm border bg-background px-2.5 py-1.5",
                      h(M.CopyId, { id: err.upgradeCommand, label: "runner upgrade command" }),
                    ),
                )
              : span(
                  "text-xs text-soft",
                  span("font-mono text-foreground", machineName),
                  " does not have ",
                  span("font-mono text-foreground", PLUGIN_NAME),
                  " active in its runner artifact providers, so Control cannot stage or pre-warm pinned URL or Hugging Face mounts on this machine yet.",
                ),
          )
        : mlArtifacts.length === 0
          ? div(
              "border-y border-border py-4 text-xs text-quiet",
              "No ML models cached on ",
              span("font-mono", machineName),
              " yet. Pre-warm weights from the Models catalog or let a run stage them on demand.",
            )
          : h(
              F,
              null,
              div(
                "hidden md:block",
                h(
                  "table",
                  {
                    "aria-label": "Cached ML models on machine",
                    className: "w-full border-collapse border-y border-border text-left text-xs",
                  },
                  h(
                    "thead",
                    { className: "border-b bg-surface-header text-[11.5px] text-quiet" },
                    h(
                      "tr",
                      null,
                      h("th", { className: "px-3 py-2 font-semibold" }, "Model"),
                      h("th", { className: "px-3 py-2 font-semibold" }, "Format"),
                      h("th", { className: "px-3 py-2 font-semibold" }, "Storage"),
                      h("th", { className: "px-3 py-2 text-right font-semibold" }, "Size"),
                    ),
                  ),
                  h(
                    "tbody",
                    { className: "divide-y divide-border" },
                    ...mlArtifacts.map((a) => {
                      const tgt = stgLabel(a.storageTarget ?? a.storage ?? storageTarget);
                      return h(
                        "tr",
                        {
                          key: a.name,
                          tabIndex: 0,
                          onClick: goModels,
                          onKeyDown: (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              goModels();
                            }
                          },
                          className: ROW_CLS,
                        },
                        h(
                          "td",
                          { className: "px-3 py-2.5 font-mono font-semibold text-foreground" },
                          a.name,
                        ),
                        h(
                          "td",
                          { className: "px-3 py-2.5 font-mono text-soft" },
                          fmtLabel(a.format ?? "unknown"),
                        ),
                        h(
                          "td",
                          { className: "px-3 py-2.5 text-soft" },
                          `${tgt} · `,
                          span(
                            a.available === false ? "text-needs" : "text-good",
                            a.available === false ? "Stale" : "Verified",
                          ),
                        ),
                        h(
                          "td",
                          {
                            className:
                              "px-3 py-2.5 text-right font-mono font-semibold text-foreground tabular-nums",
                          },
                          formatBytes(a.sizeBytes ?? 0),
                        ),
                      );
                    }),
                  ),
                ),
              ),
              div(
                "divide-y divide-border border-y border-border md:hidden",
                ...mlArtifacts.map((a) => {
                  const tgt = stgLabel(a.storageTarget ?? a.storage ?? storageTarget);
                  return h(
                    "button",
                    {
                      key: a.name,
                      type: "button",
                      onClick: goModels,
                      className: `flex w-full flex-col gap-1 py-2.5 text-left ${ROW_CLS}`,
                    },
                    div(
                      "flex items-center justify-between gap-2 font-mono text-xs",
                      span("truncate font-semibold text-foreground", a.name),
                      span(
                        "shrink-0 font-semibold text-foreground tabular-nums",
                        formatBytes(a.sizeBytes ?? 0),
                      ),
                    ),
                    div(
                      "font-mono text-[11px] text-quiet",
                      `${fmtLabel(a.format ?? "unknown")} · ${tgt} · ${a.available === false ? "Stale" : "Verified"}`,
                    ),
                  );
                }),
              ),
            ),
    );
  };
}

function makeSetupSection(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;

  return function MlSetupSection({ navigate }) {
    const [settings, setSettings] = useState({
      showNavItem: true,
      defaultStorageTarget: "container_volume",
      maxArtifactCacheGb: 200,
      minFreeDiskGb: 10,
      requireSha256: true,
      autoDiscoverHeartbeat: true,
      scanRoots: [],
    });
    const [tokenInfo, setTokenInfo] = useState({ configured: false });
    const [tokenInput, setTokenInput] = useState("");
    const [ownerLocked, setOwnerLocked] = useState(false);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [note, setNote] = useState("");

    const load = useCallback(async () => {
      try {
        const s = await apiJson("GET", "/v1/plugins/machinelearning-models/settings");
        if (s.settings) {
          setSettings(s.settings);
          rt.setTabNavVisible?.(TAB_ID, Boolean(s.settings.showNavItem));
        }
      } catch (e) {
        setErr(errMsg(e));
      }
      try {
        const t = await apiJson("GET", "/v1/plugins/machinelearning-models/token");
        setTokenInfo(t);
        setOwnerLocked(false);
      } catch (e) {
        if (e?.status === 403) setOwnerLocked(true);
      }
    }, []);

    useEffect(() => {
      void load();
    }, [load]);

    const patchSettings = async (patch) => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        const res = await apiJson("PATCH", "/v1/plugins/machinelearning-models/settings", patch);
        if (res.settings) {
          setSettings(res.settings);
          rt.setTabNavVisible?.(TAB_ID, Boolean(res.settings.showNavItem));
        }
        setNote("Settings saved.");
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const saveToken = async () => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        const res = await apiJson("POST", "/v1/plugins/machinelearning-models/token", {
          token: tokenInput.trim(),
        });
        setTokenInfo(res);
        setTokenInput("");
        setNote("Hugging Face token sealed (AES-256-GCM).");
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const testToken = async () => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        const res = await apiJson(
          "POST",
          "/v1/plugins/machinelearning-models/token/test",
          tokenInput.trim() ? { token: tokenInput.trim() } : {},
        );
        setNote(res.gatedAccessNote || (res.ok ? "Token verified." : "Token rejected."));
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const deleteToken = async () => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        const res = await apiJson("DELETE", "/v1/plugins/machinelearning-models/token");
        setTokenInfo(res);
        setNote("Hugging Face token removed.");
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-6" },
      h(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2" },
        h(
          "p",
          { className: "text-xs text-soft" },
          "Configure Hugging Face access, navigation visibility, and artifact cache budgets.",
        ),
        h(
          M.Act,
          { look: "text", type: "button", onClick: () => navigate?.(`#/plugins/${TAB_ID}`) },
          "Open Models catalog →",
        ),
      ),
      err && h(M.Wrong, { said: err }),
      note && h("p", { role: "status", className: "text-xs font-medium text-good" }, note),
      h(
        M.Group,
        {
          title: "Navigation & Workspace",
          about: "Hide 'Models' from the left sidebar without disabling the plugin.",
        },
        h(
          "div",
          { className: "flex items-center justify-between gap-3" },
          h("span", { className: "text-sm text-foreground" }, "Show 'Models' in left navigation"),
          P?.Switch
            ? h(P.Switch, {
                "aria-label": "Show 'Models' in left navigation",
                checked: Boolean(settings.showNavItem),
                disabled: busy,
                onCheckedChange: (next) => void patchSettings({ showNavItem: Boolean(next) }),
              })
            : h(
                M.Act,
                {
                  type: "button",
                  disabled: busy,
                  onClick: () => void patchSettings({ showNavItem: !settings.showNavItem }),
                },
                settings.showNavItem ? "Shown" : "Hidden",
              ),
        ),
      ),
      M.Callout &&
        h(
          M.Callout,
          {
            tone: "info",
            dismissible: true,
            dismissKey: "ml-setup-access-note",
            restoreLabel: "Show access note",
            "data-testid": "ml-setup-access-callout",
            title: "Public repos need zero tokens",
          },
          "Public Hugging Face repositories and direct HTTPS weights stage without credentials. Gated or private repository tokens require an owner browser session, are sealed with AES-256-GCM on Control, and never enter NATS or execution containers.",
        ),
      h(
        M.Group,
        {
          title: "Hugging Face Access (Gated Repos)",
          about:
            "Sealed with AES-256-GCM on Control. Raw tokens never leave Control or enter NATS/containers.",
        },
        ownerLocked
          ? h(
              "p",
              { className: "text-xs text-quiet" },
              "Owner browser session required to configure or rotate Hugging Face tokens.",
            )
          : h(
              "div",
              { className: "flex flex-col gap-3" },
              h(
                "p",
                { className: "text-xs text-soft" },
                tokenInfo.configured
                  ? `Configured (${tokenInfo.hint ?? "hf_••••••••"})`
                  : "No token configured (public repos work without a token).",
              ),
              h(
                M.Field,
                {
                  label: "Hugging Face read token",
                  help: "Stored strictly in thermite_secrets via owner-only endpoint.",
                },
                h(M.TextInput, {
                  type: "password",
                  value: tokenInput,
                  placeholder: "hf_...",
                  onChange: (e) => setTokenInput(e.target.value),
                }),
              ),
              h(
                M.Acts,
                null,
                h(
                  M.Act,
                  {
                    look: "main",
                    type: "button",
                    disabled: busy || !tokenInput.trim(),
                    onClick: () => void saveToken(),
                  },
                  "Save token",
                ),
                h(
                  M.Act,
                  { type: "button", disabled: busy, onClick: () => void testToken() },
                  "Test",
                ),
                tokenInfo.configured &&
                  h(
                    M.Act,
                    {
                      look: "red",
                      type: "button",
                      disabled: busy,
                      onClick: () => void deleteToken(),
                    },
                    "Remove",
                  ),
              ),
            ),
      ),
      h(
        M.Group,
        {
          title: "Artifact Cache & Verification",
          about: "Separate from the 40 GiB OCI container image cache.",
        },
        h(
          M.Field,
          {
            label: "Max artifact cache per runner (GiB)",
            help: "Separate per-runner GiB budget for ML weights (isolated from the 40 GiB OCI image cache).",
          },
          h(M.TextInput, {
            type: "number",
            value: String(settings.maxArtifactCacheGb),
            onChange: (e) =>
              setSettings({ ...settings, maxArtifactCacheGb: Number(e.target.value) || 200 }),
          }),
        ),
        h(
          "div",
          { className: "flex items-center justify-between gap-3" },
          h(
            "span",
            { className: "text-sm text-foreground" },
            "Require SHA-256 verification before mount",
          ),
          P?.Switch
            ? h(P.Switch, {
                "aria-label": "Require SHA-256 verification before mount",
                checked: Boolean(settings.requireSha256),
                disabled: busy,
                onCheckedChange: (next) => void patchSettings({ requireSha256: Boolean(next) }),
              })
            : h(
                M.Act,
                {
                  type: "button",
                  disabled: busy,
                  onClick: () => void patchSettings({ requireSha256: !settings.requireSha256 }),
                },
                settings.requireSha256 ? "Required" : "Optional",
              ),
        ),
        h(
          M.Acts,
          null,
          h(
            M.Act,
            {
              look: "main",
              type: "button",
              disabled: busy,
              onClick: () =>
                void patchSettings({
                  maxArtifactCacheGb: settings.maxArtifactCacheGb,
                  requireSha256: settings.requireSha256,
                }),
            },
            "Save cache policy",
          ),
        ),
      ),
    );
  };
}

export function registerMachineLearningModelsUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};

  const Workspace = makeModelsWorkspace(rt);
  const RuntimeArtifacts = makeRuntimeArtifactsSlot(rt);
  const MachineSummary = makeMachineSummarySlot(rt);
  const MachineDetail = makeMachineDetailSlot(rt);
  const Setup = makeSetupSection(rt);

  const cleanups = [];
  if (typeof rt.registerTab === "function") {
    cleanups.push(
      rt.registerTab({
        id: TAB_ID,
        label: "Models",
        pluginName: PLUGIN_NAME,
        layout: "workbench",
        showInNav: true,
        render: (c) => rt.React.createElement(Workspace, c),
      }),
    );
  }
  if (typeof rt.registerSlot === "function") {
    cleanups.push(
      rt.registerSlot({
        id: "ml-models-runtime-artifacts",
        slot: "runtime.artifacts",
        label: "Model artifacts & weights",
        pluginName: PLUGIN_NAME,
        order: 10,
        render: (c) => rt.React.createElement(RuntimeArtifacts, c),
      }),
      rt.registerSlot({
        id: "ml-models-compute-summary",
        slot: "compute.machine.summary",
        pluginName: PLUGIN_NAME,
        order: 10,
        render: (c) => rt.React.createElement(MachineSummary, c),
      }),
      rt.registerSlot({
        id: "ml-models-compute-detail",
        slot: "compute.machine.detail",
        label: "ML Models & Cache",
        pluginName: PLUGIN_NAME,
        order: 10,
        render: (c) => rt.React.createElement(MachineDetail, c),
      }),
      rt.registerSlot({
        id: SETUP_SLOT_ID,
        slot: "setup.section",
        label: "ML Models",
        pluginName: PLUGIN_NAME,
        order: 40,
        render: (c) => rt.React.createElement(Setup, c),
      }),
    );
  }

  // Hydrate persisted showNavItem preference immediately on registration so hiding
  // 'Models' from the left sidebar survives full page refreshes without visiting Setup.
  let disposed = false;
  if (typeof window !== "undefined" && typeof fetch === "function") {
    void apiJson("GET", "/v1/plugins/machinelearning-models/settings")
      .then((res) => {
        if (disposed) return;
        if (res?.settings && typeof res.settings.showNavItem === "boolean") {
          rt.setTabNavVisible?.(TAB_ID, res.settings.showNavItem);
        }
      })
      .catch(() => {
        // Non-fatal on unauthenticated boot; Setup section hydrates once signed in.
      });
  }

  return () => {
    disposed = true;
    for (const fn of cleanups) fn();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerMachineLearningModelsUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
