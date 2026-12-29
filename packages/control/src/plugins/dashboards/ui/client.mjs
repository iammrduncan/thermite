// Zero-bare-import browser ESM module served at /v1/plugins/dashboards/ui.js.
// Consumes React, Magnesium parts/primitives, lazy magnesium.loadCharts(), client, and registerTab
// from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "dashboards";
const TAB_ID = "dashboards";

const TIME_RANGE_OPTIONS = [
  { value: "15m", label: "Last 15m", ms: 15 * 60_000 },
  { value: "1h", label: "Last 1h", ms: 60 * 60_000 },
  { value: "6h", label: "Last 6h", ms: 6 * 60 * 60_000 },
  { value: "24h", label: "Last 24h", ms: 24 * 60 * 60_000 },
  { value: "7d", label: "Last 7d", ms: 7 * 24 * 60 * 60_000 },
  { value: "14d", label: "Last 14d", ms: 14 * 24 * 60 * 60_000 },
  { value: "30d", label: "Last 30d", ms: 30 * 24 * 60 * 60_000 },
];

const TIME_RANGE_MS = Object.fromEntries(TIME_RANGE_OPTIONS.map((o) => [o.value, o.ms]));

const DATASET_OPTIONS = [
  { value: "llm_requests", label: "LLM requests" },
  { value: "attempts", label: "Attempts" },
  { value: "logs", label: "Logs" },
  { value: "events", label: "Domain events" },
  { value: "machines", label: "Machines & GPUs" },
];

const DATASET_MEASURES = {
  llm_requests: [
    { value: "cost_usd", label: "Cost (USD)", unit: "usd" },
    { value: "total_tokens", label: "Total tokens", unit: "tokens" },
    { value: "tokens_in", label: "Input tokens", unit: "tokens" },
    { value: "tokens_out", label: "Output tokens", unit: "tokens" },
    { value: "cache_read_tokens", label: "Cache read tokens", unit: "tokens" },
    { value: "duration_ms", label: "Latency (ms)", unit: "ms" },
    { value: "ttft_ms", label: "TTFT (ms)", unit: "ms" },
  ],
  attempts: [
    { value: "", label: "Attempt count", unit: "" },
    { value: "primary_metric", label: "Primary metric", unit: "" },
    { value: "score", label: "Score", unit: "" },
    { value: "metric_delta", label: "Metric delta", unit: "" },
    { value: "cost_usd", label: "Cost (USD)", unit: "usd" },
  ],
  logs: [
    { value: "", label: "Log line count", unit: "" },
    { value: "line_count", label: "Line count", unit: "" },
    { value: "byte_count", label: "Bytes", unit: "bytes" },
  ],
  events: [{ value: "", label: "Event count", unit: "" }],
  machines: [
    { value: "val_avg", label: "Mean sample value", unit: "" },
    { value: "val_max", label: "Peak sample value", unit: "" },
    { value: "val_min", label: "Min sample value", unit: "" },
    { value: "val_sum", label: "Sum of samples", unit: "" },
    { value: "sample_count", label: "Sample count", unit: "" },
  ],
};

const DATASET_DIMENSIONS = {
  llm_requests: [
    { value: "model", label: "Model" },
    { value: "provider", label: "Provider" },
    { value: "run_id", label: "Run" },
    { value: "role", label: "Agent role" },
    { value: "status", label: "Status" },
    { value: "outcome", label: "Outcome" },
    { value: "none", label: "None (overall)" },
  ],
  attempts: [
    { value: "run_id", label: "Run" },
    { value: "outcome", label: "Outcome" },
    { value: "status", label: "Status" },
    { value: "model", label: "Model" },
    { value: "lane_id", label: "Lane" },
    { value: "none", label: "None (overall)" },
  ],
  logs: [
    { value: "stream", label: "Stream" },
    { value: "level", label: "Level" },
    { value: "source", label: "Source" },
    { value: "run_id", label: "Run" },
    { value: "machine_id", label: "Machine" },
    { value: "none", label: "None (overall)" },
  ],
  events: [
    { value: "source", label: "Event type" },
    { value: "run_id", label: "Run" },
    { value: "machine_id", label: "Machine" },
    { value: "outcome", label: "Outcome" },
    { value: "none", label: "None (overall)" },
  ],
  machines: [
    { value: "machine_id", label: "Machine" },
    { value: "source", label: "Metric" },
    { value: "run_id", label: "Run" },
    { value: "status", label: "Status" },
    { value: "none", label: "None (overall)" },
  ],
};

const TABLE_COLUMN_OPTIONS = [
  { id: "time", label: "Time" },
  { id: "source", label: "Source / Model" },
  { id: "run", label: "Run" },
  { id: "metrics", label: "Tokens / Status" },
  { id: "content", label: "Content preview" },
];

const BUILTIN_VIEW_PRESETS = [
  { id: "preset-llm", label: "LLM requests (source:llm_request)", query: "source:llm_request" },
  { id: "preset-errors", label: "Errors & warnings (level:error,warn)", query: "level:error,warn" },
  { id: "preset-stderr", label: "Stderr output (stream:stderr)", query: "stream:stderr" },
  { id: "preset-all", label: "All activity (unfiltered)", query: "" },
  { id: "custom", label: "Custom query", query: "" },
];

const AGG_OPTIONS = [
  { value: "sum", label: "sum" },
  { value: "count", label: "count" },
  { value: "avg", label: "avg" },
  { value: "p50", label: "p50" },
  { value: "p95", label: "p95" },
  { value: "min", label: "min" },
  { value: "max", label: "max" },
];

const BUCKET_OPTIONS = [
  { value: "", label: "Auto" },
  { value: "60", label: "1 min" },
  { value: "300", label: "5 min" },
  { value: "900", label: "15 min" },
  { value: "3600", label: "1 hour" },
  { value: "21600", label: "6 hours" },
  { value: "86400", label: "1 day" },
];

let cachedChartsMod = null;
let cachedChartsPromise = null;

function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

function is403(e) {
  return e?.code === "FORBIDDEN" || e?.status === 403;
}

function defaultBucketSecForWindow(win) {
  if (win === "15m" || win === "1h") return 60;
  if (win === "6h") return 300;
  if (win === "24h") return 3600;
  if (win === "7d") return 21_600;
  return 86_400;
}

const METRIC_SOURCE_LABELS = {
  gpu_util_pct: "GPU / Device Util",
  gpu_mem_bytes: "Memory Used",
  gpu_temp_c: "GPU Temp",
  active_jobs: "Active Jobs",
};

const METRIC_SOURCE_UNITS = {
  gpu_util_pct: "%",
  gpu_mem_bytes: "bytes",
  gpu_temp_c: "°C",
  active_jobs: "",
};

const COLUMN_LABELS = {
  machine_id: "Machine",
  run_id: "Run",
  campaign_id: "Campaign",
  model: "Model",
  provider: "Provider",
  source: "Metric",
  level: "Level",
  outcome: "Outcome",
  stream: "Stream",
  cost_usd: "Spend",
  total_tokens: "Total Tokens",
  tokens_in: "Input",
  tokens_out: "Output",
  cache_read_tokens: "Cached",
  p95_ms: "p95",
  p50_ms: "p50",
  requests: "Requests",
  attempts: "Attempts",
  failed_attempts: "Failed",
  error_lines: "Errors/Warns",
  lines: "Lines",
  avg_pct: "Mean",
  peak_pct: "Peak",
  avg_bytes: "Mean",
  peak_bytes: "Peak",
  avg_c: "Mean",
  peak_c: "Peak",
  avg_val: "Mean",
  peak_val: "Peak",
  min_val: "Min",
  samples: "Samples",
};

function formatColumnLabel(key) {
  return COLUMN_LABELS[key] || key.replaceAll("_", " ");
}

function inferMeasureUnit(alias, widgetUnit, row) {
  if (alias === "samples" || alias === "requests" || alias === "attempts" || alias === "lines") {
    return "";
  }
  if (row && typeof row.source === "string" && row.source in METRIC_SOURCE_UNITS) {
    return METRIC_SOURCE_UNITS[row.source];
  }
  if (alias === "cost_usd" || alias.endsWith("_usd")) return "usd";
  if (alias.endsWith("_ms")) return "ms";
  if (alias.endsWith("_bytes")) return "bytes";
  if (alias.endsWith("_pct")) return "%";
  if (alias.endsWith("_c")) return "°C";
  if (alias.includes("token")) return "tokens";
  return widgetUnit || "";
}

export function buildDashboardLabelMaps({ machines, runs, campaigns, providers } = {}) {
  const machineNameById = {};
  if (Array.isArray(machines)) {
    for (const m of machines) {
      if (m?.machineId && m?.name) machineNameById[m.machineId] = m.name;
    }
  }
  const campaignNameById = {};
  if (Array.isArray(campaigns)) {
    for (const c of campaigns) {
      const cid = c?.campaignId || c?.id;
      const cname = typeof c?.name === "string" ? c.name.trim() : "";
      if (cid && cname) campaignNameById[cid] = cname;
    }
  }
  const runNameById = {};
  if (Array.isArray(runs)) {
    const baseNameCounts = new Map();
    const entries = [];
    for (const r of runs) {
      if (!r?.runId) continue;
      const rawName =
        (typeof r.campaignName === "string" && r.campaignName.trim()) ||
        (typeof r.name === "string" && r.name.trim()) ||
        (r.campaignId && campaignNameById[r.campaignId]) ||
        "";
      if (r.campaignId && rawName && !campaignNameById[r.campaignId]) {
        campaignNameById[r.campaignId] = rawName;
      }
      if (rawName) {
        baseNameCounts.set(rawName, (baseNameCounts.get(rawName) || 0) + 1);
      }
      entries.push({ runId: r.runId, rawName, campaignId: r.campaignId });
    }
    for (const { runId, rawName, campaignId } of entries) {
      if (rawName) {
        const dupCount = baseNameCounts.get(rawName) || 0;
        const shortId = runId.length > 4 ? runId.slice(-4) : runId;
        runNameById[runId] = dupCount > 1 ? `${rawName} (${shortId})` : rawName;
      } else if (campaignId && campaignNameById[campaignId]) {
        runNameById[runId] = campaignNameById[campaignId];
      } else {
        runNameById[runId] = runId;
      }
    }
  }
  const providerNameById = {};
  if (Array.isArray(providers)) {
    for (const p of providers) {
      if (p?.id && typeof p?.name === "string" && p.name.trim()) {
        providerNameById[p.id] = p.name.trim();
      }
    }
  }
  return { machineNameById, runNameById, campaignNameById, providerNameById };
}

export function formatDimensionValue(dim, raw, labelMaps) {
  if (raw === null || raw === undefined || raw === "") return "—";
  const s = String(raw);
  if (dim === "machine_id" && labelMaps?.machineNameById?.[s]) {
    return labelMaps.machineNameById[s];
  }
  if (dim === "run_id") {
    if (labelMaps?.runNameById?.[s]) return labelMaps.runNameById[s];
    if (s === "thermy") return "Thermy";
  }
  if (dim === "role" && s === "thermy") {
    return "Thermy";
  }
  if (dim === "campaign_id" && labelMaps?.campaignNameById?.[s]) {
    return labelMaps.campaignNameById[s];
  }
  if (dim === "provider" && labelMaps?.providerNameById?.[s]) {
    return labelMaps.providerNameById[s];
  }
  if (dim === "source" && METRIC_SOURCE_LABELS[s]) {
    return METRIC_SOURCE_LABELS[s];
  }
  return s;
}

function formatMetricValue(val, unit) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  if (unit === "usd") {
    const abs = Math.abs(n);
    if (abs >= 100) return `$${n.toFixed(0)}`;
    if (abs > 0 && abs < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }
  if (unit === "%") {
    return `${Number(n.toFixed(1))}%`;
  }
  if (unit === "°C" || unit === "c") {
    return `${Math.round(n)}°C`;
  }
  if (unit === "ms") {
    if (Math.abs(n) >= 10_000) return `${(n / 1000).toFixed(1)}s`;
    if (Math.abs(n) >= 1_000) return `${(n / 1000).toFixed(2)}s`;
    return `${Math.round(n).toLocaleString("en-US")} ms`;
  }
  if (unit === "bytes") {
    const abs = Math.abs(n);
    if (abs >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
    if (abs >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
    if (abs >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${Math.round(n)} B`;
  }
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (Number.isInteger(n)) return n.toLocaleString("en-US");
  return Number(n.toFixed(2)).toLocaleString("en-US");
}

function formatShortTime(tsMs, includeDate) {
  if (!Number.isFinite(Number(tsMs))) return "—";
  const d = new Date(Number(tsMs));
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  if (includeDate) {
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    const da = String(d.getDate()).padStart(2, "0");
    return `${mo}-${da} ${hh}:${mm}`;
  }
  return `${hh}:${mm}:${ss}`;
}

function formatBucketLabel(bucketMs, win) {
  if (!Number.isFinite(Number(bucketMs))) return "—";
  const d = new Date(Number(bucketMs));
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (win === "7d" || win === "14d" || win === "30d") {
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    const da = String(d.getDate()).padStart(2, "0");
    return `${mo}-${da} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

function formatUpdatedAt(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "Updated just now";
  if (diffSec < 3600) return `Updated ${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `Updated ${Math.floor(diffSec / 3600)}h ago`;
  return `Updated ${Math.floor(diffSec / 86_400)}d ago`;
}

function formatWidgetSubtitle(w) {
  if (w.subtitle) return w.subtitle;
  if (w.type === "table" && w.tableMode === "query") {
    const q = (w.explorerQuery || "").trim() || "all activity";
    const limit = w.rowLimit ?? 20;
    const sortLabel =
      w.rowSort === "oldest" ? "oldest" : w.rowSort === "slowest" ? "slowest" : "newest";
    return `Explorer query · ${q} · limit ${limit} (${sortLabel})`;
  }
  const m = w.measures?.[0];
  const mText = m ? `${m.agg}(${m.field || "*"})` : "count(*)";
  const grp = w.groupBy?.length ? ` by ${w.groupBy.join(", ")}` : "";
  return `${w.dataset} · ${mText}${grp}`;
}

const SEMANTIC_TONE_DIMENSIONS = new Set(["outcome", "status", "level"]);

function toneForCategory(dim, rawLabel) {
  if (!SEMANTIC_TONE_DIMENSIONS.has(dim)) return undefined;
  const s = String(rawLabel || "").toLowerCase();
  if (
    s.includes("improve") ||
    s.includes("promot") ||
    s === "ok" ||
    s === "pass" ||
    s === "clean"
  ) {
    return "ok";
  }
  if (s.includes("fail") || s.includes("error") || s.includes("reject") || s.includes("crash")) {
    return "wrong";
  }
  if (
    s.includes("warn") ||
    s.includes("hold") ||
    s.includes("discard") ||
    s.includes("need") ||
    s.includes("regress")
  ) {
    return "needs";
  }
  if (s.includes("run") || s.includes("work") || s.includes("pend")) {
    return "working";
  }
  return undefined;
}

function buildExplorerDrillHash(key, value, extraSource) {
  if (!value && !extraSource) return "#/explorer";
  const directMap = {
    run: "run",
    run_id: "run",
    campaign: "campaign",
    campaign_id: "campaign",
    attempt: "attempt",
    attempt_id: "attempt",
    job: "job",
    job_id: "job",
    step: "step",
    step_id: "step",
    source: "source",
    stream: "stream",
    level: "level",
    model: "model",
    provider: "provider",
    request: "request",
    outcome: "outcome",
  };
  const params = new URLSearchParams();
  const mapped = key ? directMap[key] : undefined;
  if (mapped && value) {
    params.set(mapped, value);
    if (extraSource && mapped !== "source" && mapped !== "request") {
      params.set("source", extraSource);
    }
  } else if (key && value) {
    const qKey = key === "machine_id" ? "machine" : key === "lane_id" ? "lane" : key;
    const parts = [`${qKey}:${value}`];
    if (extraSource) parts.unshift(`source:${extraSource}`);
    params.set("q", parts.join(" "));
  } else if (extraSource) {
    params.set("source", extraSource);
  }
  const qs = params.toString();
  return qs ? `#/explorer?${qs}` : "#/explorer";
}

function readDashboardQueryParam(ctxQuery) {
  const tryParse = (raw) => {
    if (!raw || typeof raw !== "string") return "";
    const qs = raw.startsWith("?") ? raw.slice(1) : raw;
    try {
      return new URLSearchParams(qs).get("dashboard")?.trim() || "";
    } catch {
      return "";
    }
  };
  const fromCtx = tryParse(ctxQuery);
  if (fromCtx) return fromCtx;
  if (typeof window !== "undefined" && typeof window.location?.hash === "string") {
    const qIdx = window.location.hash.indexOf("?");
    if (qIdx >= 0) return tryParse(window.location.hash.slice(qIdx + 1));
  }
  return "";
}

function makeIcons(rt) {
  const h = rt.React.createElement;
  const provided = rt.icons || {};
  const svgIcon = (paths) =>
    function Icon({ className }) {
      return h(
        "svg",
        {
          xmlns: "http://www.w3.org/2000/svg",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          className: className || "size-3.5",
        },
        ...paths.map((p, idx) =>
          p.tag === "rect"
            ? h("rect", { key: idx, ...p.attrs })
            : p.tag === "circle"
              ? h("circle", { key: idx, ...p.attrs })
              : p.tag === "line"
                ? h("line", { key: idx, ...p.attrs })
                : h("path", { key: idx, d: p.d }),
        ),
      );
    };

  return {
    LayoutDashboard:
      provided.LayoutDashboardIcon ||
      provided.LayoutDashboard ||
      svgIcon([
        { tag: "rect", attrs: { width: "7", height: "9", x: "3", y: "3", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "5", x: "14", y: "3", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "9", x: "14", y: "12", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "5", x: "3", y: "16", rx: "1" } },
      ]),
    LayoutGrid:
      provided.LayoutGridIcon ||
      provided.LayoutGrid ||
      svgIcon([
        { tag: "rect", attrs: { width: "7", height: "7", x: "3", y: "3", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "7", x: "14", y: "3", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "7", x: "14", y: "14", rx: "1" } },
        { tag: "rect", attrs: { width: "7", height: "7", x: "3", y: "14", rx: "1" } },
      ]),
    Lock:
      provided.LockIcon ||
      provided.Lock ||
      svgIcon([
        { tag: "rect", attrs: { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2" } },
        { d: "M7 11V7a5 5 0 0 1 10 0v4" },
      ]),
    Copy:
      provided.CopyIcon ||
      provided.Copy ||
      svgIcon([
        { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
        { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" },
      ]),
    Plus: provided.PlusIcon || provided.Plus || svgIcon([{ d: "M5 12h14" }, { d: "M12 5v14" }]),
    Pencil:
      provided.PencilIcon ||
      provided.Pencil ||
      svgIcon([
        {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        },
      ]),
    Trash2:
      provided.Trash2Icon ||
      provided.Trash2 ||
      svgIcon([
        { d: "M3 6h18" },
        { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" },
        { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" },
      ]),
    Check: provided.CheckIcon || provided.Check || svgIcon([{ d: "M20 6 9 17l-5-5" }]),
    ArrowLeft:
      provided.ArrowLeftIcon ||
      provided.ArrowLeft ||
      svgIcon([{ d: "m12 19-7-7 7-7" }, { d: "M19 12H5" }]),
    ArrowRight:
      provided.ArrowRightIcon ||
      provided.ArrowRight ||
      svgIcon([{ d: "M5 12h14" }, { d: "m12 5 7 7-7 7" }]),
    GripVertical:
      provided.GripVerticalIcon ||
      provided.GripVertical ||
      svgIcon([
        { tag: "circle", attrs: { cx: "9", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "9", cy: "5", r: "1" } },
        { tag: "circle", attrs: { cx: "9", cy: "19", r: "1" } },
        { tag: "circle", attrs: { cx: "15", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "15", cy: "5", r: "1" } },
        { tag: "circle", attrs: { cx: "15", cy: "19", r: "1" } },
      ]),
    MoreHorizontal:
      provided.MoreHorizontalIcon ||
      provided.MoreHorizontal ||
      svgIcon([
        { tag: "circle", attrs: { cx: "12", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "19", cy: "12", r: "1" } },
        { tag: "circle", attrs: { cx: "5", cy: "12", r: "1" } },
      ]),
    RefreshCw:
      provided.RefreshCwIcon ||
      provided.RefreshCw ||
      svgIcon([
        { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" },
        { d: "M21 3v5h-5" },
        { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" },
        { d: "M8 16H3v5" },
      ]),
  };
}

function useLazyCharts(rt) {
  const { useState, useEffect } = rt.React;
  const loader = rt.magnesium?.loadCharts;
  const [state, setState] = useState(() => ({
    Chart: cachedChartsMod?.Chart || null,
    loading: !cachedChartsMod && typeof loader === "function",
    error: "",
  }));

  useEffect(() => {
    if (cachedChartsMod?.Chart || typeof loader !== "function") return;
    let alive = true;
    if (!cachedChartsPromise) {
      cachedChartsPromise = Promise.resolve(loader()).then((mod) => {
        cachedChartsMod = mod;
        return mod;
      });
    }
    cachedChartsPromise
      .then((mod) => {
        if (!alive) return;
        setState({ Chart: mod?.Chart || null, loading: false, error: "" });
      })
      .catch((e) => {
        cachedChartsPromise = null;
        if (!alive) return;
        setState({ Chart: null, loading: false, error: errMsg(e) });
      });
    return () => {
      alive = false;
    };
  }, [loader]);

  return state;
}

function useIsDesktop(rt) {
  const { useState, useEffect } = rt.React;
  const [desktop, setDesktop] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(min-width: 768px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const sync = () => setDesktop(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  return desktop;
}

const ANALYTICS_MAX_MEASURES = 6;
const TIME_RANGE_DEBOUNCE_MS = 150;
const LABEL_MAPS_TTL_MS = 60_000;
const labelMapsSessionCache = new WeakMap();

function isAbortError(err) {
  if (!err || typeof err !== "object") return false;
  return err.name === "AbortError" || err.code === "ABORT_ERR";
}

function makeAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isCoalescableStatSpec(spec, maxMeasures = ANALYTICS_MAX_MEASURES) {
  if (!spec || typeof spec !== "object") return false;
  if (!Array.isArray(spec.measures) || spec.measures.length === 0) return false;
  if (spec.measures.length > maxMeasures) return false;
  if (Array.isArray(spec.groupBy) && spec.groupBy.length > 0) return false;
  if (spec.timeBucketSec !== undefined) return false;
  if (Array.isArray(spec.orderBy) && spec.orderBy.length > 0) return false;
  return true;
}

/**
 * Coalesces identical-dataset `groupBy: []` stat queries submitted in the same render/microtask
 * tick into a single `analytics.query` call (up to `maxMeasures`, default 6) and projects each
 * caller's requested measure aliases back from the shared response.
 */
export function createStatQueryBatcher(client, opts) {
  const maxMeasures = Math.max(1, Number(opts?.maxMeasures) || ANALYTICS_MAX_MEASURES);
  let pending = [];
  let flushScheduled = false;

  function flush() {
    flushScheduled = false;
    const wave = pending;
    pending = [];
    if (wave.length === 0) return;

    const groups = new Map();
    for (const entry of wave) {
      if (entry.aborted || entry.signal?.aborted) {
        entry.cleanupAbort?.();
        entry.reject(makeAbortError());
        continue;
      }
      const key = JSON.stringify({
        dataset: entry.spec.dataset,
        timeRange: entry.spec.timeRange ?? "",
        filters: entry.spec.filters ?? [],
      });
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(entry);
    }

    for (const entries of groups.values()) {
      // Pack entries into chunks whose deduplicated measure count stays <= maxMeasures.
      const chunks = [];
      for (const entry of entries) {
        let placed = false;
        for (const chunk of chunks) {
          const nextSigs = new Set(chunk.measureSigs);
          for (const m of entry.spec.measures) {
            nextSigs.add(`${m.agg}:${m.field ?? ""}`);
          }
          if (nextSigs.size <= maxMeasures) {
            chunk.entries.push(entry);
            chunk.measureSigs = nextSigs;
            placed = true;
            break;
          }
        }
        if (!placed) {
          const sigs = new Set();
          for (const m of entry.spec.measures) {
            sigs.add(`${m.agg}:${m.field ?? ""}`);
          }
          chunks.push({ entries: [entry], measureSigs: sigs });
        }
      }

      for (const chunk of chunks) {
        const mergedMeasures = [];
        const sigToAlias = new Map();
        const usedAliases = new Set();
        const entryAliasMaps = new Map();

        let synthIdx = 0;
        const nextSyntheticAlias = () => {
          while (usedAliases.has(`m_${synthIdx}`)) synthIdx += 1;
          const alias = `m_${synthIdx}`;
          synthIdx += 1;
          return alias;
        };

        for (const entry of chunk.entries) {
          const map = [];
          for (const m of entry.spec.measures) {
            const sig = `${m.agg}:${m.field ?? ""}`;
            let resolvedAlias = sigToAlias.get(sig);
            if (!resolvedAlias) {
              resolvedAlias = m.alias && !usedAliases.has(m.alias) ? m.alias : nextSyntheticAlias();
              usedAliases.add(resolvedAlias);
              sigToAlias.set(sig, resolvedAlias);
              mergedMeasures.push({
                agg: m.agg,
                ...(m.field !== undefined ? { field: m.field } : {}),
                alias: resolvedAlias,
              });
            }
            map.push({ requested: m.alias, resolved: resolvedAlias });
          }
          entryAliasMaps.set(entry, map);
        }

        const firstSpec = chunk.entries[0].spec;
        const mergedSpec = {
          dataset: firstSpec.dataset,
          measures: mergedMeasures,
          groupBy: [],
          filters: firstSpec.filters || [],
          orderBy: [],
          limit: firstSpec.limit ?? 1,
          ...(firstSpec.timeRange !== undefined ? { timeRange: firstSpec.timeRange } : {}),
          ...(firstSpec.fromMs !== undefined ? { fromMs: firstSpec.fromMs } : {}),
          ...(firstSpec.toMs !== undefined ? { toMs: firstSpec.toMs } : {}),
        };

        const batchAc = typeof AbortController === "function" ? new AbortController() : null;
        const chunkState = { activeCount: chunk.entries.length, ac: batchAc };
        for (const entry of chunk.entries) {
          entry.chunkState = chunkState;
        }

        const callOpts = batchAc ? { signal: batchAc.signal } : undefined;
        Promise.resolve(client.call("analytics.query", mergedSpec, callOpts))
          .then((res) => {
            const sharedRows = Array.isArray(res?.rows) ? res.rows : [];
            for (const entry of chunk.entries) {
              if (entry.aborted || entry.signal?.aborted) continue;
              entry.cleanupAbort?.();
              const aliasMap = entryAliasMaps.get(entry) || [];
              const projectedRows = sharedRows.map((row) => {
                const nextRow = {};
                for (const { requested, resolved } of aliasMap) {
                  if (row && Object.hasOwn(row, resolved)) {
                    nextRow[requested] = row[resolved];
                  }
                }
                return nextRow;
              });
              entry.resolve({ ...res, rows: projectedRows });
            }
          })
          .catch((err) => {
            for (const entry of chunk.entries) {
              if (entry.aborted || entry.signal?.aborted) continue;
              entry.cleanupAbort?.();
              entry.reject(err);
            }
          });
      }
    }
  }

  return {
    query(spec, callOpts) {
      const signal = callOpts?.signal;
      if (!isCoalescableStatSpec(spec, maxMeasures)) {
        return client.call("analytics.query", spec, signal ? { signal } : undefined);
      }
      if (signal?.aborted) {
        return Promise.reject(makeAbortError());
      }
      return new Promise((resolve, reject) => {
        const entry = {
          spec,
          signal,
          resolve,
          reject,
          aborted: false,
          chunkState: null,
          cleanupAbort: null,
        };
        if (signal && typeof signal.addEventListener === "function") {
          const onAbort = () => {
            if (entry.aborted) return;
            entry.aborted = true;
            entry.cleanupAbort?.();
            if (entry.chunkState) {
              entry.chunkState.activeCount -= 1;
              if (entry.chunkState.activeCount <= 0) {
                entry.chunkState.ac?.abort();
              }
            }
            reject(makeAbortError());
          };
          signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () => {
            signal.removeEventListener("abort", onAbort);
            entry.cleanupAbort = null;
          };
        }
        pending.push(entry);
        if (!flushScheduled) {
          flushScheduled = true;
          queueMicrotask(flush);
        }
      });
    },
  };
}

/**
 * Loads and session-caches run/campaign/machine/provider label lookup maps using lightweight
 * `runs.list({ limit: 200, includeCost: false })` and `campaigns.list({ includeYaml: false })`.
 */
export function loadDashboardLabelMaps(client, opts) {
  const force = Boolean(opts?.force);
  const nowMs = typeof opts?.nowMs === "number" ? opts.nowMs : Date.now();
  const ttlMs = typeof opts?.ttlMs === "number" ? opts.ttlMs : LABEL_MAPS_TTL_MS;
  const canCache = Boolean(client && typeof client === "object");
  const existing = canCache ? labelMapsSessionCache.get(client) : undefined;

  if (existing && !force) {
    if (existing.maps && nowMs - existing.fetchedAtMs < ttlMs) {
      return Promise.resolve(existing.maps);
    }
    if (existing.promise) {
      return existing.promise;
    }
  }

  const req = Promise.allSettled([
    client.call("machines.list", {}),
    client.call("runs.list", { limit: 200, includeCost: false }),
    client.call("campaigns.list", { includeYaml: false }),
    client.call("providers.list", {}),
  ]).then(([machinesRes, runsRes, campaignsRes, providersRes]) => {
    const maps = buildDashboardLabelMaps({
      machines: machinesRes.status === "fulfilled" ? machinesRes.value?.machines : undefined,
      runs: runsRes.status === "fulfilled" ? runsRes.value?.runs : undefined,
      campaigns: campaignsRes.status === "fulfilled" ? campaignsRes.value?.campaigns : undefined,
      providers: providersRes.status === "fulfilled" ? providersRes.value?.providers : undefined,
    });
    if (canCache) {
      labelMapsSessionCache.set(client, {
        maps,
        fetchedAtMs: typeof opts?.nowMs === "number" ? opts.nowMs : Date.now(),
        promise: null,
      });
    }
    return maps;
  });

  if (canCache) {
    labelMapsSessionCache.set(client, {
      maps: existing?.maps ?? null,
      fetchedAtMs: existing?.fetchedAtMs ?? 0,
      promise: req,
    });
  }
  return req;
}

function makeDashboardsWorkbench(rt) {
  const { createElement: h, useState, useEffect, useMemo, useCallback, useRef } = rt.React;
  const memo = typeof rt.React?.memo === "function" ? rt.React.memo : (c) => c;
  const P = rt.magnesium.primitives;
  const M = rt.magnesium.parts;
  const icons = makeIcons(rt);

  function buildChartPropsForAnalytics(widget, result, timeRange, labelMaps) {
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    const measures = widget.measures || [];
    const groupBy = widget.groupBy || [];
    const unit = widget.unit || "";

    if (widget.type === "line") {
      const bucketKey = "bucket_ms";
      const hasBuckets = rows.some((r) => r[bucketKey] !== undefined && r[bucketKey] !== null);
      if (hasBuckets && groupBy.length === 1) {
        const dim = groupBy[0];
        const primaryMeasure = measures[0];
        const primaryAlias = primaryMeasure?.alias;
        const fillMissingWithZero =
          primaryMeasure?.agg === "sum" || primaryMeasure?.agg === "count";
        const bucketSet = [];
        const seenB = new Set();
        const groupSet = [];
        const seenG = new Set();
        const groupTotals = new Map();
        const matrix = new Map();
        for (const r of rows) {
          const b = Number(r[bucketKey]);
          const g = String(r[dim] ?? "unknown");
          if (!seenB.has(b)) {
            seenB.add(b);
            bucketSet.push(b);
          }
          if (!seenG.has(g)) {
            seenG.add(g);
            groupSet.push(g);
          }
          const v = r[primaryAlias] != null ? Number(r[primaryAlias]) : null;
          matrix.set(`${g}\0${b}`, v);
          if (v !== null && Number.isFinite(v)) {
            groupTotals.set(g, (groupTotals.get(g) ?? 0) + v);
          }
        }
        bucketSet.sort((a, b) => a - b);
        groupSet.sort((a, b) => (groupTotals.get(b) ?? 0) - (groupTotals.get(a) ?? 0));
        const labels = bucketSet.map((b) => formatBucketLabel(b, timeRange));
        const datasets = groupSet.slice(0, 6).map((g) => ({
          label: formatDimensionValue(dim, g, labelMaps),
          rawKey: g,
          tone: toneForCategory(dim, g),
          data: bucketSet.map((b) => matrix.get(`${g}\0${b}`) ?? (fillMissingWithZero ? 0 : null)),
        }));
        return {
          type: "line",
          stacked: false,
          labels,
          datasets,
          drillKey: dim,
          drillFromDataset: true,
          unit,
        };
      }

      const labelKey = hasBuckets ? bucketKey : groupBy[0];
      const rawLabels = rows.map((r, i) =>
        hasBuckets
          ? formatBucketLabel(r[bucketKey], timeRange)
          : labelKey
            ? String(r[labelKey] ?? `#${i + 1}`)
            : `#${i + 1}`,
      );
      const labels = rows.map((r, i) =>
        hasBuckets
          ? formatBucketLabel(r[bucketKey], timeRange)
          : labelKey
            ? formatDimensionValue(labelKey, r[labelKey] ?? `#${i + 1}`, labelMaps)
            : `#${i + 1}`,
      );
      const datasets = measures.map((m) => ({
        label: formatColumnLabel(m.alias),
        data: rows.map((r) => (r[m.alias] != null ? Number(r[m.alias]) : null)),
      }));
      return {
        type: "line",
        stacked: false,
        labels,
        rawLabels,
        datasets,
        drillKey: !hasBuckets ? groupBy[0] : undefined,
        drillFromDataset: false,
        unit,
      };
    }

    // bar or stacked_bar
    const stacked = widget.type === "stacked_bar";
    if (groupBy.length >= 2) {
      const primaryDim = groupBy[0];
      const seriesDim = groupBy[1];
      const primaryAlias = measures[0]?.alias;
      const xVals = [];
      const seenX = new Set();
      const sVals = [];
      const seenS = new Set();
      const lookup = new Map();
      for (const r of rows) {
        const x = String(r[primaryDim] ?? "unknown");
        const s = String(r[seriesDim] ?? "unknown");
        if (!seenX.has(x)) {
          seenX.add(x);
          xVals.push(x);
        }
        if (!seenS.has(s)) {
          seenS.add(s);
          sVals.push(s);
        }
        lookup.set(`${s}\0${x}`, r[primaryAlias] != null ? Number(r[primaryAlias]) : 0);
      }
      const datasets = sVals.slice(0, 8).map((s) => ({
        label: formatDimensionValue(seriesDim, s, labelMaps),
        tone: toneForCategory(seriesDim, s),
        data: xVals.map((x) => lookup.get(`${s}\0${x}`) ?? 0),
      }));
      return {
        type: "bar",
        stacked: true,
        labels: xVals.map((x) => formatDimensionValue(primaryDim, x, labelMaps)),
        rawLabels: xVals,
        datasets,
        drillKey: primaryDim,
        drillFromDataset: false,
        unit,
      };
    }

    const dim = groupBy[0];
    const rawLabels = rows.map((r, idx) =>
      dim ? String(r[dim] ?? "unknown") : measures[0]?.alias || `Series ${idx + 1}`,
    );
    const labels = rows.map((r, idx) =>
      dim
        ? formatDimensionValue(dim, r[dim] ?? "unknown", labelMaps)
        : formatColumnLabel(measures[0]?.alias || `Series ${idx + 1}`),
    );
    const datasets = measures.map((m) => ({
      label: formatColumnLabel(m.alias),
      data: rows.map((r) => (r[m.alias] != null ? Number(r[m.alias]) : 0)),
    }));
    return {
      type: "bar",
      stacked,
      labels,
      rawLabels,
      datasets,
      drillKey: dim,
      drillFromDataset: false,
      unit,
    };
  }

  const WidgetBody = memo(function WidgetBody({
    widget,
    client,
    timeRange,
    rangeSeq = 0,
    refreshKey,
    interactive,
    onDrillDown,
    chartsState,
    savedViews,
    labelMaps,
    statBatcher,
    rangeAbortRef,
  }) {
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [analyticsRes, setAnalyticsRes] = useState(null);
    const [logsRes, setLogsRes] = useState(null);

    const widgetKey = useMemo(() => JSON.stringify(widget), [widget]);
    const needsSavedView =
      widget.type === "table" && widget.tableMode === "query" && Boolean(widget.savedViewId);
    const matchedSavedView = useMemo(
      () =>
        needsSavedView
          ? ((savedViews || []).find((v) => v.id === widget.savedViewId) ?? null)
          : null,
      [needsSavedView, savedViews, widget.savedViewId],
    );
    const matchedSavedViewKey = useMemo(
      () => (matchedSavedView ? JSON.stringify(matchedSavedView.querySpec ?? null) : ""),
      [matchedSavedView],
    );
    const chartSpec = useMemo(
      () =>
        widget.type !== "stat" && widget.type !== "table"
          ? buildChartPropsForAnalytics(widget, analyticsRes, timeRange, labelMaps)
          : null,
      [widget, analyticsRes, timeRange, labelMaps],
    );

    useEffect(() => {
      let cancelled = false;
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      const parentSignal = rangeAbortRef?.current?.signal;
      const onParentAbort = () => {
        cancelled = true;
        ac?.abort();
      };
      if (parentSignal) {
        if (parentSignal.aborted) {
          onParentAbort();
        } else if (typeof parentSignal.addEventListener === "function") {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      setLoading(true);
      setError("");

      const nowMs = Date.now();
      const spanMs = TIME_RANGE_MS[timeRange] ?? TIME_RANGE_MS["24h"];
      const fromMs = Math.max(0, nowMs - spanMs);
      const callOpts = ac ? { signal: ac.signal } : undefined;

      const run = async () => {
        if (cancelled || ac?.signal?.aborted) return;
        if (widget.type === "table" && widget.tableMode === "query") {
          const q =
            (widget.explorerQuery || "").trim() || matchedSavedView?.querySpec?.q || undefined;
          const sources =
            widget.sources && widget.sources.length > 0
              ? widget.sources
              : matchedSavedView?.querySpec?.sources;
          const sort = widget.rowSort === "slowest" ? "duration" : "time";
          const order = widget.rowSort === "oldest" ? "asc" : "desc";
          const includeContentPreview =
            widget.includeContentPreview ?? Boolean(widget.columns?.includes("content"));

          const data = await client.call(
            "logs.query",
            {
              ...(q ? { q } : {}),
              ...(sources && sources.length > 0 ? { sources } : {}),
              limit: widget.rowLimit ?? 20,
              sort,
              order,
              includeContentPreview,
              fromMs,
              toMs: nowMs,
            },
            callOpts,
          );
          if (!cancelled && !ac?.signal?.aborted) {
            setLogsRes(data);
            setAnalyticsRes(null);
            setLoading(false);
          }
          return;
        }

        const windowBucketSec = defaultBucketSecForWindow(timeRange);
        const effectiveBucketSec =
          widget.timeBucketSec !== undefined || widget.type === "line"
            ? windowBucketSec
            : undefined;
        const spec = {
          dataset: widget.dataset,
          measures: widget.measures,
          groupBy: widget.groupBy || [],
          ...(effectiveBucketSec !== undefined ? { timeBucketSec: effectiveBucketSec } : {}),
          filters: widget.filters || [],
          orderBy: widget.orderBy || [],
          limit: widget.limit ?? 100,
          timeRange,
          fromMs,
          toMs: nowMs,
        };
        const data =
          widget.type === "stat" && statBatcher
            ? await statBatcher.query(spec, callOpts)
            : await client.call("analytics.query", spec, callOpts);
        if (!cancelled && !ac?.signal?.aborted) {
          setAnalyticsRes(data);
          setLogsRes(null);
          setLoading(false);
        }
      };

      run().catch((e) => {
        if (cancelled || ac?.signal?.aborted || isAbortError(e)) return;
        setError(errMsg(e));
        setLoading(false);
      });

      return () => {
        cancelled = true;
        if (parentSignal && typeof parentSignal.removeEventListener === "function") {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
        ac?.abort();
      };
    }, [widgetKey, client, timeRange, rangeSeq, refreshKey, matchedSavedViewKey, statBatcher]);

    if (loading) {
      return h(
        "div",
        { className: "flex min-h-24 items-center justify-center text-xs text-quiet" },
        "Loading telemetry…",
      );
    }

    if (error) {
      return h(
        "div",
        {
          className:
            "rounded-sm border border-wrong-edge bg-wrong-tint px-3 py-2 text-xs text-wrong",
        },
        error,
      );
    }

    // 1. Live Explorer Query Table
    if (widget.type === "table" && widget.tableMode === "query") {
      const entries = Array.isArray(logsRes?.entries) ? logsRes.entries : [];
      const cols =
        Array.isArray(widget.columns) && widget.columns.length > 0
          ? widget.columns
          : ["time", "source", "run", "metrics", "content"];
      const headerMap = {
        time: "Time",
        source: "Source / Model",
        run: "Run",
        metrics: "Metrics",
        content: "Content preview",
      };
      const showDate = timeRange === "7d" || timeRange === "14d" || timeRange === "30d";

      if (entries.length === 0) {
        return h(
          "div",
          {
            className:
              "flex min-h-24 items-center justify-center rounded-sm border border-dashed text-xs text-quiet",
          },
          "No matching Explorer rows in window.",
        );
      }

      return h(
        "div",
        { className: "flex flex-1 flex-col gap-2" },
        h(
          "div",
          { className: "overflow-x-auto" },
          h(
            "table",
            { className: "w-full border-collapse text-left text-xs" },
            h(
              "thead",
              null,
              h(
                "tr",
                { className: "border-b text-[10.5px] font-semibold text-quiet" },
                ...cols.map((col) =>
                  h(
                    "th",
                    { key: col, scope: "col", className: "px-2 py-1.5" },
                    headerMap[col] || col,
                  ),
                ),
              ),
            ),
            h(
              "tbody",
              { className: "divide-y font-mono text-[11px]" },
              ...entries.map((entry) => {
                const isLlm = entry.source === "llm_request";
                const drillKey =
                  isLlm && entry.requestId
                    ? "request"
                    : entry.runId
                      ? "run"
                      : entry.source
                        ? "source"
                        : "";
                const drillVal =
                  isLlm && entry.requestId ? entry.requestId : entry.runId || entry.source || "";
                const canClick = Boolean(interactive && onDrillDown && drillKey && drillVal);
                const sourceCell = isLlm
                  ? entry.modelId ||
                    formatDimensionValue("provider", entry.providerId, labelMaps) ||
                    "llm_request"
                  : `${entry.source}·${entry.stream}`;
                const meta = entry.meta || {};
                const tokTotal = meta.totalTokens ?? meta.total_tokens;
                const dur = entry.durationMs ?? meta.durationMs ?? meta.duration_ms;
                const costVal = meta.costUsd ?? meta.cost_usd;
                const metricsParts = [];
                if (tokTotal != null && Number.isFinite(Number(tokTotal))) {
                  metricsParts.push(`${formatMetricValue(Number(tokTotal), "tokens")} tok`);
                }
                if (dur != null && Number.isFinite(Number(dur))) {
                  metricsParts.push(formatMetricValue(Number(dur), "ms"));
                }
                if (costVal != null && Number.isFinite(Number(costVal))) {
                  metricsParts.push(formatMetricValue(Number(costVal), "usd"));
                }
                const metricsCell =
                  metricsParts.length > 0
                    ? metricsParts.join(" · ")
                    : entry.outcome || entry.level || "—";
                const contentCell = entry.contentPreview || entry.message || "—";
                const runDisplay = entry.runId
                  ? formatDimensionValue("run_id", entry.runId, labelMaps)
                  : "—";

                const cellMap = {
                  time: formatShortTime(entry.atMs, showDate),
                  source: sourceCell,
                  run: runDisplay,
                  metrics: metricsCell,
                  content: contentCell,
                };

                return h(
                  "tr",
                  {
                    key: entry.id,
                    onClick: canClick
                      ? () =>
                          onDrillDown(
                            drillKey,
                            drillVal,
                            drillKey === "request" ? undefined : widget.drilldown?.source,
                          )
                      : undefined,
                    className: canClick
                      ? "cursor-pointer transition-colors hover:bg-muted/50"
                      : undefined,
                  },
                  ...cols.map((col, ci) =>
                    h(
                      "td",
                      {
                        key: col,
                        title:
                          col === "content"
                            ? contentCell
                            : col === "run" && entry.runId && runDisplay !== entry.runId
                              ? entry.runId
                              : undefined,
                        className:
                          col === "content"
                            ? "max-w-[380px] truncate font-sans text-foreground px-2 py-1.5"
                            : ci === 0
                              ? "font-semibold whitespace-nowrap text-foreground px-2 py-1.5"
                              : "whitespace-nowrap text-soft tabular-nums px-2 py-1.5",
                      },
                      cellMap[col] ?? "—",
                    ),
                  ),
                );
              }),
            ),
          ),
        ),
        h(
          "div",
          { className: "mt-auto pt-1 text-[11px] text-quiet" },
          `${entries.length} row${entries.length === 1 ? "" : "s"} · Click any row to open in Explorer`,
        ),
      );
    }

    const rows = Array.isArray(analyticsRes?.rows) ? analyticsRes.rows : [];
    const measures = widget.measures || [];
    const primaryMeasure = measures[0];
    const unit = widget.unit || "";

    // 2. Stat KPI widget
    if (widget.type === "stat") {
      const firstRow = rows[0] || {};
      const primaryVal = primaryMeasure ? firstRow[primaryMeasure.alias] : null;
      const secondaryParts = measures.slice(1).map((m) => {
        const mUnit = inferMeasureUnit(m.alias, unit, firstRow);
        return `${formatColumnLabel(m.alias)}: ${formatMetricValue(firstRow[m.alias], mUnit)}`;
      });
      const drillSource = widget.drilldown?.source;
      const canClick = Boolean(interactive && onDrillDown && drillSource);

      const content = h(
        "div",
        { className: "flex flex-1 flex-col justify-between gap-2" },
        h(
          "div",
          { className: "font-mono text-2xl font-semibold text-foreground tabular-nums" },
          rows.length === 0 ? "—" : formatMetricValue(primaryVal, unit),
        ),
        h(
          "div",
          { className: "text-[11px] text-quiet" },
          secondaryParts.length > 0
            ? secondaryParts.join(" · ")
            : `${widget.dataset} · ${timeRange}`,
        ),
      );

      return canClick
        ? h(
            "button",
            {
              type: "button",
              onClick: () => onDrillDown("source", drillSource),
              className:
                "block w-full flex-1 rounded-xs text-left transition-colors hover:bg-muted/40",
            },
            content,
          )
        : content;
    }

    // 3. Aggregated Rollup Table
    if (widget.type === "table") {
      if (rows.length === 0) {
        return h(
          "div",
          {
            className:
              "flex min-h-24 items-center justify-center rounded-sm border border-dashed text-xs text-quiet",
          },
          "No aggregated rows in window.",
        );
      }
      const dims = widget.groupBy || [];
      const colKeys = [...dims, ...measures.map((m) => m.alias)];
      const primaryDim = dims[0];

      return h(
        "div",
        { className: "flex flex-1 flex-col gap-2" },
        h(
          "div",
          { className: "overflow-x-auto" },
          h(
            "table",
            { className: "w-full border-collapse text-left text-xs" },
            h(
              "thead",
              null,
              h(
                "tr",
                { className: "border-b text-[10.5px] font-semibold text-quiet" },
                ...colKeys.map((col) =>
                  h(
                    "th",
                    { key: col, scope: "col", className: "px-2 py-1.5" },
                    formatColumnLabel(col),
                  ),
                ),
              ),
            ),
            h(
              "tbody",
              { className: "divide-y font-mono text-[11px]" },
              ...rows.map((r, rIdx) => {
                const drillVal = primaryDim ? String(r[primaryDim] ?? "") : "";
                const canClick = Boolean(interactive && onDrillDown && primaryDim && drillVal);
                return h(
                  "tr",
                  {
                    key: `${rIdx}-${drillVal}`,
                    onClick: canClick
                      ? () => onDrillDown(primaryDim, drillVal, widget.drilldown?.source)
                      : undefined,
                    className: canClick
                      ? "cursor-pointer transition-colors hover:bg-muted/50"
                      : undefined,
                  },
                  ...colKeys.map((col, ci) => {
                    const isMeasure = !dims.includes(col);
                    const raw = r[col];
                    const formatted = isMeasure
                      ? formatMetricValue(raw, inferMeasureUnit(col, unit, r))
                      : formatDimensionValue(col, raw, labelMaps);
                    return h(
                      "td",
                      {
                        key: col,
                        title:
                          !isMeasure && raw != null && formatted !== String(raw)
                            ? String(raw)
                            : undefined,
                        className:
                          ci === 0
                            ? "font-semibold whitespace-nowrap text-foreground px-2 py-1.5"
                            : "whitespace-nowrap text-soft tabular-nums px-2 py-1.5",
                      },
                      formatted,
                    );
                  }),
                );
              }),
            ),
          ),
        ),
        h(
          "div",
          { className: "mt-auto pt-1 text-[11px] text-quiet" },
          `${rows.length} group${rows.length === 1 ? "" : "s"}${primaryDim ? " · Click any row to filter Explorer" : ""}`,
        ),
      );
    }

    // 4. Bar, Stacked Bar, Line via lazy @iammrduncan/magnesium/charts <Chart />
    const hasPoints = Boolean(
      chartSpec && chartSpec.labels.length > 0 && chartSpec.datasets.length > 0,
    );

    if (!hasPoints) {
      return h(
        "div",
        {
          className:
            "flex min-h-40 items-center justify-center rounded-sm border border-dashed text-xs text-quiet",
        },
        "No data in window.",
      );
    }

    if (chartsState.loading) {
      return h(
        "div",
        { className: "flex min-h-40 items-center justify-center text-xs text-quiet" },
        "Loading chart engine…",
      );
    }

    if (chartsState.Chart) {
      const ChartComp = chartsState.Chart;
      const onItemClick =
        interactive && onDrillDown
          ? (payload) => {
              const key = chartSpec.drillKey;
              const val = chartSpec.drillFromDataset
                ? (chartSpec.datasets?.[payload.datasetIndex]?.rawKey ?? payload.datasetLabel)
                : (chartSpec.rawLabels?.[payload.index] ?? payload.label);
              if (key && val) {
                onDrillDown(key, val, widget.drilldown?.source);
              } else if (widget.drilldown?.source) {
                onDrillDown("source", widget.drilldown.source);
              }
            }
          : undefined;

      return h(
        "div",
        { className: "flex flex-1 flex-col gap-2" },
        h(ChartComp, {
          type: chartSpec.type,
          stacked: chartSpec.stacked,
          labels: chartSpec.labels,
          datasets: chartSpec.datasets,
          height: 220,
          formatValue: (v) => formatMetricValue(v, unit),
          onItemClick,
          ariaLabel: widget.title,
        }),
        interactive && (chartSpec.drillKey || widget.drilldown?.source)
          ? h(
              "div",
              { className: "mt-auto pt-1 text-[11px] text-quiet" },
              "Click any bar or point to drill into Explorer",
            )
          : null,
      );
    }

    // Graceful fallback if lazy chart bundle is unavailable (e.g. non-bundled test host).
    const firstSeries = chartSpec.datasets[0];
    const maxVal = Math.max(1, ...(firstSeries?.data || []).map((v) => Number(v || 0)));
    return h(
      "div",
      { className: "flex flex-1 flex-col gap-2" },
      ...chartSpec.labels.slice(0, 8).map((lbl, idx) => {
        const val = Number(firstSeries?.data?.[idx] ?? 0);
        const pct = Math.max(2, Math.min(100, Math.round((val / maxVal) * 100)));
        const canClick = Boolean(interactive && onDrillDown && chartSpec.drillKey);
        const barInner = h(
          "div",
          { className: "space-y-1" },
          h(
            "div",
            { className: "flex items-center justify-between gap-2 font-mono text-[11px]" },
            h("span", { className: "truncate text-foreground" }, lbl),
            h(
              "span",
              { className: "shrink-0 text-quiet tabular-nums" },
              formatMetricValue(val, unit),
            ),
          ),
          h(
            "div",
            { className: "h-1.5 w-full overflow-hidden rounded-xs bg-muted" },
            h("div", { className: "h-full bg-brand-accent", style: { width: `${pct}%` } }),
          ),
        );
        return canClick
          ? h(
              "button",
              {
                key: `${idx}-${lbl}`,
                type: "button",
                onClick: () =>
                  onDrillDown(
                    chartSpec.drillKey,
                    chartSpec.rawLabels?.[idx] ?? lbl,
                    widget.drilldown?.source,
                  ),
                className:
                  "block w-full rounded-xs p-0.5 text-left transition-colors hover:bg-muted/60",
              },
              barInner,
            )
          : h("div", { key: `${idx}-${lbl}` }, barInner);
      }),
    );
  });

  function WidgetBuilderDialog({
    open,
    onOpenChange,
    initialWidget,
    onSave,
    client,
    timeRange,
    chartsState,
    savedViews,
    labelMaps,
  }) {
    const initIsQuery = initialWidget?.type === "table" && initialWidget?.tableMode === "query";
    const [title, setTitle] = useState("");
    const [chartType, setChartType] = useState("bar");
    const [tableMode, setTableMode] = useState("query");
    const [savedViewId, setSavedViewId] = useState("preset-llm");
    const [explorerQuery, setExplorerQuery] = useState("source:llm_request");
    const [rowLimit, setRowLimit] = useState(20);
    const [rowSort, setRowSort] = useState("newest");
    const [columns, setColumns] = useState(["time", "source", "run", "metrics", "content"]);
    const [dataset, setDataset] = useState("llm_requests");
    const [agg, setAgg] = useState("sum");
    const [metric, setMetric] = useState("cost_usd");
    const [groupBy, setGroupBy] = useState("model");
    const [bucketSec, setBucketSec] = useState("");
    const [colSpan, setColSpan] = useState(6);

    useEffect(() => {
      if (!open) return;
      if (!initialWidget) {
        setTitle("");
        setChartType("bar");
        setTableMode("query");
        setSavedViewId("preset-llm");
        setExplorerQuery("source:llm_request");
        setRowLimit(20);
        setRowSort("newest");
        setColumns(["time", "source", "run", "metrics", "content"]);
        setDataset("llm_requests");
        setAgg("sum");
        setMetric("cost_usd");
        setGroupBy("model");
        setBucketSec("");
        setColSpan(6);
        return;
      }
      setTitle(initialWidget.title || "");
      setChartType(initialWidget.type || "bar");
      setColSpan(initialWidget.colSpan ?? 6);
      if (initialWidget.type === "table" && initialWidget.tableMode === "query") {
        setTableMode("query");
        setSavedViewId(initialWidget.savedViewId || "custom");
        setExplorerQuery(initialWidget.explorerQuery || "");
        setRowLimit(initialWidget.rowLimit ?? 20);
        setRowSort(initialWidget.rowSort ?? "newest");
        setColumns(
          initialWidget.columns?.length
            ? [...initialWidget.columns]
            : ["time", "source", "run", "metrics", "content"],
        );
        setDataset("llm_requests");
        setAgg("sum");
        setMetric("cost_usd");
        setGroupBy("model");
        setBucketSec("");
      } else {
        const ds = initialWidget.dataset || "llm_requests";
        const m0 = initialWidget.measures?.[0];
        setTableMode(initialWidget.type === "table" ? "rollup" : "query");
        setDataset(ds);
        setAgg(m0?.agg || (ds === "events" ? "count" : "sum"));
        setMetric(m0?.field || "");
        setGroupBy(initialWidget.groupBy?.[0] || "none");
        setBucketSec(
          initialWidget.timeBucketSec !== undefined ? String(initialWidget.timeBucketSec) : "",
        );
      }
    }, [open, initialWidget, initIsQuery]);

    const measureOpts = DATASET_MEASURES[dataset] || DATASET_MEASURES.llm_requests;
    const dimOpts = DATASET_DIMENSIONS[dataset] || DATASET_DIMENSIONS.llm_requests;
    const isExplorerQueryTable = chartType === "table" && tableMode === "query";

    const allPresets = useMemo(() => {
      const live = (savedViews || []).map((v) => ({
        id: `view:${v.id}`,
        viewId: v.id,
        label: `Saved view · ${v.name}`,
        query: v.querySpec?.q || "",
      }));
      return [...live, ...BUILTIN_VIEW_PRESETS];
    }, [savedViews]);

    const handleDatasetChange = (nextDs) => {
      setDataset(nextDs);
      const nextMeasures = DATASET_MEASURES[nextDs] || [];
      const firstMeasure = nextMeasures[0]?.value ?? "";
      setMetric(firstMeasure);
      if (!firstMeasure || nextDs === "events") {
        setAgg("count");
      } else if (agg === "count" && nextDs === "llm_requests") {
        setAgg("sum");
      }
      const nextDims = DATASET_DIMENSIONS[nextDs] || [];
      setGroupBy(nextDims[0]?.value ?? "none");
    };

    const toggleColumn = (colId) => {
      setColumns((prev) => {
        if (prev.includes(colId)) {
          return prev.length > 1 ? prev.filter((c) => c !== colId) : prev;
        }
        return TABLE_COLUMN_OPTIONS.map((o) => o.id).filter(
          (id) => id === colId || prev.includes(id),
        );
      });
    };

    const previewWidget = useMemo(() => {
      const cleanId = initialWidget?.id || "w_preview";
      if (isExplorerQueryTable) {
        const presetMatch = allPresets.find((p) => p.id === savedViewId && p.viewId);
        return {
          id: cleanId,
          title: title.trim() || `Last ${rowLimit} matching rows`,
          type: "table",
          tableMode: "query",
          colSpan,
          ...(presetMatch?.viewId ? { savedViewId: presetMatch.viewId } : {}),
          explorerQuery: explorerQuery.trim(),
          rowLimit,
          rowSort,
          columns,
          includeContentPreview: columns.includes("content"),
          drilldown: { mode: "logs" },
        };
      }

      const effectiveAgg = dataset === "events" || !metric ? "count" : agg;
      const effectiveField = effectiveAgg === "count" && !metric ? undefined : metric || undefined;
      const rawAlias = effectiveField
        ? `${effectiveAgg}_${effectiveField}`.slice(0, 32)
        : "row_count";
      const safeGroup = groupBy && groupBy !== "none" ? [groupBy] : [];
      const alias = safeGroup.includes(rawAlias) ? `${rawAlias}_val`.slice(0, 32) : rawAlias;
      const matchedMeasure = measureOpts.find((o) => o.value === metric);
      const unit = effectiveAgg === "count" ? undefined : matchedMeasure?.unit || undefined;
      const parsedBucket = bucketSec ? Number(bucketSec) : undefined;
      const effectiveBucket =
        chartType === "line" ? parsedBucket || defaultBucketSecForWindow(timeRange) : undefined;

      return {
        id: cleanId,
        title: title.trim() || `${dataset} · ${effectiveAgg}(${effectiveField || "*"})`,
        type: chartType,
        ...(chartType === "table" ? { tableMode: "rollup" } : {}),
        colSpan,
        dataset,
        measures: [
          { agg: effectiveAgg, ...(effectiveField ? { field: effectiveField } : {}), alias },
        ],
        groupBy: safeGroup,
        ...(effectiveBucket ? { timeBucketSec: effectiveBucket } : {}),
        filters: [],
        orderBy: effectiveBucket
          ? [{ field: "bucket_ms", dir: "asc" }]
          : [{ field: alias, dir: "desc" }],
        limit: chartType === "stat" ? 1 : 50,
        ...(unit ? { unit } : {}),
        drilldown: {
          mode: "logs",
          ...(safeGroup.length > 0 ? { passDimensions: safeGroup } : {}),
        },
      };
    }, [
      initialWidget,
      isExplorerQueryTable,
      allPresets,
      savedViewId,
      title,
      rowLimit,
      rowSort,
      explorerQuery,
      columns,
      colSpan,
      dataset,
      agg,
      metric,
      groupBy,
      measureOpts,
      bucketSec,
      chartType,
      timeRange,
    ]);

    const handleSubmit = (e) => {
      e.preventDefault();
      const id =
        initialWidget?.id ||
        `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      onSave({ ...previewWidget, id });
      onOpenChange(false);
    };

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: initialWidget ? "Edit widget" : "Add widget",
        description:
          "Plot aggregated telemetry metrics or embed a live Explorer query table (e.g. last 20 LLM requests with content preview).",
        className: "sm:max-w-2xl",
      },
      h(
        "form",
        { onSubmit: handleSubmit, className: "flex flex-col gap-4" },
        h(
          "div",
          { className: "grid grid-cols-1 gap-3 sm:grid-cols-2" },
          h(
            "div",
            { className: "flex flex-col gap-1 sm:col-span-2" },
            h(
              "label",
              { htmlFor: "wb-title", className: "text-xs font-medium text-foreground" },
              "Widget title",
            ),
            h(P.Input, {
              id: "wb-title",
              "data-testid": "widget-builder-title",
              value: title,
              onChange: (e) => setTitle(e.target.value),
              placeholder: isExplorerQueryTable
                ? "e.g. Last 20 LLM Requests"
                : "e.g. Token Usage by Model",
              className: "h-8 text-base sm:text-xs",
            }),
          ),
          h(
            "div",
            { className: "flex flex-col gap-1 sm:col-span-2" },
            h("span", { className: "text-xs font-medium text-foreground" }, "Visualization"),
            h(M.Segmented, {
              small: true,
              label: "Widget visualization type",
              chosen: chartType,
              onChoose: (v) => {
                setChartType(v);
                if (v === "table" && !initialWidget) setColSpan(12);
                if (v === "stat" && !initialWidget) setColSpan(4);
              },
              options: [
                { value: "bar", label: "Bar" },
                { value: "stacked_bar", label: "Stacked bar" },
                { value: "line", label: "Line" },
                { value: "stat", label: "Stat" },
                { value: "table", label: "Table" },
              ],
            }),
          ),
          chartType === "table"
            ? h(
                "div",
                { className: "flex flex-col gap-1 sm:col-span-2" },
                h("span", { className: "text-xs font-medium text-foreground" }, "Table source"),
                h(M.Segmented, {
                  small: true,
                  label: "Table data source",
                  chosen: tableMode,
                  onChoose: (v) => setTableMode(v),
                  options: [
                    { value: "query", label: "Explorer query (rows)" },
                    { value: "rollup", label: "Aggregated rollup" },
                  ],
                }),
              )
            : null,
          isExplorerQueryTable
            ? h(
                rt.React.Fragment,
                null,
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    { htmlFor: "wb-saved-view", className: "text-xs font-medium text-foreground" },
                    "Saved view preset",
                  ),
                  h(
                    P.NativeSelect,
                    {
                      id: "wb-saved-view",
                      "data-testid": "widget-builder-saved-view",
                      size: "sm",
                      value: savedViewId,
                      onChange: (e) => {
                        const nextId = e.target.value;
                        setSavedViewId(nextId);
                        const found = allPresets.find((p) => p.id === nextId);
                        if (found && nextId !== "custom") {
                          setExplorerQuery(found.query);
                        }
                      },
                      className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                    },
                    ...allPresets.map((preset) =>
                      h(P.NativeSelectOption, { key: preset.id, value: preset.id }, preset.label),
                    ),
                  ),
                ),
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    { htmlFor: "wb-limit", className: "text-xs font-medium text-foreground" },
                    "Row limit & sort",
                  ),
                  h(
                    "div",
                    { className: "grid grid-cols-2 gap-2" },
                    h(
                      P.NativeSelect,
                      {
                        id: "wb-limit",
                        "data-testid": "widget-builder-row-limit",
                        size: "sm",
                        value: String(rowLimit),
                        onChange: (e) => setRowLimit(Number(e.target.value)),
                        className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                      },
                      h(P.NativeSelectOption, { value: "10" }, "Last 10 rows"),
                      h(P.NativeSelectOption, { value: "20" }, "Last 20 rows"),
                      h(P.NativeSelectOption, { value: "50" }, "Last 50 rows"),
                      h(P.NativeSelectOption, { value: "100" }, "Last 100 rows"),
                    ),
                    h(
                      P.NativeSelect,
                      {
                        "aria-label": "Row sort order",
                        "data-testid": "widget-builder-row-sort",
                        size: "sm",
                        value: rowSort,
                        onChange: (e) => setRowSort(e.target.value),
                        className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                      },
                      h(P.NativeSelectOption, { value: "newest" }, "Newest first"),
                      h(P.NativeSelectOption, { value: "oldest" }, "Oldest first"),
                      h(P.NativeSelectOption, { value: "slowest" }, "Slowest first"),
                    ),
                  ),
                ),
                h(
                  "div",
                  { className: "flex flex-col gap-1 sm:col-span-2" },
                  h(
                    "label",
                    {
                      htmlFor: "wb-explorer-query",
                      className: "text-xs font-medium text-foreground",
                    },
                    "Explorer query",
                  ),
                  h(P.Input, {
                    id: "wb-explorer-query",
                    "data-testid": "widget-builder-explorer-query",
                    value: explorerQuery,
                    onChange: (e) => {
                      setExplorerQuery(e.target.value);
                      setSavedViewId("custom");
                    },
                    placeholder: "source:llm_request, level:error,warn, stream:stderr…",
                    className: "h-8 font-mono text-base sm:text-xs",
                  }),
                ),
                h(
                  "div",
                  { className: "flex flex-col gap-1.5 sm:col-span-2" },
                  h("span", { className: "text-xs font-medium text-foreground" }, "Columns"),
                  h(
                    "div",
                    { className: "flex flex-wrap items-center gap-x-4 gap-y-1.5" },
                    ...TABLE_COLUMN_OPTIONS.map((col) => {
                      const colInputId = `wb-col-${col.id}`;
                      return h(
                        "div",
                        { key: col.id, className: "inline-flex items-center gap-1.5 text-xs" },
                        h(P.Checkbox, {
                          id: colInputId,
                          "data-testid": `widget-col-${col.id}`,
                          checked: columns.includes(col.id),
                          onCheckedChange: () => toggleColumn(col.id),
                        }),
                        h(
                          "label",
                          {
                            htmlFor: colInputId,
                            className: "cursor-pointer text-foreground select-none",
                          },
                          col.label,
                        ),
                      );
                    }),
                  ),
                ),
              )
            : h(
                rt.React.Fragment,
                null,
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    { htmlFor: "wb-dataset", className: "text-xs font-medium text-foreground" },
                    "Dataset",
                  ),
                  h(
                    P.NativeSelect,
                    {
                      id: "wb-dataset",
                      "data-testid": "widget-builder-dataset",
                      size: "sm",
                      value: dataset,
                      onChange: (e) => handleDatasetChange(e.target.value),
                      className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                    },
                    ...DATASET_OPTIONS.map((opt) =>
                      h(P.NativeSelectOption, { key: opt.value, value: opt.value }, opt.label),
                    ),
                  ),
                ),
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    { htmlFor: "wb-groupby", className: "text-xs font-medium text-foreground" },
                    "Group by",
                  ),
                  h(
                    P.NativeSelect,
                    {
                      id: "wb-groupby",
                      size: "sm",
                      value: groupBy,
                      onChange: (e) => setGroupBy(e.target.value),
                      className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                    },
                    ...dimOpts.map((opt) =>
                      h(P.NativeSelectOption, { key: opt.value, value: opt.value }, opt.label),
                    ),
                  ),
                ),
                h(
                  "div",
                  { className: "flex flex-col gap-1 sm:col-span-2" },
                  h(
                    "label",
                    { htmlFor: "wb-agg", className: "text-xs font-medium text-foreground" },
                    "Aggregation & metric",
                  ),
                  h(
                    "div",
                    { className: "grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)] gap-2" },
                    h(
                      P.NativeSelect,
                      {
                        id: "wb-agg",
                        size: "sm",
                        value: dataset === "events" || !metric ? "count" : agg,
                        disabled: dataset === "events" || !metric,
                        onChange: (e) => setAgg(e.target.value),
                        className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                      },
                      ...AGG_OPTIONS.map((opt) =>
                        h(P.NativeSelectOption, { key: opt.value, value: opt.value }, opt.label),
                      ),
                    ),
                    h(
                      P.NativeSelect,
                      {
                        "aria-label": "Metric field",
                        size: "sm",
                        value: metric,
                        onChange: (e) => {
                          const next = e.target.value;
                          setMetric(next);
                          if (!next) setAgg("count");
                        },
                        className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                      },
                      ...measureOpts.map((opt) =>
                        h(
                          P.NativeSelectOption,
                          { key: opt.value || "_count", value: opt.value },
                          opt.label,
                        ),
                      ),
                    ),
                  ),
                ),
                chartType === "line"
                  ? h(
                      "div",
                      { className: "flex flex-col gap-1 sm:col-span-2" },
                      h(
                        "label",
                        { htmlFor: "wb-bucket", className: "text-xs font-medium text-foreground" },
                        "Time bucket",
                      ),
                      h(
                        P.NativeSelect,
                        {
                          id: "wb-bucket",
                          size: "sm",
                          value: bucketSec,
                          onChange: (e) => setBucketSec(e.target.value),
                          className: "w-full [&_select]:text-base sm:[&_select]:text-xs",
                        },
                        ...BUCKET_OPTIONS.map((opt) =>
                          h(
                            P.NativeSelectOption,
                            { key: opt.value || "auto", value: opt.value },
                            opt.label,
                          ),
                        ),
                      ),
                    )
                  : null,
              ),
          h(
            "div",
            { className: "flex flex-col gap-1 sm:col-span-2" },
            h("span", { className: "text-xs font-medium text-foreground" }, "Column width"),
            h(M.Segmented, {
              small: true,
              label: "Widget width",
              chosen: String(colSpan),
              onChoose: (v) => setColSpan(Number(v)),
              options: [
                { value: "4", label: "⅓ (4 cols)" },
                { value: "6", label: "½ (6 cols)" },
                { value: "12", label: "Full (12 cols)" },
              ],
            }),
          ),
        ),
        h(
          "div",
          { className: "border-t pt-3" },
          h(
            "div",
            { className: "mb-2 flex items-center justify-between gap-2 text-[11px] text-quiet" },
            h("span", { className: "font-semibold text-foreground" }, "Live preview"),
            h("span", { className: "truncate font-mono" }, formatWidgetSubtitle(previewWidget)),
          ),
          h(
            "div",
            { className: "rounded-md border bg-background p-3" },
            open
              ? h(WidgetBody, {
                  widget: previewWidget,
                  client,
                  timeRange,
                  refreshKey: 0,
                  interactive: false,
                  chartsState,
                  savedViews,
                  labelMaps,
                })
              : null,
          ),
        ),
        h(
          "div",
          { className: "flex justify-end gap-2" },
          h(
            P.Button,
            { type: "button", variant: "outline", size: "sm", onClick: () => onOpenChange(false) },
            "Cancel",
          ),
          h(
            P.Button,
            { type: "submit", size: "sm", "data-testid": "widget-builder-submit" },
            initialWidget ? "Save widget" : "Add widget",
          ),
        ),
      ),
    );
  }

  function SaveDashboardDialog({
    open,
    mode,
    initialName,
    initialDescription,
    busy,
    onOpenChange,
    onConfirm,
  }) {
    const [name, setName] = useState(initialName);
    const [description, setDescription] = useState(initialDescription);
    const [startBlank, setStartBlank] = useState(mode === "new");

    useEffect(() => {
      if (!open) return;
      setName(initialName);
      setDescription(initialDescription);
      setStartBlank(mode === "new");
    }, [open, initialName, initialDescription, mode]);

    const handleSubmit = (e) => {
      e.preventDefault();
      const clean = name.trim();
      if (!clean || busy) return;
      onConfirm({
        name: clean,
        description: description.trim(),
        blank: mode === "new" && startBlank,
      });
    };

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: mode === "new" ? "New dashboard" : "Save as new dashboard",
        description:
          mode === "new"
            ? "Create a custom dashboard scoped to your workspace."
            : "Save a copy of the current layout under a new name.",
      },
      h(
        "form",
        { onSubmit: handleSubmit, className: "flex flex-col gap-3.5" },
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h(
            "label",
            { htmlFor: "dash-name", className: "text-xs font-medium text-foreground" },
            "Name",
          ),
          h(P.Input, {
            id: "dash-name",
            "data-testid": "save-dashboard-name",
            required: true,
            value: name,
            onChange: (e) => setName(e.target.value),
            placeholder: "e.g. FP8 Kernel Throughput",
            className: "h-8 text-base sm:text-xs",
          }),
        ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h(
            "label",
            { htmlFor: "dash-desc", className: "text-xs font-medium text-foreground" },
            "Description",
          ),
          h(P.Input, {
            id: "dash-desc",
            value: description,
            onChange: (e) => setDescription(e.target.value),
            placeholder: "Optional summary shown under the title",
            className: "h-8 text-base sm:text-xs",
          }),
        ),
        mode === "new"
          ? h(
              "div",
              { className: "flex flex-col gap-1" },
              h("span", { className: "text-xs font-medium text-foreground" }, "Starting layout"),
              h(M.Segmented, {
                small: true,
                label: "Starting layout",
                chosen: startBlank ? "blank" : "copy",
                onChoose: (v) => setStartBlank(v === "blank"),
                options: [
                  { value: "blank", label: "Blank canvas" },
                  { value: "copy", label: "Copy current widgets" },
                ],
              }),
            )
          : null,
        h(
          "div",
          { className: "flex justify-end gap-2 pt-1" },
          h(
            P.Button,
            { type: "button", variant: "outline", size: "sm", onClick: () => onOpenChange(false) },
            "Cancel",
          ),
          h(
            P.Button,
            {
              type: "submit",
              size: "sm",
              "data-testid": "save-dashboard-submit",
              disabled: busy || !name.trim(),
            },
            busy ? "Saving…" : mode === "new" ? "Create dashboard" : "Save copy",
          ),
        ),
      ),
    );
  }

  function DashboardsDirectoryDialog({
    open,
    onOpenChange,
    dashboards,
    activeId,
    readOnly,
    editable,
    onSelect,
    onDuplicate,
    onEdit,
    onDelete,
    onNew,
  }) {
    const builtins = dashboards.filter((d) => d.builtin);
    const customs = dashboards.filter((d) => !d.builtin);

    const renderGroup = (title, items) =>
      h(
        "div",
        { className: "flex flex-col gap-2" },
        h(
          "div",
          { className: "text-[11px] font-semibold uppercase tracking-wide text-quiet" },
          title,
        ),
        items.length === 0
          ? h("p", { className: "text-xs text-quiet" }, "No custom dashboards yet.")
          : h(
              "div",
              { className: "divide-y overflow-hidden rounded-md border bg-background" },
              ...items.map((d) => {
                const isCurrent = d.id === activeId;
                return h(
                  "div",
                  {
                    key: d.id,
                    "data-testid": `dashboard-dir-row-${d.id}`,
                    className: isCurrent
                      ? "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs bg-muted/40 shadow-[inset_2px_0_0_var(--brand-accent)]"
                      : "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs",
                  },
                  h(
                    "div",
                    { className: "min-w-0 flex-1" },
                    h(
                      "div",
                      { className: "flex flex-wrap items-center gap-2" },
                      h(
                        "button",
                        {
                          type: "button",
                          onClick: () => {
                            onSelect(d.id);
                            onOpenChange(false);
                          },
                          className:
                            "truncate font-semibold text-foreground hover:text-brand-accent",
                        },
                        d.name,
                      ),
                      h(
                        "span",
                        { className: "font-mono text-[10.5px] text-quiet" },
                        `${d.widgets.length} ${d.widgets.length === 1 ? "widget" : "widgets"}`,
                      ),
                      d.builtin
                        ? h(
                            "span",
                            {
                              className:
                                "inline-flex items-center gap-1 font-mono text-[10.5px] text-quiet",
                            },
                            h(icons.Lock, { className: "size-2.5" }),
                            "Built-in",
                          )
                        : null,
                    ),
                    d.description
                      ? h(
                          "div",
                          { className: "mt-0.5 truncate text-[11px] text-quiet" },
                          d.description,
                        )
                      : null,
                  ),
                  h(
                    "div",
                    { className: "flex shrink-0 items-center gap-1.5" },
                    h(
                      P.Button,
                      {
                        type: "button",
                        variant: "outline",
                        size: "xs",
                        onClick: () => {
                          onSelect(d.id);
                          onOpenChange(false);
                        },
                      },
                      "Open",
                    ),
                    d.builtin
                      ? h(
                          P.Button,
                          {
                            type: "button",
                            variant: "outline",
                            size: "xs",
                            disabled: editable && readOnly,
                            onClick: () => {
                              onDuplicate(d);
                              onOpenChange(false);
                            },
                          },
                          "Duplicate",
                        )
                      : h(
                          rt.React.Fragment,
                          null,
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "outline",
                              size: "xs",
                              disabled: editable && readOnly,
                              onClick: () => {
                                onEdit(d.id);
                                onOpenChange(false);
                              },
                            },
                            "Edit",
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "outline",
                              size: "xs",
                              disabled: editable && readOnly,
                              onClick: () => onDelete(d),
                              className:
                                "border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong",
                            },
                            "Delete",
                          ),
                        ),
                  ),
                );
              }),
            ),
      );

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: `Dashboards (${dashboards.length})`,
        description:
          "Built-in starters are read-only; duplicate any starter or create a custom dashboard.",
        className: "sm:max-w-2xl",
      },
      h(
        "div",
        { className: "flex flex-col gap-4", "data-testid": "dashboards-directory" },
        renderGroup("Built-in starters", builtins),
        renderGroup("Custom dashboards", customs),
        h(
          "div",
          { className: "flex justify-end gap-2 pt-1" },
          h(
            P.Button,
            { type: "button", variant: "outline", size: "sm", onClick: () => onOpenChange(false) },
            "Close",
          ),
          !editable || !readOnly
            ? h(
                P.Button,
                {
                  type: "button",
                  size: "sm",
                  onClick: () => {
                    onOpenChange(false);
                    onNew();
                  },
                },
                h(icons.Plus, { className: "size-3.5" }),
                "New dashboard",
              )
            : null,
        ),
      ),
    );
  }

  function DashboardsUpgradeDialog({ open, action, onOpenChange }) {
    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: "Custom dashboards",
        description:
          action === "new"
            ? "Create custom telemetry dashboards with Thermite Pro or Enterprise."
            : "Edit and customize telemetry dashboards with Thermite Pro or Enterprise.",
        className: "sm:max-w-lg",
      },
      h(
        "div",
        {
          "data-testid": "dashboards-upgrade-modal",
          className: "relative overflow-hidden rounded-md border bg-background p-4",
          style: { minHeight: "230px" },
        },
        // Blurred dashboard editor preview
        h(
          "div",
          {
            "data-testid": "dashboards-upgrade-blurred-preview",
            "aria-hidden": true,
            className: "pointer-events-none select-none flex flex-col gap-3 opacity-50",
            style: { filter: "blur(3px)" },
          },
          h(
            "div",
            {
              className:
                "flex items-center justify-between gap-2 rounded-md border bg-surface-header px-3 py-2 text-xs text-quiet",
            },
            h("span", { className: "font-medium" }, "Custom dashboard layout"),
            h(
              "div",
              { className: "flex items-center gap-1.5" },
              h("span", { className: "rounded border bg-background px-2 py-0.5" }, "Add widget"),
              h("span", { className: "rounded border bg-background px-2 py-0.5" }, "Save changes"),
            ),
          ),
          h(
            "div",
            { className: "grid grid-cols-2 gap-3" },
            h(
              "div",
              { className: "flex flex-col gap-2 rounded-md border bg-background p-3" },
              h("span", { className: "text-xs font-medium text-quiet" }, "Token throughput"),
              h("div", { className: "h-12 rounded bg-muted" }),
            ),
            h(
              "div",
              { className: "flex flex-col gap-2 rounded-md border bg-background p-3" },
              h("span", { className: "text-xs font-medium text-quiet" }, "Run reliability"),
              h("div", { className: "h-12 rounded bg-muted" }),
            ),
          ),
        ),
        // Centered upgrade callout over blurred editor preview
        h(
          "div",
          {
            className: "absolute inset-0 flex items-center justify-center p-4",
            style: { backdropFilter: "blur(4px)" },
          },
          h(
            "div",
            {
              className:
                "flex w-full max-w-sm flex-col items-center gap-2 rounded-md border bg-card p-4 text-center shadow-sm",
            },
            h(icons.Lock, { className: "size-5 text-quiet" }),
            h(
              "div",
              { className: "text-sm font-semibold text-foreground" },
              "Custom dashboard editing",
            ),
            h(
              "p",
              { className: "text-xs text-soft" },
              "Creating and editing custom dashboards requires Thermite Pro (< $10M revenue) or Enterprise. Built-in starter dashboards remain fully viewable and filterable in Thermite OSS.",
            ),
            h(
              "div",
              { className: "mt-1 flex items-center justify-center" },
              h(
                P.Button,
                {
                  type: "button",
                  variant: "outline",
                  size: "sm",
                  "data-testid": "dashboards-upgrade-close-btn",
                  onClick: () => onOpenChange(false),
                },
                "Close",
              ),
            ),
          ),
        ),
      ),
    );
  }

  return function DashboardsPluginWorkbench(ctx) {
    const client = ctx?.client || rt.client;
    const navigate = ctx?.navigate || rt.navigate;
    const chartsState = useLazyCharts(rt);
    const isDesktop = useIsDesktop(rt);

    const [dashboards, setDashboards] = useState([]);
    const [savedViews, setSavedViews] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadErr, setLoadErr] = useState("");
    const [mutErr, setMutErr] = useState("");
    const [readOnly, setReadOnly] = useState(false);
    const [editable, setEditable] = useState(false);
    const [saving, setSaving] = useState(false);

    const [activeId, setActiveId] = useState(() => readDashboardQueryParam(ctx?.query));
    const [timeRange, setTimeRange] = useState("24h");
    const [appliedRange, setAppliedRange] = useState(() => ({ value: "24h", seq: 0 }));
    const [refreshKey, setRefreshKey] = useState(0);
    const rangeAbortRef = useRef(
      typeof AbortController === "function" ? new AbortController() : null,
    );
    const timeRangeDebounceRef = useRef(null);
    const statBatcher = useMemo(() => createStatQueryBatcher(client), [client]);

    const handleTimeRangeChange = useCallback((nextRange) => {
      setTimeRange(nextRange);
      rangeAbortRef.current?.abort();
      rangeAbortRef.current = typeof AbortController === "function" ? new AbortController() : null;
      if (timeRangeDebounceRef.current) {
        clearTimeout(timeRangeDebounceRef.current);
      }
      timeRangeDebounceRef.current = setTimeout(() => {
        timeRangeDebounceRef.current = null;
        setAppliedRange((prev) => ({ value: nextRange, seq: prev.seq + 1 }));
      }, TIME_RANGE_DEBOUNCE_MS);
    }, []);

    useEffect(
      () => () => {
        if (timeRangeDebounceRef.current) {
          clearTimeout(timeRangeDebounceRef.current);
          timeRangeDebounceRef.current = null;
        }
        rangeAbortRef.current?.abort();
      },
      [],
    );

    const [isEditing, setIsEditing] = useState(false);
    const [draftName, setDraftName] = useState("");
    const [draftDesc, setDraftDesc] = useState("");
    const [draftWidgets, setDraftWidgets] = useState([]);
    const [draggedId, setDraggedId] = useState(null);
    const [dragOverId, setDragOverId] = useState(null);

    const [widgetModal, setWidgetModal] = useState({ open: false, editing: null });
    const [saveDialog, setSaveDialog] = useState({ open: false, mode: "new" });
    const [upgradeModal, setUpgradeModal] = useState({ open: false, action: "edit" });
    const [directoryOpen, setDirectoryOpen] = useState(false);
    const [pendingDelete, setPendingDelete] = useState(null);
    const [statusNotice, setStatusNotice] = useState("");

    const [labelMaps, setLabelMaps] = useState(
      () =>
        labelMapsSessionCache.get(client)?.maps ?? {
          machineNameById: {},
          runNameById: {},
          campaignNameById: {},
          providerNameById: {},
        },
    );

    const initialDeepLinkRef = useRef(readDashboardQueryParam(ctx?.query));

    const fetchDashboards = useCallback(async () => {
      setLoading(true);
      setLoadErr("");
      try {
        const res = await client.callPlugin("GET", "/v1/plugins/dashboards/items");
        const list = Array.isArray(res?.dashboards) ? res.dashboards : [];
        setDashboards(list);
        setEditable(res?.editable === true);
        setActiveId((prev) => {
          const requested = prev || initialDeepLinkRef.current;
          if (requested && list.some((d) => d.id === requested)) return requested;
          return list[0]?.id || "";
        });
      } catch (e) {
        setLoadErr(errMsg(e));
      } finally {
        setLoading(false);
      }
    }, [client]);

    const refreshLabelMaps = useCallback(
      (opts) => {
        void loadDashboardLabelMaps(client, opts).then((maps) => {
          setLabelMaps(maps);
        });
      },
      [client],
    );

    useEffect(() => {
      let alive = true;
      void fetchDashboards();
      client
        .call("explorer.views_list", {})
        .then((res) => {
          if (alive && Array.isArray(res?.views)) setSavedViews(res.views);
        })
        .catch(() => {
          // Saved views are optional convenience presets inside WidgetBuilderDialog.
        });
      refreshLabelMaps();
      return () => {
        alive = false;
      };
    }, [fetchDashboards, client, refreshLabelMaps]);

    useEffect(() => {
      if (refreshKey > 0) refreshLabelMaps();
    }, [refreshKey, refreshLabelMaps]);

    // Honor deep-link changes from PluginTabContext.query (?dashboard=<id>).
    useEffect(() => {
      const requested = readDashboardQueryParam(ctx?.query);
      if (requested && !isEditing && dashboards.some((d) => d.id === requested)) {
        setActiveId(requested);
      }
    }, [ctx?.query, dashboards, isEditing]);

    const active = useMemo(
      () => dashboards.find((d) => d.id === activeId) || dashboards[0] || null,
      [dashboards, activeId],
    );

    useEffect(() => {
      if (!active) return;
      setDraftName(active.name);
      setDraftDesc(active.description || "");
      setDraftWidgets(active.widgets || []);
      if (active.defaultWindow && TIME_RANGE_MS[active.defaultWindow]) {
        setTimeRange((prev) => prev || active.defaultWindow);
      }
      if (active.builtin) setIsEditing(false);
    }, [active]);

    const selectDashboard = (id) => {
      setActiveId(id);
      setStatusNotice("");
      setMutErr("");
      const nextHash = `#/plugins/${TAB_ID}?dashboard=${encodeURIComponent(id)}`;
      if (typeof window !== "undefined" && window.location.hash !== nextHash) {
        if (typeof navigate === "function") {
          navigate(nextHash);
        } else {
          window.location.hash = nextHash;
        }
      }
    };

    const goExplorer = useCallback(
      (key, value, extraSource) => {
        const hash = buildExplorerDrillHash(key, value, extraSource);
        if (typeof navigate === "function") navigate(hash);
        else if (typeof window !== "undefined") window.location.hash = hash;
      },
      [navigate],
    );

    const persistDashboard = async (payload) => {
      setSaving(true);
      setMutErr("");
      try {
        const res = await client.callPlugin("POST", "/v1/plugins/dashboards/items", payload);
        const saved = res?.dashboard;
        if (saved) {
          setDashboards((prev) => {
            const exists = prev.some((d) => d.id === saved.id);
            return exists ? prev.map((d) => (d.id === saved.id ? saved : d)) : [...prev, saved];
          });
          selectDashboard(saved.id);
        }
        return saved;
      } catch (e) {
        if (is403(e)) setReadOnly(true);
        setMutErr(errMsg(e));
        return null;
      } finally {
        setSaving(false);
      }
    };

    const openUpgradeModal = (action) => {
      setUpgradeModal({ open: true, action });
    };

    const enterEdit = (target) => {
      if (!editable) {
        openUpgradeModal("edit");
        return;
      }
      const d = target || active;
      if (!d || d.builtin || readOnly) return;
      setDraftName(d.name);
      setDraftDesc(d.description || "");
      setDraftWidgets(d.widgets || []);
      setIsEditing(true);
      setStatusNotice("");
      setMutErr("");
    };

    const handleDuplicateAndEdit = async (source) => {
      if (!editable) {
        openUpgradeModal("edit");
        return;
      }
      if (!source || readOnly) return;
      const saved = await persistDashboard({
        name: `${source.name} (Copy)`,
        description: source.description || "",
        scope: source.scope === "workspace" ? "workspace" : source.scope,
        ...(source.scope !== "workspace" && source.scopeId ? { scopeId: source.scopeId } : {}),
        defaultWindow: source.defaultWindow || timeRange || "24h",
        widgets: (source.widgets || []).map((w, i) => ({
          ...w,
          id: `${w.id.slice(0, 40)}_c${i}`,
        })),
      });
      if (saved) {
        setDraftName(saved.name);
        setDraftDesc(saved.description || "");
        setDraftWidgets(saved.widgets || []);
        setIsEditing(true);
        setStatusNotice(`Created editable copy "${saved.name}".`);
      }
    };

    const handleSaveChanges = async () => {
      if (!active || active.builtin) return;
      const saved = await persistDashboard({
        id: active.id,
        name: draftName.trim() || active.name,
        description: draftDesc.trim(),
        scope: active.scope || "workspace",
        ...(active.scope !== "workspace" && active.scopeId ? { scopeId: active.scopeId } : {}),
        ...(active.scopeRunIds ? { scopeRunIds: active.scopeRunIds } : {}),
        ...(active.scopeCampaignIds ? { scopeCampaignIds: active.scopeCampaignIds } : {}),
        defaultWindow: timeRange || active.defaultWindow || "24h",
        widgets: draftWidgets,
      });
      if (saved) {
        setIsEditing(false);
        setStatusNotice(`Saved "${saved.name}".`);
      }
    };

    const handleCancelEdit = () => {
      if (active) {
        setDraftName(active.name);
        setDraftDesc(active.description || "");
        setDraftWidgets(active.widgets || []);
      }
      setIsEditing(false);
      setMutErr("");
    };

    const handleSaveNewOrCopy = async ({ name, description, blank }) => {
      const sourceWidgets = blank ? [] : isEditing ? draftWidgets : active?.widgets || [];
      const saved = await persistDashboard({
        name,
        description,
        scope: "workspace",
        defaultWindow: timeRange || "24h",
        widgets: sourceWidgets.map((w, i) => ({
          ...w,
          id: `${w.id.slice(0, 40)}_n${i}`,
        })),
      });
      if (saved) {
        setSaveDialog((prev) => ({ ...prev, open: false }));
        setDraftName(saved.name);
        setDraftDesc(saved.description || "");
        setDraftWidgets(saved.widgets || []);
        setIsEditing(blank);
        setStatusNotice(
          blank ? `Created "${saved.name}". Add widgets below.` : `Saved copy "${saved.name}".`,
        );
      }
    };

    const handleDeleteDashboard = async (target) => {
      if (!target || target.builtin) return;
      setSaving(true);
      setMutErr("");
      try {
        await client.callPlugin(
          "DELETE",
          `/v1/plugins/dashboards/items/${encodeURIComponent(target.id)}`,
        );
        setDashboards((prev) => {
          const remaining = prev.filter((d) => d.id !== target.id);
          if (activeId === target.id && remaining[0]) {
            selectDashboard(remaining[0].id);
          }
          return remaining;
        });
        setIsEditing(false);
        setPendingDelete(null);
        setStatusNotice(`Deleted "${target.name}".`);
      } catch (e) {
        if (is403(e)) setReadOnly(true);
        setMutErr(errMsg(e));
      } finally {
        setSaving(false);
      }
    };

    const handleMoveWidget = (idx, delta) => {
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= draftWidgets.length) return;
      setDraftWidgets((prev) => {
        const next = [...prev];
        const [moved] = next.splice(idx, 1);
        if (moved) next.splice(nextIdx, 0, moved);
        return next;
      });
    };

    const handleDropWidget = (targetId) => {
      if (!draggedId || draggedId === targetId) {
        setDraggedId(null);
        setDragOverId(null);
        return;
      }
      setDraftWidgets((prev) => {
        const fromIdx = prev.findIndex((w) => w.id === draggedId);
        const toIdx = prev.findIndex((w) => w.id === targetId);
        if (fromIdx < 0 || toIdx < 0) return prev;
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        if (moved) next.splice(toIdx, 0, moved);
        return next;
      });
      setDraggedId(null);
      setDragOverId(null);
    };

    const handleSaveWidget = (nextWidget) => {
      setDraftWidgets((prev) => {
        const exists = prev.some((w) => w.id === nextWidget.id);
        return exists
          ? prev.map((w) => (w.id === nextWidget.id ? nextWidget : w))
          : [...prev, nextWidget];
      });
    };

    const builtins = dashboards.filter((d) => d.builtin);
    const customs = dashboards.filter((d) => !d.builtin);
    const widgets = isEditing ? draftWidgets : active?.widgets || [];

    return h(
      M.Workbench,
      null,
      h(M.WorkbenchBar, {
        title: "Dashboards",
        meta: active ? active.name : "Telemetry dashboards",
        actions: h(
          "div",
          { className: "flex items-center gap-1.5" },
          h(
            P.NativeSelect,
            {
              "aria-label": "Dashboard time range",
              "data-testid": "dashboard-time-range",
              size: "sm",
              value: timeRange,
              onChange: (e) => handleTimeRangeChange(e.target.value),
              className: "w-28 [&_select]:text-base md:[&_select]:text-xs",
            },
            ...TIME_RANGE_OPTIONS.map((opt) =>
              h(P.NativeSelectOption, { key: opt.value, value: opt.value }, opt.label),
            ),
          ),
          h(
            P.Button,
            {
              type: "button",
              variant: "outline",
              size: "icon-xs",
              "aria-label": "Refresh dashboard widgets",
              onClick: () => setRefreshKey((k) => k + 1),
              className: "size-7 text-soft hover:text-foreground",
            },
            h(icons.RefreshCw, { className: "size-3.5" }),
          ),
        ),
      }),
      loading
        ? h("div", { className: "p-5" }, h(M.Loading, { what: "Loading dashboards" }))
        : loadErr
          ? h(
              "div",
              { className: "p-5" },
              h(
                M.Wrong,
                { said: loadErr },
                h(
                  P.Button,
                  { type: "button", variant: "outline", size: "sm", onClick: fetchDashboards },
                  "Retry",
                ),
              ),
            )
          : !active
            ? h(
                "div",
                { className: "p-5" },
                h(M.Empty, null, "No dashboards are available for your current scope."),
              )
            : h(
                "div",
                {
                  "data-testid": "dashboards-plugin-canvas",
                  className: "flex min-h-0 flex-1 flex-col overflow-hidden bg-background",
                },
                // Dedicated Dashboards Control Bar
                h(
                  "div",
                  {
                    "data-testid": "dashboards-toolbar",
                    className:
                      "flex flex-none flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-4 py-2 md:px-5",
                  },
                  h(
                    "div",
                    { className: "flex min-w-0 flex-wrap items-center gap-2" },
                    h(
                      P.NativeSelect,
                      {
                        "aria-label": "Select dashboard",
                        "data-testid": "dashboard-picker",
                        size: "sm",
                        value: active.id,
                        disabled: isEditing,
                        onChange: (e) => selectDashboard(e.target.value),
                        className:
                          "w-72 max-w-full [&_select]:pr-8 [&_select]:text-base md:[&_select]:text-xs",
                      },
                      h(
                        P.NativeSelectOptGroup,
                        { label: "Built-in starters" },
                        ...builtins.map((d) =>
                          h(P.NativeSelectOption, { key: d.id, value: d.id }, d.name),
                        ),
                      ),
                      customs.length > 0
                        ? h(
                            P.NativeSelectOptGroup,
                            { label: "Custom dashboards" },
                            ...customs.map((d) =>
                              h(P.NativeSelectOption, { key: d.id, value: d.id }, d.name),
                            ),
                          )
                        : null,
                    ),
                    h(
                      P.Button,
                      {
                        type: "button",
                        variant: "outline",
                        size: "xs",
                        disabled: isEditing,
                        "data-testid": "dashboards-directory-btn",
                        onClick: () => setDirectoryOpen(true),
                      },
                      h(icons.LayoutGrid, { className: "size-3" }),
                      `All dashboards (${dashboards.length})`,
                    ),
                    active.builtin
                      ? h(
                          "span",
                          {
                            "data-testid": "dashboard-builtin-badge",
                            className:
                              "inline-flex items-center gap-1 font-mono text-[11px] text-quiet",
                          },
                          h(icons.Lock, { className: "size-3" }),
                          "Built-in · Read-only",
                        )
                      : isEditing
                        ? h(M.Status, { tone: "working" }, "Editing")
                        : h(
                            "span",
                            { className: "font-mono text-[11px] text-quiet" },
                            formatUpdatedAt(active.updatedAt),
                          ),
                  ),
                  h(
                    "div",
                    { className: "flex flex-wrap items-center gap-1.5" },
                    isEditing
                      ? h(
                          rt.React.Fragment,
                          null,
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "outline",
                              size: "xs",
                              "data-testid": "dashboard-add-widget-btn",
                              onClick: () => setWidgetModal({ open: true, editing: null }),
                            },
                            h(icons.Plus, { className: "size-3" }),
                            "Add widget",
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "outline",
                              size: "xs",
                              "data-testid": "dashboard-save-as-btn",
                              onClick: () => setSaveDialog({ open: true, mode: "save_as" }),
                            },
                            h(icons.Copy, { className: "size-3" }),
                            "Save as…",
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              variant: "outline",
                              size: "xs",
                              "data-testid": "dashboard-cancel-edit-btn",
                              onClick: handleCancelEdit,
                            },
                            "Cancel",
                          ),
                          h(
                            P.Button,
                            {
                              type: "button",
                              size: "xs",
                              disabled: saving,
                              "data-testid": "dashboard-save-changes-btn",
                              onClick: handleSaveChanges,
                            },
                            h(icons.Check, { className: "size-3" }),
                            saving ? "Saving…" : "Save changes",
                          ),
                        )
                      : !editable
                        ? h(
                            rt.React.Fragment,
                            null,
                            h(
                              P.Button,
                              {
                                type: "button",
                                variant: "outline",
                                size: "xs",
                                "data-testid": "dashboard-edit-btn",
                                onClick: () => openUpgradeModal("edit"),
                              },
                              h(icons.Pencil, { className: "size-3" }),
                              "Edit dashboard",
                            ),
                            h(
                              P.Button,
                              {
                                type: "button",
                                size: "xs",
                                "data-testid": "dashboard-new-btn",
                                onClick: () => openUpgradeModal("new"),
                              },
                              h(icons.Plus, { className: "size-3" }),
                              "New dashboard",
                            ),
                          )
                        : active.builtin
                          ? h(
                              rt.React.Fragment,
                              null,
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  variant: "outline",
                                  size: "xs",
                                  disabled: saving || readOnly,
                                  "data-testid": "dashboard-duplicate-edit-btn",
                                  onClick: () => handleDuplicateAndEdit(active),
                                },
                                h(icons.Copy, { className: "size-3" }),
                                "Duplicate & edit",
                              ),
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  size: "xs",
                                  disabled: saving || readOnly,
                                  "data-testid": "dashboard-new-btn",
                                  onClick: () => setSaveDialog({ open: true, mode: "new" }),
                                },
                                h(icons.Plus, { className: "size-3" }),
                                "New dashboard",
                              ),
                            )
                          : h(
                              rt.React.Fragment,
                              null,
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  variant: "outline",
                                  size: "xs",
                                  disabled: readOnly,
                                  "data-testid": "dashboard-edit-btn",
                                  onClick: () => enterEdit(active),
                                },
                                h(icons.Pencil, { className: "size-3" }),
                                "Edit",
                              ),
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  variant: "outline",
                                  size: "xs",
                                  disabled: readOnly,
                                  "data-testid": "dashboard-save-as-btn",
                                  onClick: () => setSaveDialog({ open: true, mode: "save_as" }),
                                },
                                h(icons.Copy, { className: "size-3" }),
                                "Save as…",
                              ),
                              !readOnly
                                ? h(
                                    M.Menu,
                                    {
                                      lines: [
                                        {
                                          label: "Duplicate & edit",
                                          icon: icons.Copy,
                                          onChoose: () => void handleDuplicateAndEdit(active),
                                        },
                                        {
                                          label: "Delete dashboard",
                                          icon: icons.Trash2,
                                          red: true,
                                          onChoose: () => setPendingDelete(active),
                                        },
                                      ],
                                    },
                                    h(
                                      P.Button,
                                      {
                                        type: "button",
                                        variant: "outline",
                                        size: "icon-xs",
                                        "aria-label": "More dashboard actions",
                                        className: "size-7 text-soft hover:text-foreground",
                                      },
                                      h(icons.MoreHorizontal, { className: "size-3.5" }),
                                    ),
                                  )
                                : null,
                              h(
                                P.Button,
                                {
                                  type: "button",
                                  size: "xs",
                                  disabled: saving || readOnly,
                                  "data-testid": "dashboard-new-btn",
                                  onClick: () => setSaveDialog({ open: true, mode: "new" }),
                                },
                                h(icons.Plus, { className: "size-3" }),
                                "New dashboard",
                              ),
                            ),
                  ),
                ),
                // Scrollable Dashboard Canvas
                h(
                  "div",
                  { className: "min-h-0 flex-1 overflow-y-auto p-4 md:p-5" },
                  h(
                    "div",
                    { className: "mx-auto flex w-full max-w-[1440px] flex-col gap-4" },
                    readOnly
                      ? h(
                          M.Callout,
                          { tone: "neutral", eyebrow: "dashboards:read only" },
                          "Current grant cannot save or delete custom dashboards.",
                        )
                      : null,
                    mutErr
                      ? h(M.Callout, { tone: "wrong", eyebrow: "Action failed" }, mutErr)
                      : null,
                    statusNotice
                      ? h(
                          M.Callout,
                          { tone: "good", className: "px-3 py-2" },
                          h("span", { className: "text-xs font-medium text-good" }, statusNotice),
                        )
                      : null,
                    isEditing
                      ? h(
                          "div",
                          { className: "flex flex-col gap-2.5 border-b pb-3" },
                          h(
                            "div",
                            { className: "grid grid-cols-1 gap-2.5 sm:grid-cols-2" },
                            h(
                              "div",
                              { className: "flex flex-col gap-1" },
                              h(
                                "label",
                                {
                                  htmlFor: "edit-dash-name",
                                  className: "text-[11px] font-medium text-quiet",
                                },
                                "Dashboard title",
                              ),
                              h(P.Input, {
                                id: "edit-dash-name",
                                "data-testid": "edit-dashboard-title-input",
                                value: draftName,
                                onChange: (e) => setDraftName(e.target.value),
                                className: "h-8 text-base font-semibold sm:text-xs",
                              }),
                            ),
                            h(
                              "div",
                              { className: "flex flex-col gap-1" },
                              h(
                                "label",
                                {
                                  htmlFor: "edit-dash-desc",
                                  className: "text-[11px] font-medium text-quiet",
                                },
                                "Description",
                              ),
                              h(P.Input, {
                                id: "edit-dash-desc",
                                value: draftDesc,
                                onChange: (e) => setDraftDesc(e.target.value),
                                placeholder: "Optional dashboard summary",
                                className: "h-8 text-base sm:text-xs",
                              }),
                            ),
                          ),
                          h(
                            "p",
                            { className: "text-[11px] text-quiet" },
                            "Drag widget handles or use ← / → to rearrange · Use ⅓ / ½ / Full to resize · Click pencil to edit query settings.",
                          ),
                        )
                      : h(
                          "div",
                          { className: "flex flex-wrap items-baseline justify-between gap-2" },
                          h(
                            "div",
                            null,
                            h(
                              "h2",
                              { className: "text-sm font-semibold text-foreground" },
                              active.name,
                            ),
                            active.description
                              ? h("p", { className: "text-xs text-quiet" }, active.description)
                              : null,
                          ),
                          h(
                            "span",
                            { className: "font-mono text-[11px] text-quiet" },
                            `${widgets.length} ${widgets.length === 1 ? "widget" : "widgets"}`,
                          ),
                        ),
                    widgets.length === 0
                      ? h(
                          M.Empty,
                          {
                            action:
                              !active.builtin && !readOnly
                                ? h(
                                    P.Button,
                                    {
                                      type: "button",
                                      size: "sm",
                                      onClick: () => {
                                        if (!isEditing) enterEdit(active);
                                        setWidgetModal({ open: true, editing: null });
                                      },
                                    },
                                    h(icons.Plus, { className: "size-3.5" }),
                                    "Add first widget",
                                  )
                                : undefined,
                          },
                          "This dashboard has no widgets yet. Add a bar chart, stacked bar, line chart, KPI stat, or Explorer query table.",
                        )
                      : h(
                          "div",
                          {
                            className: "grid gap-4",
                            style: {
                              gridTemplateColumns: isDesktop
                                ? "repeat(12, minmax(0, 1fr))"
                                : "minmax(0, 1fr)",
                            },
                          },
                          ...widgets.map((w, idx) => {
                            const span = w.colSpan === 4 ? 4 : w.colSpan === 6 ? 6 : 12;
                            const isDropTarget =
                              isEditing && dragOverId === w.id && draggedId !== w.id;
                            return h(
                              "section",
                              {
                                key: w.id,
                                "aria-label": w.title,
                                "data-testid": `dashboard-widget-${w.id}`,
                                draggable: isEditing,
                                onDragStart: () => {
                                  if (isEditing) setDraggedId(w.id);
                                },
                                onDragOver: (e) => {
                                  if (!isEditing) return;
                                  e.preventDefault();
                                  setDragOverId(w.id);
                                },
                                onDragLeave: () => {
                                  if (dragOverId === w.id) setDragOverId(null);
                                },
                                onDrop: (e) => {
                                  if (!isEditing) return;
                                  e.preventDefault();
                                  handleDropWidget(w.id);
                                },
                                onDragEnd: () => {
                                  setDraggedId(null);
                                  setDragOverId(null);
                                },
                                style: isDesktop
                                  ? { gridColumn: `span ${span} / span ${span}` }
                                  : undefined,
                                className: isDropTarget
                                  ? "flex min-w-0 flex-col gap-3 rounded-md border bg-card p-4 transition-colors border-brand-accent bg-brand-accent-tint/50"
                                  : "flex min-w-0 flex-col gap-3 rounded-md border bg-card p-4 transition-colors",
                              },
                              h(
                                "div",
                                { className: "flex flex-wrap items-start justify-between gap-2" },
                                h(
                                  "div",
                                  { className: "flex min-w-0 items-start gap-1.5" },
                                  isEditing
                                    ? h(
                                        "span",
                                        {
                                          title: "Drag to rearrange",
                                          style: {
                                            cursor: draggedId === w.id ? "grabbing" : "grab",
                                          },
                                          className: "mt-0.5 text-quiet hover:text-foreground",
                                        },
                                        h(icons.GripVertical, { className: "size-3.5" }),
                                      )
                                    : null,
                                  h(
                                    "div",
                                    { className: "min-w-0" },
                                    h(
                                      "h3",
                                      {
                                        className: "truncate text-xs font-semibold text-foreground",
                                      },
                                      w.title,
                                    ),
                                    h(
                                      "div",
                                      { className: "truncate font-mono text-[10.5px] text-quiet" },
                                      formatWidgetSubtitle(w),
                                    ),
                                  ),
                                ),
                                isEditing
                                  ? h(
                                      "div",
                                      { className: "flex flex-wrap items-center gap-1" },
                                      h(
                                        P.Button,
                                        {
                                          type: "button",
                                          variant: "outline",
                                          size: "icon-xs",
                                          disabled: idx === 0,
                                          "aria-label": `Move ${w.title} earlier`,
                                          "data-testid": `widget-move-prev-${w.id}`,
                                          onClick: () => handleMoveWidget(idx, -1),
                                          className: "size-6",
                                        },
                                        h(icons.ArrowLeft, { className: "size-3" }),
                                      ),
                                      h(
                                        P.Button,
                                        {
                                          type: "button",
                                          variant: "outline",
                                          size: "icon-xs",
                                          disabled: idx === widgets.length - 1,
                                          "aria-label": `Move ${w.title} later`,
                                          "data-testid": `widget-move-next-${w.id}`,
                                          onClick: () => handleMoveWidget(idx, 1),
                                          className: "size-6",
                                        },
                                        h(icons.ArrowRight, { className: "size-3" }),
                                      ),
                                      h(M.Segmented, {
                                        small: true,
                                        label: `Width for ${w.title}`,
                                        chosen: String(span),
                                        onChoose: (v) =>
                                          setDraftWidgets((prev) =>
                                            prev.map((item) =>
                                              item.id === w.id
                                                ? { ...item, colSpan: Number(v) }
                                                : item,
                                            ),
                                          ),
                                        options: [
                                          { value: "4", label: "⅓" },
                                          { value: "6", label: "½" },
                                          { value: "12", label: "Full" },
                                        ],
                                      }),
                                      h(
                                        P.Button,
                                        {
                                          type: "button",
                                          variant: "outline",
                                          size: "icon-xs",
                                          "aria-label": `Edit ${w.title}`,
                                          "data-testid": `widget-edit-${w.id}`,
                                          onClick: () => setWidgetModal({ open: true, editing: w }),
                                          className: "size-6",
                                        },
                                        h(icons.Pencil, { className: "size-3" }),
                                      ),
                                      h(
                                        P.Button,
                                        {
                                          type: "button",
                                          variant: "outline",
                                          size: "icon-xs",
                                          "aria-label": `Remove ${w.title}`,
                                          "data-testid": `widget-remove-${w.id}`,
                                          onClick: () =>
                                            setDraftWidgets((prev) =>
                                              prev.filter((item) => item.id !== w.id),
                                            ),
                                          className:
                                            "size-6 border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong",
                                        },
                                        h(icons.Trash2, { className: "size-3" }),
                                      ),
                                    )
                                  : null,
                              ),
                              h(WidgetBody, {
                                widget: w,
                                client,
                                timeRange: appliedRange.value,
                                rangeSeq: appliedRange.seq,
                                refreshKey,
                                interactive: !isEditing,
                                onDrillDown: goExplorer,
                                chartsState,
                                savedViews,
                                labelMaps,
                                statBatcher,
                                rangeAbortRef,
                              }),
                            );
                          }),
                        ),
                  ),
                ),
                h(WidgetBuilderDialog, {
                  open: widgetModal.open,
                  onOpenChange: (open) => setWidgetModal((prev) => ({ ...prev, open })),
                  initialWidget: widgetModal.editing,
                  onSave: handleSaveWidget,
                  client,
                  timeRange,
                  chartsState,
                  savedViews,
                  labelMaps,
                }),
                h(SaveDashboardDialog, {
                  open: saveDialog.open,
                  mode: saveDialog.mode,
                  initialName:
                    saveDialog.mode === "save_as" ? `${draftName || active.name} (Copy)` : "",
                  initialDescription:
                    saveDialog.mode === "save_as" ? draftDesc || active.description || "" : "",
                  busy: saving,
                  onOpenChange: (open) => setSaveDialog((prev) => ({ ...prev, open })),
                  onConfirm: handleSaveNewOrCopy,
                }),
                h(DashboardsDirectoryDialog, {
                  open: directoryOpen,
                  onOpenChange: setDirectoryOpen,
                  dashboards,
                  activeId: active.id,
                  readOnly,
                  editable,
                  onSelect: (id) => {
                    setIsEditing(false);
                    selectDashboard(id);
                  },
                  onDuplicate: (d) => void handleDuplicateAndEdit(d),
                  onEdit: (id) => {
                    if (!editable) {
                      openUpgradeModal("edit");
                      return;
                    }
                    selectDashboard(id);
                    const found = dashboards.find((d) => d.id === id);
                    if (found) enterEdit(found);
                  },
                  onDelete: (d) => (editable ? setPendingDelete(d) : openUpgradeModal("edit")),
                  onNew: () =>
                    editable ? setSaveDialog({ open: true, mode: "new" }) : openUpgradeModal("new"),
                }),
                h(DashboardsUpgradeDialog, {
                  open: upgradeModal.open,
                  action: upgradeModal.action,
                  onOpenChange: (open) => setUpgradeModal((prev) => ({ ...prev, open })),
                }),
                h(M.Confirm, {
                  open: pendingDelete !== null,
                  onOpenChange: (open) => {
                    if (!open) setPendingDelete(null);
                  },
                  title: pendingDelete ? `Delete "${pendingDelete.name}"?` : "",
                  text: "This custom dashboard and its widget layout will be permanently removed.",
                  keep: "Cancel",
                  lose: "Delete",
                  onLose: () => {
                    if (pendingDelete) void handleDeleteDashboard(pendingDelete);
                  },
                }),
              ),
    );
  };
}

export function registerDashboardsUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt || typeof rt.registerTab !== "function") return () => {};
  const Workbench = makeDashboardsWorkbench(rt);
  const icons = makeIcons(rt);
  return rt.registerTab({
    id: TAB_ID,
    label: "Dashboards",
    pluginName: PLUGIN_NAME,
    icon: icons.LayoutDashboard,
    navSection: "before-explorer",
    navOrder: 10,
    layout: "workbench",
    showInNav: true,
    render: (ctx) => rt.React.createElement(Workbench, ctx),
  });
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerDashboardsUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
