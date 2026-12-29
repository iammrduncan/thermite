// Zero-bare-import browser ESM module served at /v1/plugins/nats/ui.js.
// Consumes React, Magnesium parts/primitives, client, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN = "nats";
const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const HOUR = 3600;
const DAY = 86400;
const STREAMS = ["EVENTS", "JOBS", "LIVE"];
const SRC_LBL = {
  sys: "$SYS",
  http: "HTTP :8222",
  js_only: "$JS.API only",
  in_memory: "In-Memory",
  unavailable: "Unavailable",
};
const DEFAULTS = {
  EVENTS: {
    name: "EVENTS",
    subjects: ["t.run.*.ev.*", "t.run.*.attempt.*", "t.run.*.need.*", "t.machine.*.ev.*"],
    retention: "limits",
    storage: "file",
    discard: "new",
    discardNewPerSubject: false,
    compression: "s2",
    maxAgeSec: 0,
    maxBytes: -1,
    maxMsgsPerSubject: -1,
    maxMsgSizeBytes: -1,
    duplicateWindowSec: 0,
  },
  JOBS: {
    name: "JOBS",
    subjects: ["t.machine.*.job.dispatch", "t.machine.*.job.result"],
    retention: "workqueue",
    storage: "file",
    discard: "new",
    discardNewPerSubject: true,
    compression: "none",
    maxAgeSec: 7 * DAY,
    maxBytes: -1,
    maxMsgsPerSubject: 256,
    maxMsgSizeBytes: MIB,
    duplicateWindowSec: 7 * DAY,
  },
  LIVE: {
    name: "LIVE",
    subjects: ["t.run.*.live.*", "t.machine.*.job.*.live", "t.need.*.live", "t.live.*.*"],
    retention: "limits",
    storage: "file",
    discard: "old",
    discardNewPerSubject: false,
    compression: "none",
    maxAgeSec: HOUR,
    maxBytes: 256 * MIB,
    maxMsgsPerSubject: 1000,
    maxMsgSizeBytes: -1,
    duplicateWindowSec: 0,
  },
};

const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const is403 = (e) => e?.code === "FORBIDDEN" || e?.status === 403;
const fmtNum = (n) => Number(n ?? 0).toLocaleString("en-US");
const normStr = (raw) =>
  String(raw ?? "")
    .trim()
    .toLowerCase();

function fmtBytes(n) {
  if (n === -1) return "Unlimited";
  if (n == null || !Number.isFinite(Number(n))) return "—";
  const v = Number(n);
  if (v === 0) return "0 B";
  const a = Math.abs(v);
  if (a >= GIB) return `${(v / GIB).toFixed(v % GIB === 0 ? 0 : 2)} GiB`;
  if (a >= MIB) return `${(v / MIB).toFixed(v % MIB === 0 ? 0 : 1)} MiB`;
  if (a >= KIB) return `${(v / KIB).toFixed(v % KIB === 0 ? 0 : 1)} KiB`;
  return `${Math.round(v)} B`;
}

function fmtBytesIn(n) {
  if (n === -1) return "-1";
  if (n >= GIB && n % GIB === 0) return `${n / GIB} GiB`;
  if (n >= MIB && n % MIB === 0) return `${n / MIB} MiB`;
  if (n >= KIB && n % KIB === 0) return `${n / KIB} KiB`;
  return `${n} B`;
}

function fmtDur(sec, zero = "Unlimited") {
  if (sec === 0) return zero;
  if (sec == null || !Number.isFinite(Number(sec))) return "—";
  const s = Math.round(Number(sec));
  if (s % DAY === 0) return `${s / DAY}d`;
  if (s % HOUR === 0) return `${s / HOUR}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

function fmtUp(sec) {
  const s = Math.max(0, Math.floor(Number(sec ?? 0)));
  const d = Math.floor(s / DAY);
  const hr = Math.floor((s % DAY) / HOUR);
  const m = Math.floor((s % HOUR) / 60);
  return d > 0 ? `${d}d ${hr}h ${m}m` : hr > 0 ? `${hr}h ${m}m` : `${m}m ${s % 60}s`;
}

function parseDur(raw) {
  const s = normStr(raw);
  if (!s) return null;
  if (s === "0" || s === "0s" || s === "unlimited" || s === "default") return 0;
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/.exec(s);
  if (!m) return null;
  const v = Math.round(Number(m[1]) * ({ d: DAY, h: HOUR, m: 60, s: 1 }[m[2][0]] ?? 1));
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function parseBytes(raw) {
  const s = normStr(raw);
  if (!s) return null;
  if (s === "-1" || s === "unlimited" || s === "default") return -1;
  if (s === "0" || s === "0b") return 0;
  if (/^-?\d+$/.test(s)) return Number(s);
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)$/.exec(s);
  if (!m) return null;
  const mult = { b: 1, kb: KIB, kib: KIB, mb: MIB, mib: MIB, gb: GIB, gib: GIB }[m[2]] ?? 1;
  const v = Math.round(Number(m[1]) * mult);
  return Number.isSafeInteger(v) ? v : null;
}

function parseIntLim(raw) {
  const s = normStr(raw);
  if (!s) return null;
  if (s === "-1" || s === "unlimited") return -1;
  if (!/^-?\d+$/.test(s)) return null;
  const v = Number(s);
  return Number.isSafeInteger(v) ? v : null;
}

function fmtField(field, v) {
  if (field === "maxAgeSec") return `${v} (${fmtDur(v, "unlimited")})`;
  if (field === "duplicateWindowSec") return `${v} (${fmtDur(v, "2m server default")})`;
  if (field === "maxBytes") return `${v} (${fmtBytes(v)})`;
  if (field === "maxMsgSizeBytes") return `${v} (${v === -1 ? "server default" : fmtBytes(v)})`;
  if (field === "maxMsgsPerSubject") return `${v}${v === -1 ? " (unlimited)" : ""}`;
  return String(v);
}

function buildDiff(title, diffs) {
  if (!diffs?.length) return "";
  const out = [`@@ -1,${diffs.length} +1,${diffs.length} @@ ${title}`];
  for (const d of diffs) {
    out.push(`- ${d.field}: ${fmtField(d.field, d.before)}`);
    out.push(`+ ${d.field}: ${fmtField(d.field, d.after)}`);
  }
  return out.join("\n");
}

const mkDraft = (c, stream) => ({
  maxAgeRaw: fmtDur(c.maxAgeSec, "0"),
  maxBytesRaw: fmtBytesIn(c.maxBytes),
  maxMsgsRaw: String(c.maxMsgsPerSubject),
  maxMsgSizeRaw: fmtBytesIn(c.maxMsgSizeBytes),
  dupWindowRaw: fmtDur(c.duplicateWindowSec, "0"),
  discard: c.discard,
  discardNewPerSubject: Boolean(c.discardNewPerSubject),
  compression: c.compression,
  allowHistoryDiscard: stream === "EVENTS" && (c.discard === "old" || c.maxAgeSec > 0),
  reason: "",
});

function parseDraft(stream, d, eff) {
  const err = {};
  const age = parseDur(d.maxAgeRaw);
  const bytes = parseBytes(d.maxBytesRaw);
  const msgs = parseIntLim(d.maxMsgsRaw);
  const msgSz = parseBytes(d.maxMsgSizeRaw);
  const dup = parseDur(d.dupWindowRaw);
  if (age === null) err.maxAgeSec = "Use 0 or duration (60s, 1h, 7d).";
  if (bytes === null || bytes === 0) err.maxBytes = "Use -1 or size (256 MiB, 2 GiB); 0 invalid.";
  if (msgs === null || msgs === 0) err.maxMsgsPerSubject = "Use -1 or positive int; 0 invalid.";
  if (msgSz === null || msgSz === 0) err.maxMsgSizeBytes = "Use -1 or size (64 KiB, 1 MiB).";
  if (dup === null) err.duplicateWindowSec = "Use 0 (2m default) or duration (60s, 7d).";
  const next = {
    maxAgeSec: age ?? eff.maxAgeSec,
    maxBytes: bytes ?? eff.maxBytes,
    maxMsgsPerSubject: msgs ?? eff.maxMsgsPerSubject,
    maxMsgSizeBytes: msgSz ?? eff.maxMsgSizeBytes,
    duplicateWindowSec: dup ?? eff.duplicateWindowSec,
    discard: d.discard,
    discardNewPerSubject: Boolean(d.discardNewPerSubject),
    compression: d.compression,
  };
  const patch = {};
  for (const k of Object.keys(next)) if (next[k] !== eff[k]) patch[k] = next[k];
  const needsAck =
    stream === "EVENTS" &&
    (next.discard === "old" ||
      next.maxAgeSec > 0 ||
      next.maxBytes > 0 ||
      next.maxMsgsPerSubject > 0);
  return { patch, err, changed: Object.keys(patch).length, needsAck };
}

async function callNats(client, method, path, input, opts) {
  if (typeof client?.callPlugin === "function") return client.callPlugin(method, path, input, opts);
  const isQ = method === "GET" || method === "DELETE";
  let url = path;
  if (isQ && input && typeof input === "object") {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(input)) if (v !== undefined) qs.append(k, String(v));
    if (qs.size) url = `${path}?${qs}`;
  }
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(!isQ && input !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(!isQ && input !== undefined ? { body: JSON.stringify(input) } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  const text = await res.text();
  let data = {};
  try {
    if (text) data = JSON.parse(text);
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const e = new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
    e.status = res.status;
    e.code = data?.error?.code;
    throw e;
  }
  return data;
}

function makeKit(rt) {
  const h = rt.React.createElement;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;
  const mono = (cls, text, extra) => h("span", { className: `font-mono ${cls}`, ...extra }, text);
  const row = (cls, ...c) => h("div", { className: `flex ${cls}` }, ...c);
  const col = (cls, ...c) => h("div", { className: `flex min-w-0 flex-col ${cls}` }, ...c);
  const btn = (lbl, props) => h(P.Button, { type: "button", ...props }, lbl);
  const badge = (t, accent = false) => {
    const cls = accent
      ? "border-brand-accent/40 font-mono text-[11px] text-brand-accent"
      : "font-mono text-[11px]";
    return h(P.Badge, { variant: "outline", className: cls }, t);
  };
  const card = (title, right, body, flush = false) => {
    const headCls =
      "flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3 py-2";
    const head = h(
      "div",
      { className: headCls },
      h("h3", { className: "truncate text-[13px] font-semibold text-foreground" }, title),
      right,
    );
    return h(
      "section",
      { className: "min-w-0 overflow-hidden rounded-md border bg-card" },
      head,
      flush ? body : col("gap-3 p-3", body),
    );
  };
  const fold = (title, meta, open, onOpenChange, ...children) => {
    const chev = h(
      "svg",
      {
        width: 14,
        height: 14,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        "aria-hidden": "true",
        style: { transform: open ? "rotate(90deg)" : "none", transition: "transform 120ms" },
      },
      h("path", { d: "m9 18 6-6-6-6" }),
    );
    const trigCls =
      "flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 bg-surface-header px-3 py-2 text-left text-[13px] font-semibold text-foreground";
    return h(
      P.Collapsible,
      { open, onOpenChange, className: "min-w-0 overflow-hidden rounded-md border bg-card" },
      h(
        P.CollapsibleTrigger,
        { className: trigCls },
        h("span", { className: "inline-flex items-center gap-2" }, chev, title),
        meta && mono("text-[11px] font-normal text-quiet", meta),
      ),
      h(
        P.CollapsibleContent,
        { className: "flex min-w-0 flex-col gap-3 border-t p-3" },
        ...children,
      ),
    );
  };
  const utilBar = (used, max, bg) => {
    if (!max || max <= 0) return null;
    const w = `${Math.min(100, Math.max(0, (used / max) * 100)).toFixed(1)}%`;
    const outer = {
      display: "block",
      height: "4px",
      marginTop: "4px",
      borderRadius: "2px",
      backgroundColor: "var(--muted)",
      overflow: "hidden",
    };
    return h(
      "span",
      { style: outer },
      h("span", { style: { display: "block", height: "100%", width: w, backgroundColor: bg } }),
    );
  };
  const table = ({ label, cols, rows, isMobile, selKey, onSel, framed = false }) => {
    if (isMobile) {
      return h(
        "div",
        { className: framed ? "divide-y rounded-md border" : "divide-y" },
        ...rows.map((r) => {
          const sel = selKey !== undefined && r.key === selKey;
          const Tag = onSel ? "button" : "div";
          const tap = onSel
            ? { type: "button", "aria-pressed": sel, onClick: () => onSel(r.key) }
            : {};
          const cls = [
            "flex w-full flex-col gap-1 px-3 py-2 text-left text-xs",
            onSel
              ? "cursor-pointer transition-colors hover:bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              : "",
            sel ? "bg-muted/60 shadow-[inset_2px_0_0_var(--brand-accent)]" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return h(
            Tag,
            {
              key: r.key,
              ...tap,
              className: cls,
            },
            row("items-center justify-between gap-2", r.mTop, r.mRight),
            r.mSub,
            r.mMeta &&
              h(
                "div",
                {
                  className:
                    "flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-quiet tabular-nums",
                },
                ...r.mMeta,
              ),
          );
        }),
      );
    }
    const ths = cols.map((c) =>
      h("th", { key: c.h, className: `px-3 py-2 font-semibold ${c.num ? "text-right" : ""}` }, c.h),
    );
    const trs = rows.map((r) => {
      const sel = selKey !== undefined && r.key === selKey;
      const tap = onSel
        ? {
            tabIndex: 0,
            "aria-current": sel ? "true" : undefined,
            className: `cursor-pointer transition-colors hover:bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring${sel ? " bg-muted/60" : ""}`,
            onClick: () => onSel(r.key),
            onKeyDown: (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSel(r.key);
              }
            },
          }
        : sel
          ? { className: "bg-muted/60" }
          : {};
      const tds = r.cells.map((v, i) => {
        const cls = [
          "px-3 py-2",
          cols[i].num ? "text-right font-mono tabular-nums" : "",
          sel && i === 0 ? "shadow-[inset_2px_0_0_var(--brand-accent)]" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return h("td", { key: cols[i].h, className: cls }, v);
      });
      return h("tr", { key: r.key, ...tap }, ...tds);
    });
    return h(
      "div",
      { className: framed ? "overflow-x-auto rounded-md border" : "overflow-x-auto" },
      h(
        "table",
        { className: "w-full border-collapse text-left text-xs", "aria-label": label },
        h(
          "thead",
          { className: "border-b bg-surface-header text-[11px] text-quiet" },
          h("tr", null, ...ths),
        ),
        h("tbody", { className: "divide-y" }, ...trs),
      ),
    );
  };
  return { h, M, P, mono, row, col, btn, badge, card, fold, utilBar, table };
}

function renderOverviewTab(k, st) {
  const { h, M, P, mono, row, col, btn, badge, card, fold, utilBar, table } = k;
  const { isMem, isMobile, ov, source, err, samples, sampleN, busy, loadCore, setSamples } = st;
  const { connsOpen, setConnsOpen, connSort, setConnSort, conns, connsBusy, connsErr } = st;
  const { subsOpen, setSubsOpen, subPrefix, setSubPrefix, subs, subsBusy, subsErr } = st;
  if (isMem) {
    const facts = [
      { label: "Transport mode", value: mono("text-xs", "in_memory (in-process bus)") },
      { label: "Telemetry source", value: mono("text-xs", "in_memory · natsAdmin absent") },
      { label: "HTTP :8222 probe", value: "Skipped (never dials 127.0.0.1:8222 in memory mode)" },
      {
        label: "Stream baseline",
        value: "3 canonical streams (EVENTS, JOBS, LIVE) shown read-only",
      },
      { label: "RunLiveBuffer", value: "In-memory SSE replay (25 turns · 256 KiB/run · 64 runs)" },
    ];
    return card("In-Memory Bus Summary", badge("mode: in_memory"), h(M.Facts, { facts }));
  }
  const srv = ov?.server ?? null;
  const js = ov?.jetstream ?? null;
  if (!srv && !js) {
    const diagFacts = [
      { label: "Telemetry source", value: mono("text-xs text-wrong", "unavailable") },
      {
        label: "Probe error",
        value: h(
          "span",
          { className: "break-words font-mono text-xs text-wrong" },
          err || ov?.degradedReason || "Broker unreachable",
        ),
      },
      {
        label: "Suggested checks",
        value: "Verify nats-server container status or run thermite doctor.",
      },
    ];
    return card(
      "Connection Diagnostics",
      badge("source: unavailable"),
      col(
        "gap-3",
        h(M.Facts, { facts: diagFacts }),
        row(
          "items-center",
          btn(busy ? "Probing…" : "Retry probe", {
            size: "sm",
            variant: "outline",
            disabled: busy,
            onClick: () => void loadCore(),
          }),
        ),
      ),
    );
  }
  const last = samples.at(-1) ?? null;
  const principals = (ov?.accounts ?? []).flatMap((a) =>
    (a.principals ?? []).map((p) => ({ ...p, account: a.account })),
  );
  const connRows = conns?.connections ?? [];
  const subRows = subs?.subscriptions ?? [];
  const filePct =
    js?.maxStorageBytes > 0
      ? `${((js.storageBytes / js.maxStorageBytes) * 100).toFixed(1)}% of ${fmtBytes(js.maxStorageBytes)}`
      : "Dynamic server limit";
  const memSub = `${js?.maxMemoryBytes > 0 ? `of ${fmtBytes(js.maxMemoryBytes)}` : "dynamic"} · max ${srv ? fmtBytes(srv.maxPayloadBytes) : "—"}`;
  const facts = [
    ...(srv
      ? [
          { label: "NATS version", value: mono("text-xs", srv.version) },
          { label: "Uptime", value: mono("text-xs tabular-nums", fmtUp(srv.uptimeSec)) },
          {
            label: "Server ID",
            value: mono("block min-w-0 truncate text-xs", srv.serverId, { title: srv.serverId }),
          },
          {
            label: "CPU / Memory",
            value: mono(
              "text-xs tabular-nums",
              `${srv.cpuPct.toFixed(1)}% · ${fmtBytes(srv.memBytes)}`,
            ),
          },
          {
            label: "Max payload",
            value: mono(
              "text-xs tabular-nums",
              `${fmtBytes(srv.maxPayloadBytes)} (${fmtNum(srv.maxPayloadBytes)} B)`,
            ),
          },
          {
            label: "Messages",
            value: mono(
              "text-xs tabular-nums",
              `${fmtNum(srv.inMsgs)} in · ${fmtNum(srv.outMsgs)} out`,
            ),
          },
        ]
      : []),
    ...(js
      ? [
          {
            label: "JetStream API",
            value: mono(
              "text-xs tabular-nums",
              `${fmtNum(js.apiTotal)} total · ${js.apiErrors} err`,
            ),
          },
          {
            label: "Streams / Consumers",
            value: mono(
              "text-xs tabular-nums",
              `${js.streams} streams · ${js.consumers} consumers`,
            ),
          },
        ]
      : []),
  ];
  const sparkBody = !last
    ? row(
        "flex-wrap items-center justify-between gap-2",
        col(
          "flex-1 gap-1",
          h(M.Status, { tone: "none" }, "Warming on sample #1 — no background timers"),
          h(
            "span",
            { className: "text-xs text-quiet" },
            "Lazy deltas (0.5s <= dt <= 300s). Click Refresh or enable Auto-refresh (5s).",
          ),
        ),
        btn(busy ? "Sampling…" : "Take sample #2", {
          size: "xs",
          variant: "outline",
          disabled: busy,
          onClick: () => void loadCore({ sampleMs: 500 }),
        }),
      )
    : col(
        "gap-2",
        samples.length >= 2
          ? h(M.Sparkline, {
              values: samples.map((s) => s.inM + s.outM),
              tone: "working",
              height: 40,
              label: "Session msgs/sec sparkline",
            })
          : h(
              "p",
              { className: "text-xs text-quiet" },
              `1 interval (${fmtNum(last.inM + last.outM)} msg/s). Refresh again to plot trend.`,
            ),
        row(
          "flex-wrap items-center justify-between gap-2 text-xs text-soft tabular-nums",
          mono(
            "",
            `${fmtNum(last.inM)} in/s · ${fmtNum(last.outM)} out/s · ${fmtBytes(last.inB)}/s in · ${fmtBytes(last.outB)}/s out`,
          ),
          h(
            "span",
            { className: "inline-flex items-center gap-2 font-mono text-[11px] text-quiet" },
            `${samples.length} interval${samples.length === 1 ? "" : "s"}`,
            btn("Reset", { size: "xs", variant: "ghost", onClick: () => setSamples([]) }),
          ),
        ),
      );

  return col(
    "gap-4",
    h(
      "div",
      { className: "overflow-hidden rounded-md border", style: { borderBottom: 0 } },
      h(
        M.KpiStrip,
        { label: "NATS server and JetStream summary metrics", columns: 4 },
        h(M.KpiCell, {
          label: "Throughput (in / out)",
          value: last ? `${fmtNum(last.inM)} / ${fmtNum(last.outM)} msg/s` : "Warming…",
          sub: last
            ? `${fmtBytes(last.inB)}/s in · ${fmtBytes(last.outB)}/s out`
            : `Sample #${Math.max(1, sampleN)} · click Refresh`,
        }),
        h(M.KpiCell, {
          label: "Connections",
          value: srv ? fmtNum(srv.connections) : "—",
          delta: srv?.slowConsumers > 0 ? `${srv.slowConsumers} slow` : undefined,
          deltaTone: "needs",
          sub: srv
            ? `${fmtNum(srv.subscriptions)} subs · ${srv.slowConsumers} slow`
            : "Unavailable",
        }),
        h(M.KpiCell, {
          label: "JetStream File Store",
          value: js ? fmtBytes(js.storageBytes) : "—",
          sub: js
            ? h(
                "span",
                { className: "block min-w-0" },
                filePct,
                utilBar(js.storageBytes, js.maxStorageBytes, "var(--good)"),
              )
            : "Unavailable",
        }),
        h(M.KpiCell, {
          label: "JetStream Mem & Payload",
          value: js ? fmtBytes(js.memoryBytes) : "—",
          sub: h(
            "span",
            { className: "block min-w-0" },
            memSub,
            js ? utilBar(js.memoryBytes, js.maxMemoryBytes, "var(--working)") : null,
          ),
        }),
      ),
    ),
    srv &&
      card(
        "Live Session Rate Sparkline",
        mono(
          "text-[11px] text-quiet tabular-nums",
          `session buffer · sample #${Math.max(1, sampleN)}`,
        ),
        sparkBody,
      ),
    facts.length > 0 &&
      card(
        "Server & JetStream Summary",
        badge(`source: ${SRC_LBL[source] ?? source}`),
        h(M.Facts, { facts }),
      ),
    card(
      `Accounts & Principals (${principals.length})`,
      mono("text-[11px] text-quiet", "redacted NKey prefixes"),
      principals.length === 0
        ? h("div", { className: "p-3" }, h(M.Nothing, null, "No NATS principals reported."))
        : table({
            label: "Accounts and principals",
            isMobile,
            cols: [{ h: "Principal" }, { h: "Account" }, { h: "NKey Prefix" }, { h: "Status" }],
            rows: principals.map((p) => {
              const s = h(
                M.Status,
                { tone: p.connected ? "good" : "none" },
                p.connected ? "Connected" : "Offline",
              );
              return {
                key: `${p.account}-${p.role}-${p.nkeyPrefix}`,
                cells: [
                  h("strong", { className: "font-mono text-foreground" }, p.role),
                  badge(p.account),
                  mono("text-soft", p.nkeyPrefix),
                  s,
                ],
                mTop: h(
                  "strong",
                  { className: "min-w-0 truncate font-mono", title: p.role },
                  p.role,
                ),
                mRight: s,
                mMeta: [h("span", { key: "a" }, p.account), h("span", { key: "k" }, p.nkeyPrefix)],
              };
            }),
          }),
      true,
    ),
    fold(
      `Connections${conns ? ` (${connRows.length}${conns.total > connRows.length ? ` of ${conns.total}` : ""})` : ""}`,
      conns?.ipRedacted ? "IPs redacted · subs: 0" : "nats.connections · subs: 0",
      connsOpen,
      setConnsOpen,
      connsErr && h(M.Callout, { tone: "wrong", eyebrow: "connections error" }, connsErr),
      conns?.truncated &&
        h(
          M.Callout,
          { tone: "neutral", eyebrow: "bounded listing" },
          `Showing top ${connRows.length} of ${fmtNum(conns.total)} connections sorted by ${connSort}.`,
        ),
      row(
        "flex-wrap items-center justify-between gap-2",
        conns?.ipRedacted
          ? badge("IPs redacted (requires nats:configure)")
          : h("span", { className: "text-xs text-quiet" }, "Sorted client connections."),
        h(M.Segmented, {
          label: "Sort connections",
          small: true,
          chosen: connSort,
          onChoose: setConnSort,
          options: [
            { value: "pending", label: "Pending" },
            { value: "in_msgs", label: "In msgs" },
            { value: "out_msgs", label: "Out msgs" },
            { value: "uptime", label: "Uptime" },
          ],
        }),
      ),
      connsBusy
        ? h(M.Loading, { what: "Loading connections" })
        : connRows.length === 0
          ? h(M.Nothing, null, conns?.degradedReason || "No active connections.")
          : table({
              label: "NATS connections",
              isMobile,
              framed: true,
              cols: [
                { h: "CID · Name" },
                { h: "Account" },
                { h: "Endpoint" },
                { h: "Pending", num: true },
                { h: "In / Out", num: true },
                { h: "Uptime", num: true },
              ],
              rows: connRows.map((c) => {
                const nm = `#${c.cid} ${c.name || c.role}`;
                const ep = conns.ipRedacted ? "Redacted" : `${c.ip ?? "—"}:${c.port ?? "—"}`;
                return {
                  key: String(c.cid),
                  cells: [
                    mono("block truncate", nm, { style: { maxWidth: "200px" }, title: nm }),
                    badge(c.account),
                    mono("text-quiet", ep),
                    fmtBytes(c.pendingBytes),
                    `${fmtNum(c.inMsgs)} / ${fmtNum(c.outMsgs)}`,
                    fmtUp(c.uptimeSec),
                  ],
                  mTop: h("strong", { className: "min-w-0 truncate font-mono", title: nm }, nm),
                  mRight: badge(c.account),
                  mMeta: [
                    h("span", { key: "e" }, ep),
                    h("span", { key: "p" }, `Pending ${fmtBytes(c.pendingBytes)}`),
                    h("span", { key: "m" }, `${fmtNum(c.inMsgs)}/${fmtNum(c.outMsgs)}`),
                    h("span", { key: "u" }, `Up ${fmtUp(c.uptimeSec)}`),
                  ],
                };
              }),
            }),
    ),
    fold(
      `Subscriptions${subs ? ` (${fmtNum(subs.total)})` : ""}`,
      "THERMITE only · _INBOX/$SYS/$JS.API excluded",
      subsOpen,
      setSubsOpen,
      subsErr && h(M.Callout, { tone: "wrong", eyebrow: "subscriptions error" }, subsErr),
      row(
        "flex-wrap items-center justify-between gap-2",
        h(
          "div",
          { className: "w-full", style: { maxWidth: "280px" } },
          h(P.Input, {
            value: subPrefix,
            onChange: (e) => setSubPrefix(e.target.value),
            placeholder: "Filter prefix (e.g. t.run.)",
            "aria-label": "Filter subscriptions by prefix",
            className: "font-mono",
          }),
        ),
        subs &&
          mono(
            "text-[11px] text-quiet tabular-nums",
            `Cache ${fmtNum(subs.numCache)} · ${Number(subs.cacheHitRate ?? 0).toFixed(1)}% hit`,
          ),
      ),
      subs?.truncated &&
        h(
          M.Callout,
          { tone: "neutral", eyebrow: "bounded listing" },
          `Showing top ${subRows.length} of ${fmtNum(subs.total)} THERMITE subscriptions.`,
        ),
      subsBusy
        ? h(M.Loading, { what: "Loading subscriptions" })
        : subRows.length === 0
          ? h(M.Nothing, null, subs?.degradedReason || "No matching THERMITE subscriptions.")
          : h(
              "div",
              { className: "divide-y rounded-md border" },
              ...subRows.map((s) =>
                h(
                  "div",
                  {
                    key: s.subject,
                    className: "flex items-center justify-between gap-2 px-3 py-1.5 text-xs",
                  },
                  mono("min-w-0 truncate text-foreground", s.subject, { title: s.subject }),
                  h(
                    "span",
                    {
                      className:
                        "inline-flex shrink-0 items-center gap-1.5 font-mono text-soft tabular-nums",
                    },
                    ...(s.queueGroups ?? []).map((q) => h("span", { key: q }, badge(`q:${q}`))),
                    fmtNum(s.count),
                  ),
                ),
              ),
            ),
    ),
  );
}

function renderStreamsTab(k, st) {
  const { h, M, P, mono, row, col, btn, badge, card, table } = k;
  const {
    streamList,
    selStream,
    setSelStream,
    isMobile,
    isMem,
    isDown,
    subjsMap,
    setSubjsMap,
    subjsBusy,
    loadSubjects,
    subjFilter,
    setSubjFilter,
    onJumpConfig,
  } = st;
  const sel = streamList.find((s) => s.name === selStream) ?? streamList[0];
  const subj = subjsMap[sel.name];
  const needle = subjFilter.trim().toLowerCase();
  const filtered = (subj?.items ?? []).filter(
    (x) => !needle || x.subject.toLowerCase().includes(needle),
  );
  const subjAction = !subj
    ? btn(subjsBusy ? "Loading…" : "Load top subjects", {
        size: "xs",
        variant: "outline",
        disabled: subjsBusy || isMem || isDown,
        onClick: () => void loadSubjects(sel.name),
      })
    : btn("Hide subjects", {
        size: "xs",
        variant: "ghost",
        onClick: () =>
          setSubjsMap((m) => {
            const n = { ...m };
            delete n[sel.name];
            return n;
          }),
      });

  return col(
    "gap-4",
    card(
      `JetStream Streams (${streamList.length})`,
      mono("text-[11px] text-quiet", "select a stream to inspect consumers"),
      table({
        label: "JetStream streams",
        isMobile,
        selKey: sel.name,
        onSel: setSelStream,
        cols: [
          { h: "Stream" },
          { h: "Policy" },
          { h: "Limits (Age / Bytes / Subj)" },
          { h: "Messages", num: true },
          { h: "Bytes", num: true },
          { h: "Subjects", num: true },
          { h: "Consumers", num: true },
        ],
        rows: streamList.map((s) => {
          const ttl = h(
            "span",
            { className: "inline-flex items-center gap-1.5" },
            h("strong", { className: "font-mono text-foreground" }, s.name),
            s.hasOverrides ? badge("Modified", true) : null,
          );
          const lim = `${fmtDur(s.config.maxAgeSec)} · ${fmtBytes(s.config.maxBytes)} · ${s.config.maxMsgsPerSubject === -1 ? "∞" : fmtNum(s.config.maxMsgsPerSubject)}`;
          return {
            key: s.name,
            cells: [
              ttl,
              mono("text-soft", `${s.config.retention} · ${s.config.discard}`),
              mono("text-[11px] text-soft tabular-nums", lim),
              fmtNum(s.state?.messages ?? 0),
              fmtBytes(s.state?.bytes ?? 0),
              fmtNum(s.state?.numSubjects ?? 0),
              fmtNum(s.consumers?.length ?? 0),
            ],
            mTop: ttl,
            mRight: mono("text-soft tabular-nums", fmtBytes(s.state?.bytes ?? 0)),
            mMeta: [
              h("span", { key: "p" }, `${s.config.retention} · ${s.config.discard}`),
              h("span", { key: "m" }, `${fmtNum(s.state?.messages ?? 0)} msgs`),
              h("span", { key: "s" }, `${fmtNum(s.state?.numSubjects ?? 0)} subjs`),
              h("span", { key: "c" }, `${s.consumers?.length ?? 0} consumers`),
            ],
          };
        }),
      }),
      true,
    ),
    sel.name === "LIVE" &&
      h(
        M.Callout,
        { tone: "neutral", eyebrow: "JetStream LIVE vs browser RunLiveBuffer" },
        "LIVE stream limits govern JetStream file retention and durable replay consumers (live-reader). Browser SSE reconnect reads Control's in-memory RunLiveBuffer (25 turns · 256 KiB/run · 64 runs) over Core NATS.",
      ),
    card(
      `${sel.name} · Consumers (${sel.consumers?.length ?? 0})`,
      row(
        "items-center gap-2",
        mono(
          "text-[11px] text-quiet tabular-nums",
          `seq ${fmtNum(sel.state?.firstSeq ?? 0)}..${fmtNum(sel.state?.lastSeq ?? 0)}`,
        ),
        btn(`Configure ${sel.name}`, {
          size: "xs",
          variant: "outline",
          onClick: () => onJumpConfig(sel.name),
        }),
      ),
      col(
        "gap-3",
        row(
          "flex-wrap items-center gap-1.5 text-xs",
          h("span", { className: "font-semibold text-foreground" }, "Subjects:"),
          ...(sel.subjects ?? []).map((x) => h("span", { key: x }, badge(x))),
        ),
        !sel.consumers?.length
          ? h(M.Nothing, null, `No durable consumers attached to ${sel.name}.`)
          : table({
              label: `${sel.name} consumers`,
              isMobile,
              framed: true,
              cols: [
                { h: "Consumer · Filter" },
                { h: "Pending", num: true },
                { h: "Ack Pend", num: true },
                { h: "Redeliv", num: true },
                { h: "Ack Wait", num: true },
                { h: "Max Deliv", num: true },
                { h: "Max Ack", num: true },
              ],
              rows: sel.consumers.map((c) => {
                const nm = c.durableName || c.name;
                const aw = c.ackWaitMs == null ? "—" : fmtDur(Math.round(c.ackWaitMs / 1000), "0s");
                const md = c.maxDeliver == null ? "—" : fmtNum(c.maxDeliver);
                const ma = c.maxAckPending == null ? "—" : fmtNum(c.maxAckPending);
                return {
                  key: c.name,
                  cells: [
                    col(
                      "",
                      mono("font-semibold text-foreground", nm),
                      mono("text-[11px] text-quiet", c.filterSubject || "*"),
                    ),
                    h(
                      "span",
                      { className: c.numPending > 10 ? "text-needs" : "" },
                      fmtNum(c.numPending),
                    ),
                    fmtNum(c.numAckPending),
                    h(
                      "span",
                      { className: c.numRedelivered > 0 ? "text-needs" : "" },
                      fmtNum(c.numRedelivered),
                    ),
                    aw,
                    md,
                    ma,
                  ],
                  mTop: h("strong", { className: "min-w-0 truncate font-mono", title: nm }, nm),
                  mRight: mono(
                    `text-[11px] ${c.numRedelivered > 0 ? "text-needs" : "text-quiet"}`,
                    `redeliv ${fmtNum(c.numRedelivered)}`,
                  ),
                  mSub: mono("truncate text-[11px] text-quiet", c.filterSubject || "*"),
                  mMeta: [
                    h("span", { key: "p" }, `Pending ${fmtNum(c.numPending)}`),
                    h("span", { key: "a" }, `AckPend ${fmtNum(c.numAckPending)}`),
                    h("span", { key: "w" }, `Wait ${aw}`),
                    h("span", { key: "d" }, `MaxDeliv ${md}`),
                    h("span", { key: "m" }, `MaxAck ${ma}`),
                  ],
                };
              }),
            }),
      ),
    ),
    card(
      `Subject Activity (${fmtNum(sel.state?.numSubjects ?? 0)} active)`,
      subjAction,
      !subj
        ? h(
            "p",
            { className: "text-xs text-quiet" },
            "Per-subject counts are opt-in (includeSubjects: true, maxSubjects: 50) so busy streams stay fast.",
          )
        : col(
            "gap-2",
            (subj.truncated || subj.total > subj.items.length) &&
              h(
                M.Callout,
                { tone: "neutral", eyebrow: "bounded subject listing · maxSubjects: 50" },
                `Showing top ${subj.items.length} of ${fmtNum(subj.total)} subjects in ${sel.name}.`,
              ),
            h(P.Input, {
              value: subjFilter,
              onChange: (e) => setSubjFilter(e.target.value),
              placeholder: "Filter subjects…",
              "aria-label": "Filter stream subjects",
              className: "font-mono",
            }),
            !filtered.length
              ? h(M.Nothing, null, "No matching subjects.")
              : h(
                  "div",
                  { className: "divide-y rounded-md border" },
                  ...filtered.map((x) =>
                    h(
                      "div",
                      {
                        key: x.subject,
                        className: "flex items-center justify-between gap-2 px-3 py-1.5 text-xs",
                      },
                      mono("min-w-0 truncate text-foreground", x.subject, { title: x.subject }),
                      mono("shrink-0 text-soft tabular-nums", `${fmtNum(x.messages)} msgs`),
                    ),
                  ),
                ),
          ),
    ),
  );
}

function renderRetentionTab(k, st) {
  const { h, M, P, mono, row, col, btn, badge, card, fold } = k;
  const {
    streamList,
    editStream,
    setEditStream,
    cfg,
    cfgBusy,
    draft,
    setDraft,
    preview,
    setPreview,
    auditOpen,
    setAuditOpen,
    mutBusy,
    mutErr,
    setMutErr,
    mutNote,
    setMutNote,
    readOnly,
    isMem,
    isDown,
    isMobile,
    runDryRun,
    applyPreview,
  } = st;
  const eff = cfg?.effective ?? DEFAULTS[editStream];
  const d = draft ?? mkDraft(eff, editStream);
  const { err: pe, changed, needsAck } = parseDraft(editStream, d, eff);
  const locked = editStream === "JOBS" || editStream === "LIVE";
  const inDis = readOnly || isDown || mutBusy;
  const mutDis = readOnly || isMem || isDown || mutBusy;
  const selStyle = isMobile ? { fontSize: "16px" } : undefined;
  const setF = (key, v) => {
    setDraft((cur) => ({ ...(cur ?? d), [key]: v }));
    if (preview?.kind === "update") setPreview(null);
  };
  const fields = [
    [
      "nats-age",
      "Max age (maxAgeSec)",
      "maxAgeRaw",
      "maxAgeSec",
      editStream === "LIVE" ? "Bounded 60s..7d." : "e.g. 1h, 7d, 365d, or 0.",
      fmtDur(parseDur(d.maxAgeRaw), "0s (unlimited)"),
      "1h",
    ],
    [
      "nats-bytes",
      "Max bytes (maxBytes)",
      "maxBytesRaw",
      "maxBytes",
      editStream === "LIVE" ? "Bounded 16 MiB..16 GiB." : "e.g. 256 MiB, 2 GiB, or -1.",
      fmtBytes(parseBytes(d.maxBytesRaw)),
      "256 MiB",
    ],
    [
      "nats-msgs",
      "Max msgs / subject",
      "maxMsgsRaw",
      "maxMsgsPerSubject",
      editStream === "JOBS"
        ? ">= 16 (-1 forbidden)."
        : editStream === "LIVE"
          ? ">= 100."
          : "Integer or -1.",
      d.maxMsgsRaw,
      "1000",
    ],
    [
      "nats-msz",
      "Max msg size (maxMsgSizeBytes)",
      "maxMsgSizeRaw",
      "maxMsgSizeBytes",
      "64 KiB..server max_payload, or -1.",
      fmtBytes(parseBytes(d.maxMsgSizeRaw)),
      "-1",
    ],
    [
      "nats-dup",
      "Duplicate window (duplicateWindowSec)",
      "dupWindowRaw",
      "duplicateWindowSec",
      editStream === "JOBS" ? ">= 60s and <= maxAgeSec." : "0 (2m default) or <= maxAgeSec.",
      fmtDur(parseDur(d.dupWindowRaw), "2m default"),
      "0",
    ],
  ];
  const dangerCls = "border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong";

  return col(
    "gap-4",
    row(
      "flex-wrap items-center justify-between gap-2",
      h(M.Segmented, {
        label: "Select stream to configure",
        chosen: editStream,
        onChoose: (s) => {
          setEditStream(s);
          setMutNote("");
        },
        options: STREAMS.map((n) => ({
          value: n,
          label: streamList.find((x) => x.name === n)?.hasOverrides ? `${n} · mod` : n,
        })),
      }),
      row(
        "flex-wrap items-center gap-2",
        badge(
          cfg?.hasOverrides ? "Override persisted in plugin_nats" : "Default (streams.ts)",
          Boolean(cfg?.hasOverrides),
        ),
        cfg?.serverMaxPayloadBytes &&
          mono(
            "text-[11px] text-quiet tabular-nums",
            `max_payload: ${fmtBytes(cfg.serverMaxPayloadBytes)}`,
          ),
      ),
    ),
    mutErr && h(M.Callout, { tone: "wrong", eyebrow: "validation or broker error" }, mutErr),
    mutNote && h(M.Callout, { tone: "good", eyebrow: "applied" }, mutNote),
    editStream === "LIVE" &&
      h(
        M.Callout,
        { tone: "neutral", eyebrow: "scope note · JetStream LIVE vs RunLiveBuffer" },
        "Tuning LIVE updates JetStream disk retention for replay consumers (live-reader), not Control's in-memory browser SSE RunLiveBuffer.",
      ),
    row(
      "flex-wrap items-center gap-1.5 rounded-md border bg-sidebar px-3 py-2 text-xs",
      h("span", { className: "font-semibold text-foreground" }, "Immutable:"),
      badge(`retention: ${eff.retention}`),
      badge(`storage: ${eff.storage}`),
      badge(`subjects (${eff.subjects.length})`),
      editStream === "JOBS" && badge("locked: discard=new, perSubject=true"),
      editStream === "LIVE" && badge("locked: discard=old, perSubject=false"),
    ),
    cfgBusy
      ? h(M.Loading, { what: `Loading ${editStream} configuration` })
      : card(
          `${editStream} · Retention & Scaling`,
          mono(
            `text-[11px] ${changed > 0 ? "text-brand-accent" : "text-quiet"}`,
            changed > 0
              ? `${changed} unsaved change${changed === 1 ? "" : "s"}`
              : "Matches effective config",
          ),
          col(
            "gap-3",
            h(
              "div",
              { className: "grid grid-cols-1 gap-3 sm:grid-cols-2" },
              ...fields.map(([id, lbl, fk, ek, hint, parsed, ph]) =>
                h(
                  "div",
                  { key: id, className: "flex min-w-0 flex-col gap-1" },
                  row(
                    "items-center justify-between gap-2 text-xs",
                    h("label", { htmlFor: id, className: "font-semibold text-foreground" }, lbl),
                    mono("text-[11px] text-quiet tabular-nums", pe[ek] ? "invalid" : parsed),
                  ),
                  h(P.Input, {
                    id,
                    value: d[fk],
                    placeholder: ph,
                    disabled: inDis,
                    "aria-invalid": Boolean(pe[ek]),
                    className: "font-mono",
                    onChange: (e) => setF(fk, e.target.value),
                  }),
                  h("span", { className: "text-[11px] text-quiet" }, hint),
                  pe[ek] && h(M.FormError, null, pe[ek]),
                ),
              ),
              col(
                "gap-1",
                row(
                  "items-center justify-between gap-2 text-xs",
                  h(
                    "label",
                    { htmlFor: "nats-discard", className: "font-semibold text-foreground" },
                    "Discard policy",
                  ),
                  locked && mono("text-[11px] text-quiet", `locked: ${eff.discard}`),
                ),
                h(
                  P.NativeSelect,
                  {
                    id: "nats-discard",
                    value: d.discard,
                    disabled: inDis || locked,
                    className: "w-full font-mono",
                    style: selStyle,
                    onChange: (e) => setF("discard", e.target.value),
                  },
                  h(P.NativeSelectOption, { value: "new" }, "new — reject when full"),
                  h(P.NativeSelectOption, { value: "old" }, "old — evict oldest when full"),
                ),
                h(
                  "span",
                  { className: "text-[11px] text-quiet" },
                  locked
                    ? `Locked by ${editStream} invariant.`
                    : "EVENTS old requires allowHistoryDiscard.",
                ),
              ),
              col(
                "gap-1",
                row(
                  "items-center justify-between gap-2 text-xs",
                  h(
                    "span",
                    { className: "font-semibold text-foreground" },
                    "Discard new per subject",
                  ),
                  locked &&
                    mono("text-[11px] text-quiet", `locked: ${String(eff.discardNewPerSubject)}`),
                ),
                row(
                  "items-center justify-between gap-2 rounded-md border bg-background px-3 py-1.5 text-xs",
                  mono("text-soft", `discardNewPerSubject: ${String(d.discardNewPerSubject)}`),
                  h(P.Switch, {
                    checked: Boolean(d.discardNewPerSubject),
                    disabled: inDis || locked,
                    "aria-label": "Discard new per subject",
                    onCheckedChange: (v) => setF("discardNewPerSubject", Boolean(v)),
                  }),
                ),
                h(
                  "span",
                  { className: "text-[11px] text-quiet" },
                  "Requires discard=new and finite maxMsgsPerSubject.",
                ),
              ),
              col(
                "gap-1",
                h(
                  "label",
                  { htmlFor: "nats-comp", className: "text-xs font-semibold text-foreground" },
                  "Compression",
                ),
                h(
                  P.NativeSelect,
                  {
                    id: "nats-comp",
                    value: d.compression,
                    disabled: inDis,
                    className: "w-full font-mono",
                    style: selStyle,
                    onChange: (e) => setF("compression", e.target.value),
                  },
                  h(P.NativeSelectOption, { value: "none" }, "none — uncompressed blocks"),
                  h(P.NativeSelectOption, { value: "s2" }, "s2 — Snappy-compatible"),
                ),
                h(
                  "span",
                  { className: "text-[11px] text-quiet" },
                  "Applies to newly written blocks only.",
                ),
              ),
            ),
            needsAck &&
              row(
                "items-start gap-2.5 rounded-md border bg-sidebar p-3 text-xs",
                h(P.Checkbox, {
                  id: "nats-allow-discard",
                  checked: Boolean(d.allowHistoryDiscard),
                  disabled: inDis,
                  "aria-label": "Allow EVENTS history discard",
                  onCheckedChange: (v) => setF("allowHistoryDiscard", v === true),
                }),
                h(
                  "label",
                  { htmlFor: "nats-allow-discard", className: "min-w-0 cursor-pointer text-soft" },
                  h(
                    "strong",
                    { className: "text-foreground" },
                    "Allow EVENTS history eviction (allowHistoryDiscard: true) — ",
                  ),
                  "Required for finite retention or discard=old on EVENTS.",
                ),
              ),
            col(
              "gap-1",
              h(
                "label",
                { htmlFor: "nats-reason", className: "text-xs font-semibold text-foreground" },
                "Change reason (audit log)",
              ),
              h(P.Input, {
                id: "nats-reason",
                value: d.reason,
                maxLength: 500,
                disabled: inDis,
                placeholder: "e.g. Extend LIVE retention to 2h for multi-hour campaign",
                onChange: (e) => setF("reason", e.target.value),
              }),
            ),
            row(
              "flex-wrap items-center justify-between gap-2 border-t pt-3",
              row(
                "flex-wrap items-center gap-2",
                btn(mutBusy ? "Checking…" : "Preview diff (dryRun)", {
                  size: "sm",
                  disabled: inDis || Object.keys(pe).length > 0 || changed === 0,
                  onClick: () => void runDryRun("update"),
                }),
                btn("Discard edits", {
                  size: "sm",
                  variant: "outline",
                  disabled: inDis || changed === 0,
                  onClick: () => {
                    setDraft(mkDraft(eff, editStream));
                    setPreview(null);
                    setMutErr("");
                  },
                }),
              ),
              btn("Reset to defaults", {
                size: "sm",
                variant: "outline",
                disabled: mutDis || !cfg?.hasOverrides,
                className: dangerCls,
                onClick: () => void runDryRun("reset"),
              }),
            ),
          ),
        ),
    preview &&
      card(
        `${preview.kind === "reset" ? "Dry-Run Reset Preview" : "Dry-Run Override Preview"} · ${preview.stream}`,
        badge("dryRun: true", true),
        col(
          "gap-3",
          preview.warnings?.length > 0 &&
            h(
              M.Callout,
              { tone: "needs", eyebrow: "operational impact warning" },
              ...preview.warnings.map((w) => h("p", { key: w }, w)),
            ),
          h(M.DiffView, {
            title: `${preview.stream}.config (${preview.kind === "reset" ? "explicit reset baselines" : "override patch"})`,
            diff: buildDiff(`${preview.stream}.config`, preview.diff),
            emptyText: "No effective config changes.",
          }),
          row(
            "flex-wrap items-center justify-between gap-2",
            h(
              "span",
              { className: "text-xs text-quiet" },
              isMem
                ? "Live apply is disabled in in-memory mode (dry-run preview only)."
                : preview.reason
                  ? `Reason: ${preview.reason}`
                  : "Recorded in plugin_nats.override_audit & thermite_audit.",
            ),
            row(
              "flex-wrap items-center gap-2",
              btn("Cancel", { size: "sm", variant: "outline", onClick: () => setPreview(null) }),
              btn(
                preview.kind === "reset"
                  ? `Apply reset to ${preview.stream}`
                  : `Apply changes to ${preview.stream}`,
                {
                  size: "sm",
                  variant: preview.kind === "reset" ? "outline" : "default",
                  className: preview.kind === "reset" ? dangerCls : undefined,
                  disabled: mutDis || !preview.diff?.length,
                  onClick: () => void applyPreview(),
                },
              ),
            ),
          ),
        ),
      ),
    fold(
      `Override Audit History (${cfg?.recentAudit?.length ?? 0})`,
      "plugin_nats.override_audit",
      auditOpen,
      setAuditOpen,
      !cfg?.recentAudit?.length
        ? h(M.Nothing, null, "No stream override mutations recorded yet.")
        : h(
            "div",
            { className: "divide-y rounded-md border" },
            ...cfg.recentAudit.map((a) =>
              h(
                "div",
                {
                  key: a.id,
                  className: "flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-xs",
                },
                col(
                  "flex-1 gap-1",
                  row(
                    "flex-wrap items-center gap-1.5",
                    h("strong", { className: "font-mono text-foreground" }, a.stream),
                    badge(a.action),
                    mono("text-soft", `${a.actorId} (${a.actorKind})`),
                  ),
                  h(
                    "div",
                    { className: "break-words font-mono text-[11px] text-foreground" },
                    (a.diff ?? []).map((x) => `${x.field}: ${x.before} -> ${x.after}`).join(", "),
                  ),
                  a.reason && h("div", { className: "text-soft" }, `Reason: ${a.reason}`),
                ),
                mono("shrink-0 text-[11px] text-quiet tabular-nums", a.appliedAt),
              ),
            ),
          ),
    ),
  );
}

function makeNatsSetup(rt) {
  const { useState, useEffect, useCallback, useRef } = rt.React;
  const k = makeKit(rt);
  const { h, M, P, row, btn, badge } = k;

  return function NatsSetupSection({ client }) {
    const [isMobile, setIsMobile] = useState(
      () => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches,
    );
    const [tab, setTab] = useState("overview");
    const [ov, setOv] = useState(null);
    const [streamsRes, setStreamsRes] = useState(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [autoRef, setAutoRef] = useState(false);
    const [sampleN, setSampleN] = useState(0);
    const [samples, setSamples] = useState([]);
    const [connsOpen, setConnsOpen] = useState(false);
    const [connSort, setConnSort] = useState("pending");
    const [conns, setConns] = useState(null);
    const [connsBusy, setConnsBusy] = useState(false);
    const [connsErr, setConnsErr] = useState("");
    const [subsOpen, setSubsOpen] = useState(false);
    const [subPrefix, setSubPrefix] = useState("");
    const [subs, setSubs] = useState(null);
    const [subsBusy, setSubsBusy] = useState(false);
    const [subsErr, setSubsErr] = useState("");
    const [selStream, setSelStream] = useState("LIVE");
    const [subjsMap, setSubjsMap] = useState({});
    const [subjsBusy, setSubjsBusy] = useState(false);
    const [subjFilter, setSubjFilter] = useState("");
    const [editStream, setEditStream] = useState("LIVE");
    const [cfg, setCfg] = useState(null);
    const [cfgBusy, setCfgBusy] = useState(false);
    const [draft, setDraft] = useState(null);
    const [preview, setPreview] = useState(null);
    const [auditOpen, setAuditOpen] = useState(true);
    const [mutBusy, setMutBusy] = useState(false);
    const [mutErr, setMutErr] = useState("");
    const [mutNote, setMutNote] = useState("");
    const [readOnly, setReadOnly] = useState(false);
    const alive = useRef(true);
    const coreInFlightRef = useRef(false);
    const coreAbortRef = useRef(null);

    useEffect(() => {
      alive.current = true;
      if (typeof window === "undefined")
        return () => {
          alive.current = false;
          coreAbortRef.current?.abort();
        };
      const mq = window.matchMedia("(max-width: 767px)");
      const onMq = () => setIsMobile(mq.matches);
      mq.addEventListener?.("change", onMq);
      return () => {
        alive.current = false;
        coreAbortRef.current?.abort();
        mq.removeEventListener?.("change", onMq);
      };
    }, []);

    const loadCore = useCallback(
      async ({ sampleMs = 0, silent = false } = {}) => {
        if (silent && coreInFlightRef.current) return;
        coreInFlightRef.current = true;
        coreAbortRef.current?.abort();
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        coreAbortRef.current = ac;
        const reqOpts = ac ? { signal: ac.signal } : undefined;
        if (!silent) setBusy(true);
        try {
          const [o, s] = await Promise.all([
            callNats(
              client,
              "GET",
              "/v1/plugins/nats/overview",
              sampleMs > 0 ? { sampleMs } : {},
              reqOpts,
            ),
            callNats(
              client,
              "GET",
              "/v1/plugins/nats/streams",
              { includeSubjects: false },
              reqOpts,
            ),
          ]);
          if (!alive.current || ac?.signal?.aborted) return;
          setOv(o);
          setStreamsRes(s);
          setErr("");
          setSampleN((n) => n + 1);
          if (o?.rates?.inMsgsPerSec != null) {
            const pt = {
              inM: o.rates.inMsgsPerSec,
              outM: o.rates.outMsgsPerSec ?? 0,
              inB: o.rates.inBytesPerSec ?? 0,
              outB: o.rates.outBytesPerSec ?? 0,
            };
            setSamples((p) => [...p, pt].slice(-24));
          }
        } catch (e) {
          if (ac?.signal?.aborted || e?.name === "AbortError") return;
          if (alive.current) setErr(errMsg(e));
        } finally {
          coreInFlightRef.current = false;
          if (alive.current && !ac?.signal?.aborted) {
            setLoading(false);
            setBusy(false);
          }
        }
      },
      [client],
    );

    const loadConns = useCallback(
      async (sort) => {
        setConnsBusy(true);
        setConnsErr("");
        try {
          const r = await callNats(client, "GET", "/v1/plugins/nats/connections", {
            limit: 50,
            sort,
          });
          if (!alive.current) return;
          setConns(r);
          if (r?.ipRedacted) setReadOnly(true);
        } catch (e) {
          if (alive.current) setConnsErr(errMsg(e));
        } finally {
          if (alive.current) setConnsBusy(false);
        }
      },
      [client],
    );

    const loadSubs = useCallback(
      async (prefix) => {
        setSubsBusy(true);
        setSubsErr("");
        try {
          const q = { limit: 100, ...(prefix.trim() ? { prefix: prefix.trim() } : {}) };
          const r = await callNats(client, "GET", "/v1/plugins/nats/subscriptions", q);
          if (alive.current) setSubs(r);
        } catch (e) {
          if (alive.current) setSubsErr(errMsg(e));
        } finally {
          if (alive.current) setSubsBusy(false);
        }
      },
      [client],
    );

    const loadCfg = useCallback(
      async (stream) => {
        setCfgBusy(true);
        setMutErr("");
        setPreview(null);
        try {
          const r = await callNats(client, "GET", `/v1/plugins/nats/streams/${stream}/config`);
          if (!alive.current) return;
          setCfg(r);
          setDraft(mkDraft(r.effective, stream));
        } catch (e) {
          if (alive.current) setMutErr(errMsg(e));
        } finally {
          if (alive.current) setCfgBusy(false);
        }
      },
      [client],
    );

    useEffect(() => {
      void loadCore();
    }, [loadCore]);

    const mode = ov?.mode ?? streamsRes?.mode ?? "live";
    const source = ov?.source ?? (err ? "unavailable" : "in_memory");
    const isMem = mode === "in_memory";
    const isDown = Boolean(err) || (mode === "live" && source === "unavailable");
    const canAuto = mode === "live" && Boolean(ov?.server) && !isDown;

    useEffect(() => {
      if (!autoRef || !canAuto) return;
      const t = window.setInterval(() => {
        if (
          typeof document === "undefined" ||
          (!document.hidden && document.visibilityState === "visible")
        ) {
          void loadCore({ silent: true });
        }
      }, 5000);
      return () => {
        window.clearInterval(t);
        coreAbortRef.current?.abort();
      };
    }, [autoRef, canAuto, loadCore]);

    useEffect(() => {
      if (connsOpen) void loadConns(connSort);
    }, [connsOpen, connSort, loadConns]);
    useEffect(() => {
      if (!subsOpen) return;
      const t = window.setTimeout(() => void loadSubs(subPrefix), 250);
      return () => window.clearTimeout(t);
    }, [subsOpen, subPrefix, loadSubs]);
    useEffect(() => {
      if (tab === "retention") void loadCfg(editStream);
    }, [tab, editStream, loadCfg]);

    const streamList = streamsRes?.streams?.length
      ? streamsRes.streams
      : STREAMS.map((n) => ({
          name: n,
          subjects: DEFAULTS[n].subjects,
          state: {
            messages: 0,
            bytes: 0,
            firstSeq: 0,
            lastSeq: 0,
            consumerCount: 0,
            numSubjects: 0,
          },
          config: DEFAULTS[n],
          hasOverrides: false,
          consumers: [],
        }));
    const modCount = streamList.filter((s) => s.hasOverrides).length;

    const loadSubjects = async (name) => {
      setSubjsBusy(true);
      try {
        const r = await callNats(client, "GET", "/v1/plugins/nats/streams", {
          stream: name,
          includeSubjects: true,
          maxSubjects: 50,
        });
        const hit = (r?.streams ?? []).find((s) => s.name === name);
        if (alive.current && hit)
          setSubjsMap((m) => ({
            ...m,
            [name]: {
              items: hit.topSubjects ?? [],
              total: hit.totalSubjects ?? hit.state?.numSubjects ?? 0,
              truncated: Boolean(hit.subjectsTruncated),
            },
          }));
      } catch (e) {
        if (alive.current) setErr(errMsg(e));
      } finally {
        if (alive.current) setSubjsBusy(false);
      }
    };

    const runDryRun = async (kind) => {
      if (!cfg || !draft) return;
      const reason = draft.reason.trim();
      setMutBusy(true);
      setMutErr("");
      setMutNote("");
      try {
        if (kind === "reset") {
          const r = await callNats(client, "POST", `/v1/plugins/nats/streams/${editStream}/reset`, {
            dryRun: true,
            ...(reason ? { reason } : {}),
          });
          if (alive.current)
            setPreview({
              kind,
              stream: editStream,
              diff: r.diff ?? [],
              warnings: r.warnings ?? [],
              reason,
            });
        } else {
          const { patch, err: pe } = parseDraft(editStream, draft, cfg.effective);
          if (Object.keys(pe).length || !Object.keys(patch).length) return;
          const r = await callNats(
            client,
            "PATCH",
            `/v1/plugins/nats/streams/${editStream}/config`,
            {
              patch,
              dryRun: true,
              allowHistoryDiscard: Boolean(draft.allowHistoryDiscard),
              ...(reason ? { reason } : {}),
            },
          );
          if (alive.current)
            setPreview({
              kind,
              stream: editStream,
              diff: r.diff ?? [],
              warnings: r.warnings ?? [],
              patch,
              allowHistoryDiscard: Boolean(draft.allowHistoryDiscard),
              reason,
            });
        }
      } catch (e) {
        if (!alive.current) return;
        if (is403(e)) setReadOnly(true);
        setMutErr(errMsg(e));
      } finally {
        if (alive.current) setMutBusy(false);
      }
    };

    const applyPreview = async () => {
      if (!preview || isMem || readOnly || isDown) return;
      setMutBusy(true);
      setMutErr("");
      setMutNote("");
      try {
        const base = `/v1/plugins/nats/streams/${preview.stream}`;
        if (preview.kind === "reset") {
          await callNats(client, "POST", `${base}/reset`, {
            dryRun: false,
            ...(preview.reason ? { reason: preview.reason } : {}),
          });
          setMutNote(`Reset ${preview.stream} to canonical defaults.`);
        } else {
          await callNats(client, "PATCH", `${base}/config`, {
            patch: preview.patch,
            dryRun: false,
            allowHistoryDiscard: Boolean(preview.allowHistoryDiscard),
            ...(preview.reason ? { reason: preview.reason } : {}),
          });
          setMutNote(`Applied stream overrides to ${preview.stream}.`);
        }
        setPreview(null);
        await Promise.all([loadCfg(preview.stream), loadCore({ silent: true })]);
      } catch (e) {
        if (!alive.current) return;
        if (is403(e)) setReadOnly(true);
        setMutErr(errMsg(e));
      } finally {
        if (alive.current) setMutBusy(false);
      }
    };

    const statusBadge = isDown
      ? h(M.Status, { tone: "wrong" }, "Unreachable")
      : isMem
        ? h(M.Status, { tone: "working" }, "In-Memory")
        : source === "http" || source === "js_only"
          ? h(M.Status, { tone: "needs" }, `Degraded · ${SRC_LBL[source] ?? source}`)
          : h(M.Status, { tone: "good" }, "Healthy · $SYS");

    const onRefresh = () => {
      void loadCore();
      if (connsOpen) void loadConns(connSort);
      if (subsOpen) void loadSubs(subPrefix);
      if (tab === "retention") void loadCfg(editStream);
    };

    return h(
      "div",
      { className: "flex min-w-0 flex-col gap-4", "data-testid": "nats-bus-panel" },
      row(
        "flex-wrap items-center justify-between gap-3",
        row(
          "min-w-0 flex-wrap items-center gap-2",
          h(M.PluginIcon, { iconKey: "com.usethermite/nats", size: 28 }),
          h("h2", { className: "text-base font-semibold text-foreground" }, "NATS Bus"),
          statusBadge,
          readOnly && badge("nats:read"),
        ),
        row(
          "flex-wrap items-center gap-3",
          h(
            "div",
            { className: "inline-flex items-center gap-2 text-xs text-soft" },
            h(
              "label",
              { htmlFor: "nats-auto-ref", className: "cursor-pointer" },
              "Auto-refresh (5s)",
            ),
            h(P.Switch, {
              id: "nats-auto-ref",
              size: "sm",
              checked: Boolean(autoRef && canAuto),
              disabled: !canAuto,
              "aria-label": "Auto-refresh (5s)",
              onCheckedChange: (v) => setAutoRef(Boolean(v)),
            }),
          ),
          btn(busy ? "Refreshing…" : "Refresh", {
            size: "sm",
            variant: "outline",
            disabled: busy,
            onClick: onRefresh,
          }),
        ),
      ),
      isDown &&
        h(
          M.Callout,
          {
            tone: "wrong",
            eyebrow: "source: unavailable · broker probe failed",
            title: "Cannot reach NATS broker",
            action: btn("Retry", {
              size: "xs",
              variant: "outline",
              onClick: () => void loadCore(),
            }),
          },
          err || ov?.degradedReason || "NATS broker did not respond.",
        ),
      !isDown &&
        isMem &&
        h(
          M.Callout,
          {
            tone: "info",
            eyebrow: "mode: in_memory · source: in_memory",
            title: "In-memory bus active (no external nats-server)",
          },
          "Canonical JETSTREAM_STREAMS defaults are shown read-only and live mutations are disabled (dry-run diff previews remain available). Control never dials 127.0.0.1:8222 in memory mode.",
        ),
      !isDown &&
        !isMem &&
        (source === "http" || source === "js_only") &&
        h(
          M.Callout,
          {
            tone: "needs",
            eyebrow: `source: ${source} · fallback active`,
            title:
              source === "http"
                ? "Using host-pinned HTTP :8222 monitoring fallback"
                : "JetStream API only (server telemetry unavailable)",
          },
          ov?.degradedReason ||
            "Primary $SYS monitoring unavailable; JetStream $JS.API remains active.",
        ),
      readOnly &&
        h(
          M.Callout,
          { tone: "neutral", eyebrow: "nats:read only · mutations disabled" },
          "Caller lacks nats:configure. Client IPs are redacted and Retention & Scaling edits are disabled.",
        ),
      h(M.Tabs, {
        label: "NATS Bus sections",
        chosen: tab,
        onChoose: setTab,
        tabs: [
          { id: "overview", label: "Overview" },
          { id: "streams", label: "Streams & Consumers", count: streamList.length },
          {
            id: "retention",
            label: "Retention & Scaling",
            count: modCount > 0 ? `${modCount} mod` : "defaults",
          },
        ],
      }),
      loading
        ? h(M.Loading, { what: "Loading NATS telemetry" })
        : tab === "overview"
          ? renderOverviewTab(k, {
              isMem,
              isMobile,
              ov,
              source,
              err,
              samples,
              sampleN,
              busy,
              loadCore,
              setSamples,
              connsOpen,
              setConnsOpen,
              connSort,
              setConnSort,
              conns,
              connsBusy,
              connsErr,
              subsOpen,
              setSubsOpen,
              subPrefix,
              setSubPrefix,
              subs,
              subsBusy,
              subsErr,
            })
          : tab === "streams"
            ? renderStreamsTab(k, {
                streamList,
                selStream,
                setSelStream,
                isMobile,
                isMem,
                isDown,
                subjsMap,
                setSubjsMap,
                subjsBusy,
                loadSubjects,
                subjFilter,
                setSubjFilter,
                onJumpConfig: (s) => {
                  setEditStream(s);
                  setTab("retention");
                },
              })
            : renderRetentionTab(k, {
                streamList,
                editStream,
                setEditStream,
                cfg,
                cfgBusy,
                draft,
                setDraft,
                preview,
                setPreview,
                auditOpen,
                setAuditOpen,
                mutBusy,
                mutErr,
                setMutErr,
                mutNote,
                setMutNote,
                readOnly,
                isMem,
                isDown,
                isMobile,
                runDryRun,
                applyPreview,
              }),
    );
  };
}

export function registerNatsUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};
  const Section = makeNatsSetup(rt);
  return rt.registerSlot({
    id: "nats",
    slot: "setup.section",
    label: "NATS Bus",
    pluginName: PLUGIN,
    width: "wide",
    order: 60,
    render: (ctx) => rt.React.createElement(Section, ctx),
  });
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerNatsUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
