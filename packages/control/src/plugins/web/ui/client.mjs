// Zero-bare-import browser ESM module served at /v1/plugins/web/ui.js.
// Consumes React, Magnesium parts/primitives, client, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "web";
const SETUP_SLOT_ID = "web";
const CAMPAIGN_SLOT_ID = "web-campaign-advanced";

function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

function formatCapabilities(caps) {
  return (caps ?? [])
    .map((c) => (c === "search" ? "Search" : c === "fetch" ? "Fetch" : "Research"))
    .join(" · ");
}

function formatAuthKind(kind) {
  if (kind === "none") return "Built-in · 0 keys";
  if (kind === "free_mcp") return "Free MCP · 0 keys";
  if (kind === "endpoint") return "Local / LAN URL";
  return "Sealed API key";
}

function moveInList(list, id, dir) {
  const idx = list.indexOf(id);
  const nextIdx = idx + dir;
  if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return list;
  const copy = list.slice();
  const [item] = copy.splice(idx, 1);
  if (item !== undefined) copy.splice(nextIdx, 0, item);
  return copy;
}

function moveActiveInOrder(order, activeIds, id, dir) {
  const movedActive = moveInList(activeIds, id, dir);
  const activeSet = new Set(movedActive);
  const inactive = (order ?? []).filter((item) => !activeSet.has(item));
  return [...movedActive, ...inactive];
}

function splitDomains(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/^\*\./, "")
        .replace(/^\.+|\.+$/g, ""),
    )
    .filter((d) => /^[a-z0-9][a-z0-9.-]{0,120}$/.test(d));
}

async function callWeb(rt, method, path, body, opts) {
  if (typeof rt?.client?.callPlugin === "function") {
    return rt.client.callPlugin(method, path, body, opts);
  }
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.error?.code;
    throw err;
  }
  return data;
}

function svgIcon(h, paths, className = "size-3.5") {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "2",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      className,
      "aria-hidden": "true",
    },
    ...paths.map((p, idx) =>
      typeof p === "string" ? h("path", { key: idx, d: p }) : h(p[0], { key: idx, ...p[1] }),
    ),
  );
}

const ICONS = {
  up: (h) => svgIcon(h, ["m18 15-6-6-6 6"], "size-3"),
  down: (h) => svgIcon(h, ["m6 9 6 6 6-6"], "size-3"),
  plus: (h) => svgIcon(h, ["M5 12h14", "M12 5v14"], "size-3"),
  check: (h) => svgIcon(h, ["M20 6 9 17l-5-5"], "size-3.5"),
  trash: (h) =>
    svgIcon(
      h,
      ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6", "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"],
      "size-3.5",
    ),
  refresh: (h) =>
    svgIcon(
      h,
      [
        "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
        "M21 3v5h-5",
        "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
        "M8 16H3v5",
      ],
      "size-3.5",
    ),
  search: (h) => svgIcon(h, [["circle", { cx: 11, cy: 11, r: 8 }], "m21 21-4.3-4.3"], "size-3.5"),
  globe: (h) =>
    svgIcon(
      h,
      [
        ["circle", { cx: 12, cy: 12, r: 10 }],
        "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20",
        "M2 12h20",
      ],
      "size-3.5 text-quiet",
    ),
  shield: (h) =>
    svgIcon(
      h,
      [
        "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        "m9 12 2 2 4-4",
      ],
      "size-3.5 text-good",
    ),
  key: (h) =>
    svgIcon(
      h,
      [
        "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z",
        ["circle", { cx: 16.5, cy: 7.5, r: 0.5, fill: "currentColor" }],
      ],
      "size-3",
    ),
  wifiOff: (h) =>
    svgIcon(
      h,
      [
        "M12 20h.01",
        "M8.5 16.429a5 5 0 0 1 7 0",
        "M5 12.859a10 10 0 0 1 5.17-2.69",
        "M19 12.859a10 10 0 0 0-2.007-1.523",
        "M2 2 22 22",
      ],
      "mt-0.5 size-3.5 shrink-0 text-needs",
    ),
};

// =============================================================================
// Slot 1: Setup › Web (setup.section)
// =============================================================================

function makeSetupWebSection(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;

  function PriorityChainList({
    title,
    about,
    order,
    providersById,
    parallelFreeEnabled,
    offlineMode,
    busy,
    onMove,
  }) {
    const activeIds = (order ?? []).filter((id) => {
      if (id === "parallel-free") return parallelFreeEnabled;
      const p = providersById.get(id);
      return Boolean(p?.enabled);
    });

    return h(
      "div",
      {
        className: "flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-3",
      },
      h(
        "div",
        { className: "flex flex-wrap items-baseline justify-between gap-2" },
        h("span", { className: "text-xs font-semibold text-foreground" }, title),
        h("span", { className: "font-mono text-[11px] text-quiet" }, about),
      ),
      activeIds.length === 0
        ? h(
            "p",
            { className: "text-xs text-quiet" },
            "No active search backend configured. Enable Parallel Free MCP below or add a search provider.",
          )
        : h(
            "ol",
            { className: "flex flex-col divide-y divide-border rounded-sm border border-border" },
            ...activeIds.map((id, idx) => {
              const p = providersById.get(id);
              const isUnreachable = offlineMode || p?.health === "unreachable";
              return h(
                "li",
                {
                  key: id,
                  className: "flex min-w-0 items-center justify-between gap-2 px-2.5 py-2 text-xs",
                },
                h(
                  "div",
                  { className: "flex min-w-0 items-center gap-2" },
                  h(
                    "span",
                    { className: "w-4 shrink-0 font-mono text-[11px] text-quiet tabular-nums" },
                    `${idx + 1}.`,
                  ),
                  h(M.Dot, { tone: isUnreachable ? "needs" : "good", className: "size-1.5" }),
                  h("span", { className: "truncate font-medium text-foreground" }, p?.name ?? id),
                  id === "firecrawl-local" &&
                    isUnreachable &&
                    !offlineMode &&
                    h(
                      "span",
                      {
                        title: "Unreachable — automatically falls back to Direct Fetch",
                        className: "shrink-0 font-mono text-[11px] text-needs",
                      },
                      "fallback",
                    ),
                ),
                h(
                  "div",
                  { className: "flex shrink-0 items-center gap-1" },
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: busy || idx === 0,
                      "aria-label": `Move ${p?.name ?? id} up`,
                      onClick: () => onMove(moveActiveInOrder(order, activeIds, id, -1)),
                      className:
                        "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-soft hover:bg-chosen hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40",
                    },
                    ICONS.up(h),
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: busy || idx === activeIds.length - 1,
                      "aria-label": `Move ${p?.name ?? id} down`,
                      onClick: () => onMove(moveActiveInOrder(order, activeIds, id, 1)),
                      className:
                        "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-soft hover:bg-chosen hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40",
                    },
                    ICONS.down(h),
                  ),
                ),
              );
            }),
          ),
    );
  }

  return function SetupWebSection() {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [editingId, setEditingId] = useState(null);
    const [draftKey, setDraftKey] = useState("");
    const [draftUrl, setDraftUrl] = useState("");
    const [catalogCategory, setCatalogCategory] = useState("all");
    const [catalogSearch, setCatalogSearch] = useState("");
    const [addingId, setAddingId] = useState(null);
    const [addSecret, setAddSecret] = useState("");
    const [addUrl, setAddUrl] = useState("");
    const [testResults, setTestResults] = useState({});
    const [detectNote, setDetectNote] = useState(null);
    const [auditNote, setAuditNote] = useState(null);

    const loadAll = useCallback(async (signal) => {
      try {
        const res = await callWeb(
          rt,
          "GET",
          "/v1/plugins/web/providers",
          undefined,
          signal ? { signal } : undefined,
        );
        if (signal?.aborted) return;
        setData(res);
        setError("");
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") return;
        setError(errMsg(e));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    }, []);

    useEffect(() => {
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      void loadAll(ac?.signal);
      return () => {
        ac?.abort();
      };
    }, [loadAll]);

    const providers = data?.providers ?? [];
    const providersById = new Map(providers.map((p) => [p.id, p]));
    const offlineMode = Boolean(data?.offlineMode);
    const parallelFreeEnabled = Boolean(data?.parallelFreeEnabled);
    const allowWorkerCodeWeb = Boolean(data?.allowNonAirGappedWorkers);
    const searchOrder = data?.searchOrder ?? ["parallel-free"];
    const fetchOrder = data?.fetchOrder ?? ["direct"];

    const configuredProviders = providers.filter(
      (p) =>
        p.id === "direct" ||
        (p.id !== "parallel-free" && (p.configured || p.enabled || p.hasSecret)),
    );
    const availableCatalog = providers.filter((p) => {
      if (p.id === "direct" || p.id === "parallel-free") return false;
      if (p.configured || p.enabled || p.hasSecret) return false;
      if (catalogCategory !== "all" && p.category !== catalogCategory) return false;
      const q = catalogSearch.trim().toLowerCase();
      if (q && !p.name.toLowerCase().includes(q) && !p.summary.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const activeSearchCount = searchOrder.filter((id) =>
      id === "parallel-free" ? parallelFreeEnabled : Boolean(providersById.get(id)?.enabled),
    ).length;

    const patchSettings = async (patch, note) => {
      setBusy(true);
      setError("");
      try {
        await callWeb(rt, "PATCH", "/v1/plugins/web/settings", patch);
        await loadAll();
        if (note) setAuditNote(note);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handleTestProvider = async (id) => {
      if (offlineMode) return;
      setBusy(true);
      setError("");
      try {
        const res = await callWeb(
          rt,
          "POST",
          `/v1/plugins/web/providers/${encodeURIComponent(id)}/test`,
          {},
        );
        setTestResults((prev) => ({ ...prev, [id]: res }));
        await loadAll();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handleDetectLocal = async () => {
      if (offlineMode) return;
      setBusy(true);
      setError("");
      try {
        const res = await callWeb(rt, "POST", "/v1/plugins/web/providers/firecrawl-local/test", {
          baseUrl: providersById.get("firecrawl-local")?.baseUrl || "http://127.0.0.1:3002",
        });
        setTestResults((prev) => ({ ...prev, "firecrawl-local": res }));
        if (res.ok) {
          await callWeb(rt, "POST", "/v1/plugins/web/providers/firecrawl-local/configure", {
            enabled: true,
            baseUrl: providersById.get("firecrawl-local")?.baseUrl || "http://127.0.0.1:3002",
          });
          setDetectNote({
            ok: true,
            text: `Detected Firecrawl Local v2 healthy (${res.latencyMs} ms). Prioritized ahead of Direct Fetch.`,
          });
        } else {
          setDetectNote({
            ok: false,
            text: `No Firecrawl Local listener responded at http://127.0.0.1:3002/health (${res.detail}). Direct Fetch remains active.`,
          });
        }
        await loadAll();
      } catch (e) {
        setDetectNote({ ok: false, text: errMsg(e) });
      } finally {
        setBusy(false);
      }
    };

    const handleSaveEdit = async (id) => {
      setBusy(true);
      setError("");
      try {
        const payload = {
          ...(draftKey.trim() ? { apiKey: draftKey.trim() } : {}),
          ...(draftUrl.trim() ? { baseUrl: draftUrl.trim() } : {}),
        };
        await callWeb(
          rt,
          "POST",
          `/v1/plugins/web/providers/${encodeURIComponent(id)}/configure`,
          payload,
        );
        setEditingId(null);
        setDraftKey("");
        setDraftUrl("");
        await loadAll();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handleRemoveProvider = async (id) => {
      if (id === "direct") return;
      setBusy(true);
      setError("");
      try {
        await callWeb(
          rt,
          "DELETE",
          `/v1/plugins/web/providers/${encodeURIComponent(id)}/credentials?remove=true`,
        );
        if (editingId === id) setEditingId(null);
        await loadAll();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handleAddFromCatalog = async (def) => {
      setBusy(true);
      setError("");
      try {
        const payload = {
          enabled: true,
          ...(addSecret.trim() ? { apiKey: addSecret.trim() } : {}),
          ...(addUrl.trim() ? { baseUrl: addUrl.trim() } : {}),
        };
        await callWeb(
          rt,
          "POST",
          `/v1/plugins/web/providers/${encodeURIComponent(def.id)}/configure`,
          payload,
        );
        setAddingId(null);
        setAddSecret("");
        setAddUrl("");
        await loadAll();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    if (loading) {
      return h(M.Loading, { what: "Loading web search and fetch providers" });
    }

    return h(
      "div",
      { "data-testid": "setup-web-section", className: "flex min-w-0 flex-col gap-6" },
      h(
        "div",
        { className: "flex flex-wrap items-start justify-between gap-3" },
        h(
          "div",
          { className: "min-w-0 flex-1" },
          h(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            h("h2", { className: "text-base font-semibold text-foreground" }, "Web Search & Fetch"),
            h(
              M.Status,
              { tone: offlineMode ? "needs" : "good" },
              offlineMode
                ? "Offline mode"
                : activeSearchCount > 0
                  ? `${activeSearchCount} search · ${configuredProviders.length} configured`
                  : "Direct Fetch only",
            ),
          ),
          h(
            "p",
            { className: "mt-1 text-xs text-soft" },
            "Core bundled plugin (",
            h("span", { className: "font-mono" }, "web"),
            " · default ON, disableable in Setup › Plugins). Gives Teacher and Research agents external search, clean Markdown fetch, and curated KB synthesis.",
          ),
        ),
        h(
          M.Act,
          {
            disabled: offlineMode || busy,
            onClick: () => void handleDetectLocal(),
            className: "h-8 px-2.5 text-xs",
            "data-testid": "detect-firecrawl-local-btn",
          },
          ICONS.refresh(h),
          "Detect localhost:3002",
        ),
      ),

      error &&
        h(
          M.Callout,
          { tone: "wrong", className: "py-2.5", "data-testid": "web-error-callout" },
          h("span", { className: "text-xs text-foreground" }, error),
        ),

      offlineMode &&
        h(
          M.Callout,
          {
            tone: "needs",
            eyebrow: "AIR-GAPPED WORKSPACE",
            title: "Outbound web search and fetch are structurally blocked",
            "data-testid": "web-offline-callout",
          },
          h(
            "div",
            { className: "flex items-start gap-2 text-xs text-soft" },
            ICONS.wifiOff(h),
            h(
              "span",
              null,
              h("span", { className: "font-mono" }, "settings.offlineMode"),
              " is enabled. Every ",
              h("span", { className: "font-mono" }, "web_search"),
              ", ",
              h("span", { className: "font-mono" }, "web_fetch"),
              ", and ",
              h("span", { className: "font-mono" }, "web_research"),
              " call returns ",
              h("span", { className: "font-mono" }, "OFFLINE_MODE"),
              " with zero outbound connections.",
            ),
          ),
        ),

      detectNote &&
        h(
          M.Callout,
          {
            tone: detectNote.ok ? "good" : "needs",
            className: "py-2.5",
            "data-testid": "firecrawl-detect-note",
          },
          h("span", { className: "text-xs text-foreground" }, detectNote.text),
        ),

      h(
        M.Group,
        {
          title: "Routing & fallback chains",
          about:
            "Providers are attempted in order; unreachable or rate-limited backends fall through cleanly.",
        },
        h(
          "div",
          { className: "grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2" },
          h(PriorityChainList, {
            title: "Search priority",
            about: "web_search & web_research",
            order: searchOrder,
            providersById,
            parallelFreeEnabled,
            offlineMode,
            busy,
            onMove: (nextOrder) => void patchSettings({ searchOrder: nextOrder }),
          }),
          h(PriorityChainList, {
            title: "Fetch priority",
            about: "web_fetch (JS / PDF / HTML → MD)",
            order: fetchOrder,
            providersById,
            parallelFreeEnabled,
            offlineMode,
            busy,
            onMove: (nextOrder) => void patchSettings({ fetchOrder: nextOrder }),
          }),
        ),
        h(
          "div",
          {
            "data-testid": "parallel-free-mcp-row",
            className:
              "flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-sidebar px-3 py-2.5",
          },
          h(
            "div",
            { className: "min-w-0 flex-1" },
            h(
              "div",
              { className: "flex flex-wrap items-center gap-2" },
              h(
                "label",
                {
                  htmlFor: "web-parallel-free-switch",
                  className: "text-xs font-semibold text-foreground",
                },
                "Parallel Free MCP (zero-key search opt-in)",
              ),
              h(
                "span",
                { className: "font-mono text-[11px] text-quiet" },
                "https://mcp.parallel.ai/mcp",
              ),
            ),
            h(
              "p",
              { className: "mt-0.5 text-xs text-soft" },
              "OFF by default on fresh install so no search queries leave your lab until you opt in or add an API-key / SearXNG provider.",
            ),
          ),
          h(P.Switch, {
            id: "web-parallel-free-switch",
            checked: parallelFreeEnabled,
            disabled: offlineMode || busy,
            onCheckedChange: (checked) => void patchSettings({ parallelFreeEnabled: checked }),
          }),
        ),
      ),

      h(
        M.Group,
        {
          title: "Configured providers",
          about:
            "Sealed API keys are encrypted at rest with AES-256-GCM and never enter worker containers.",
        },
        h(
          "div",
          {
            className:
              "flex flex-col divide-y divide-border rounded-md border border-border bg-background",
          },
          ...configuredProviders.map((cfg) => {
            const isEditing = editingId === cfg.id;
            const isLocal = cfg.id === "firecrawl-local";
            const isDirect = cfg.id === "direct";
            const lastTest = testResults[cfg.id];

            return h(
              "div",
              {
                key: cfg.id,
                "data-testid": `configured-provider-${cfg.id}`,
                className: "flex min-w-0 flex-col gap-2.5 p-3",
              },
              h(
                "div",
                { className: "flex flex-wrap items-start justify-between gap-2" },
                h(
                  "div",
                  { className: "min-w-0 flex-1" },
                  h(
                    "div",
                    { className: "flex flex-wrap items-center gap-2" },
                    h("span", { className: "text-sm font-semibold text-foreground" }, cfg.name),
                    h(
                      M.Status,
                      {
                        tone: offlineMode
                          ? "none"
                          : cfg.health === "ready"
                            ? "good"
                            : cfg.health === "unreachable"
                              ? "needs"
                              : "none",
                      },
                      offlineMode
                        ? "Offline"
                        : cfg.health === "ready"
                          ? "Ready"
                          : cfg.health === "unreachable"
                            ? "Unreachable"
                            : "Untested",
                    ),
                    h(
                      "span",
                      { className: "font-mono text-[11px] text-quiet" },
                      formatCapabilities(cfg.capabilities),
                    ),
                  ),
                  h(
                    "p",
                    { className: "mt-0.5 text-xs text-soft" },
                    cfg.healthDetail || cfg.summary,
                  ),
                  h(
                    "div",
                    {
                      className:
                        "mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-quiet",
                    },
                    cfg.baseUrl && h("span", { className: "truncate" }, cfg.baseUrl),
                    cfg.secretHint &&
                      h(
                        "span",
                        { className: "inline-flex items-center gap-1" },
                        ICONS.key(h),
                        cfg.secretHint,
                      ),
                    cfg.licenseNote && h("span", null, cfg.licenseNote),
                  ),
                ),
                h(
                  "div",
                  { className: "flex shrink-0 flex-wrap items-center gap-1.5" },
                  h(
                    M.Act,
                    {
                      disabled: offlineMode || busy,
                      onClick: () => void handleTestProvider(cfg.id),
                      className: "h-7 px-2.5 text-xs",
                      "data-testid": `test-provider-${cfg.id}`,
                    },
                    "Test",
                  ),
                  !isDirect &&
                    h(
                      M.Act,
                      {
                        disabled: busy,
                        onClick: () => {
                          if (isEditing) {
                            setEditingId(null);
                          } else {
                            setEditingId(cfg.id);
                            setDraftKey("");
                            setDraftUrl(cfg.baseUrl || cfg.defaultBaseUrl || "");
                          }
                        },
                        className: "h-7 px-2.5 text-xs",
                      },
                      isEditing ? "Cancel" : "Configure",
                    ),
                  !isDirect &&
                    h(
                      "button",
                      {
                        type: "button",
                        disabled: busy,
                        "aria-label": `Remove ${cfg.name}`,
                        onClick: () => void handleRemoveProvider(cfg.id),
                        className:
                          "inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-edge bg-background text-quiet hover:bg-muted hover:text-wrong",
                      },
                      ICONS.trash(h),
                    ),
                ),
              ),

              isLocal &&
                h(
                  "div",
                  {
                    className:
                      "flex flex-col gap-1.5 rounded-sm border border-border bg-sidebar px-2.5 py-2",
                  },
                  h(
                    "span",
                    { className: "text-[11px] font-medium text-soft" },
                    "Local sidecar launch (strict local-only, loopback bind):",
                  ),
                  h(M.CopyId, {
                    id: "FIRECRAWL_CLOUD=off firecrawl-local serve --host 127.0.0.1 --port 3002",
                    label: "firecrawl-local command",
                  }),
                ),

              lastTest &&
                h(
                  "div",
                  {
                    "data-testid": `test-result-${cfg.id}`,
                    className: `rounded-sm border px-2.5 py-2 text-xs ${
                      lastTest.ok
                        ? "border-good-edge bg-good-tint text-foreground"
                        : "border-needs-edge bg-needs-card text-foreground"
                    }`,
                  },
                  h(
                    "div",
                    {
                      className:
                        "flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]",
                    },
                    h(
                      "span",
                      { className: lastTest.ok ? "text-good" : "text-needs" },
                      lastTest.detail,
                    ),
                  ),
                  lastTest.previewTitle &&
                    h(
                      "p",
                      { className: "mt-1 truncate text-xs text-soft" },
                      "Top hit: ",
                      h(
                        "span",
                        { className: "font-medium text-foreground" },
                        lastTest.previewTitle,
                      ),
                      " ",
                      h(
                        "span",
                        { className: "font-mono text-[11px] text-quiet" },
                        `(${lastTest.previewUrl})`,
                      ),
                    ),
                ),

              isEditing &&
                h(
                  "div",
                  {
                    className:
                      "flex flex-col gap-2.5 rounded-sm border border-border bg-sidebar p-3",
                  },
                  h(
                    "div",
                    { className: "grid grid-cols-1 gap-2.5 sm:grid-cols-2" },
                    h(
                      M.Field,
                      {
                        label: cfg.authKind === "endpoint" ? "Endpoint URL" : "Base URL",
                        help: "Loopback/LAN URLs are permitted only for self-hosted backends.",
                      },
                      h(M.TextInput, {
                        value: draftUrl,
                        onChange: (e) => setDraftUrl(e.target.value),
                        placeholder: cfg.defaultBaseUrl || "https://...",
                        className: "h-8 max-w-none font-mono text-base sm:text-xs",
                      }),
                    ),
                    h(
                      M.Field,
                      {
                        label:
                          cfg.authKind === "endpoint"
                            ? "Bearer token (optional)"
                            : "Replace API key",
                        help: "Sealed with AES-256-GCM; never returned to the browser after save.",
                      },
                      h(M.TextInput, {
                        type: "password",
                        value: draftKey,
                        onChange: (e) => setDraftKey(e.target.value),
                        placeholder: cfg.hasSecret
                          ? "Leave blank to keep existing key"
                          : "Paste secret",
                        className: "h-8 max-w-none font-mono text-base sm:text-xs",
                      }),
                    ),
                  ),
                  h(
                    "div",
                    { className: "flex items-center justify-end gap-2" },
                    h(
                      M.Act,
                      { onClick: () => setEditingId(null), className: "h-7 px-2.5 text-xs" },
                      "Cancel",
                    ),
                    h(
                      M.Act,
                      {
                        primary: true,
                        disabled: busy,
                        onClick: () => void handleSaveEdit(cfg.id),
                        className: "h-7 px-3 text-xs",
                      },
                      ICONS.check(h),
                      "Save",
                    ),
                  ),
                ),
            );
          }),
        ),
      ),

      h(
        M.Group,
        {
          title: `Add provider (${providers.length} supported backends)`,
          about:
            "Configure any AI-native search/extract API, traditional SERP index, or self-hosted backend.",
        },
        h(
          "div",
          { className: "flex flex-wrap items-center justify-between gap-2" },
          h(M.Segmented, {
            small: true,
            label: "Filter web provider category",
            chosen: catalogCategory,
            onChoose: setCatalogCategory,
            options: [
              { value: "all", label: `All (${availableCatalog.length})` },
              { value: "ai-native", label: "AI-Native" },
              { value: "serp", label: "Search & SERP" },
              { value: "self-hosted", label: "Self-Hosted" },
            ],
          }),
          h(
            "div",
            { className: "relative w-full sm:w-44" },
            h(
              "span",
              {
                className:
                  "pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-quiet",
              },
              ICONS.search(h),
            ),
            h(M.TextInput, {
              "aria-label": "Filter web providers",
              value: catalogSearch,
              onChange: (e) => setCatalogSearch(e.target.value),
              placeholder: `Filter ${providers.length} backends…`,
              className: "h-8 max-w-none pl-8 text-base sm:h-7 sm:text-xs",
            }),
          ),
        ),
        h(
          "div",
          { className: "grid grid-cols-1 gap-2 sm:grid-cols-2" },
          ...availableCatalog.map((def) => {
            const isOpen = addingId === def.id;
            return h(
              "div",
              {
                key: def.id,
                "data-testid": `catalog-provider-${def.id}`,
                className:
                  "flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-3",
              },
              h(
                "div",
                { className: "flex items-start justify-between gap-2" },
                h(
                  "div",
                  { className: "min-w-0" },
                  h(
                    "div",
                    { className: "flex flex-wrap items-center gap-1.5" },
                    h("span", { className: "text-xs font-semibold text-foreground" }, def.name),
                    h(
                      "span",
                      { className: "font-mono text-[10.5px] text-quiet" },
                      formatCapabilities(def.capabilities),
                    ),
                  ),
                  h("p", { className: "mt-0.5 text-xs text-soft" }, def.summary),
                  h(
                    "p",
                    { className: "mt-1 font-mono text-[10.5px] text-quiet" },
                    formatAuthKind(def.authKind),
                    def.licenseNote ? ` · ${def.licenseNote}` : "",
                  ),
                ),
                h(
                  M.Act,
                  {
                    disabled: busy,
                    onClick: () => {
                      if (isOpen) {
                        setAddingId(null);
                      } else {
                        setAddingId(def.id);
                        setAddSecret("");
                        setAddUrl(def.defaultBaseUrl || "");
                      }
                    },
                    className: "h-7 shrink-0 px-2 text-xs",
                  },
                  ICONS.plus(h),
                  "Add",
                ),
              ),
              isOpen &&
                h(
                  "div",
                  { className: "flex flex-col gap-2 border-t border-border pt-2" },
                  def.authKind === "endpoint"
                    ? h(M.TextInput, {
                        "aria-label": `${def.name} endpoint URL`,
                        value: addUrl,
                        onChange: (e) => setAddUrl(e.target.value),
                        placeholder: def.defaultBaseUrl || "http://127.0.0.1:8888",
                        className: "h-8 max-w-none font-mono text-base sm:text-xs",
                      })
                    : h(M.TextInput, {
                        type: "password",
                        "aria-label": `${def.name} API key`,
                        value: addSecret,
                        onChange: (e) => setAddSecret(e.target.value),
                        placeholder: `Paste ${def.name} API key`,
                        className: "h-8 max-w-none font-mono text-base sm:text-xs",
                      }),
                  h(
                    "div",
                    { className: "flex justify-end gap-1.5" },
                    h(
                      M.Act,
                      { onClick: () => setAddingId(null), className: "h-7 px-2 text-xs" },
                      "Cancel",
                    ),
                    h(
                      M.Act,
                      {
                        primary: true,
                        disabled: busy || (def.requiresSecret && !addSecret.trim()),
                        onClick: () => void handleAddFromCatalog(def),
                        className: "h-7 px-2.5 text-xs",
                      },
                      "Save & enable",
                    ),
                  ),
                ),
            );
          }),
        ),
      ),

      h(
        M.Group,
        {
          title: "Agent role policy & security",
          about:
            "Research and mentoring agents can browse the web; code-mutating workers and judge-side roles remain air-gapped by default.",
        },
        h(
          "div",
          {
            className:
              "flex flex-col divide-y divide-border rounded-md border border-border bg-background text-xs",
          },
          h(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5" },
            h(
              "div",
              { className: "min-w-0" },
              h(
                "span",
                { className: "font-semibold text-foreground" },
                "Teacher (advisor + bootstrap)",
              ),
              h(
                "p",
                { className: "text-soft" },
                "Runs ",
                h("span", { className: "font-mono" }, "web_search"),
                ", ",
                h("span", { className: "font-mono" }, "web_fetch"),
                ", and ",
                h("span", { className: "font-mono" }, "web_research"),
                "; writes curated ",
                h("span", { className: "font-mono" }, "research/*.md"),
                " notes to KB.",
              ),
            ),
            h(M.Status, { tone: "good" }, "Enabled by default"),
          ),
          h(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5" },
            h(
              "div",
              { className: "min-w-0" },
              h(
                "span",
                { className: "font-semibold text-foreground" },
                "Research workers (worker_research)",
              ),
              h(
                "p",
                { className: "text-soft" },
                "Allowed for research-mode campaigns gathering external literature and citations.",
              ),
            ),
            h(M.Status, { tone: "good" }, "Enabled by default"),
          ),
          h(
            "div",
            {
              "data-testid": "worker-code-breakglass-row",
              className: "flex flex-wrap items-center justify-between gap-3 px-3 py-2.5",
            },
            h(
              "div",
              { className: "min-w-0 flex-1" },
              h(
                "div",
                { className: "flex flex-wrap items-center gap-2" },
                h(
                  "label",
                  {
                    htmlFor: "web-worker-breakglass-switch",
                    className: "font-semibold text-foreground",
                  },
                  "Allow non-air-gapped web access for code workers (worker_code)",
                ),
                h(
                  M.Status,
                  { tone: allowWorkerCodeWeb ? "needs" : "none" },
                  allowWorkerCodeWeb ? "Break-glass unlocked" : "Air-gapped (default)",
                ),
              ),
              h(
                "p",
                { className: "mt-0.5 text-soft" },
                "Owner-only workspace key (",
                h("span", { className: "font-mono" }, "thermite_audit"),
                " logged). Even when unlocked here, each campaign must also opt in under ",
                h(
                  "span",
                  { className: "font-medium text-foreground" },
                  "Campaign › Advanced › Web",
                ),
                ".",
              ),
            ),
            h(P.Switch, {
              id: "web-worker-breakglass-switch",
              checked: allowWorkerCodeWeb,
              disabled: busy,
              onCheckedChange: (checked) =>
                void patchSettings(
                  { allowNonAirGappedWorkers: checked },
                  checked
                    ? "Recorded owner audit event: worker_code break-glass unlocked (campaigns still default to air-gapped)."
                    : "Recorded owner audit event: worker_code break-glass locked (all code workers air-gapped).",
                ),
            }),
          ),
          h(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-2 px-3 py-2.5" },
            h(
              "div",
              { className: "min-w-0" },
              h(
                "span",
                { className: "font-semibold text-foreground" },
                "Reviewer · Auditor · Combiner",
              ),
              h(
                "p",
                { className: "text-soft" },
                "Judge-side roles are structurally denied external web tools regardless of workspace or campaign overrides.",
              ),
            ),
            h(
              "span",
              { className: "inline-flex items-center gap-1.5 font-mono text-[11px] text-quiet" },
              ICONS.shield(h),
              "Always air-gapped",
            ),
          ),
        ),
        auditNote &&
          h(
            M.Callout,
            { tone: "neutral", className: "py-2", "data-testid": "worker-breakglass-audit-note" },
            h("span", { className: "text-xs text-soft" }, auditNote),
          ),
        h(
          "div",
          { className: "flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-quiet" },
          h("span", null, `Caps: ${data?.maxCallsPerTurn ?? 20} calls / turn`),
          h("span", null, `· ${Math.round((data?.maxBodyBytes ?? 2097152) / 1024)} KiB max body`),
          h(
            "span",
            null,
            `· ${Math.round((data?.requestTimeoutMs ?? 15000) / 1000)} s request timeout`,
          ),
          h("span", null, "· Pre-flight DNS SSRF block"),
        ),
      ),
    );
  };
}

// =============================================================================
// Slot 2: Campaign › Advanced › Web (campaign.advanced.section)
// =============================================================================

function makeCampaignWebAdvancedSection(rt) {
  const { createElement: h, useState, useEffect } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;

  return function CampaignWebAdvancedSection(ctx) {
    const [workspace, setWorkspace] = useState(null);

    const allExtensions = ctx?.extensions ?? ctx?.campaignExtensions ?? undefined;
    const onChangeAll = ctx?.onChangeExtensions ?? ctx?.onCampaignExtensionsChange;
    const curWeb = allExtensions?.[PLUGIN_NAME];
    const campaignEnabled = curWeb?.enabled !== false;

    const existingPreferred =
      (curWeb?.enabledIds ?? []).find((id) => id.startsWith("provider:"))?.slice(9) ?? "";
    const existingAllow = (curWeb?.enabledIds ?? [])
      .filter((id) => id.startsWith("allow:"))
      .map((id) => id.slice(6))
      .join(", ");
    const existingBlock = (curWeb?.disabledIds ?? [])
      .filter((id) => id.startsWith("block:"))
      .map((id) => id.slice(6))
      .join(", ");
    const workerCodeOptIn = Boolean(
      curWeb?.roleOverrides?.worker_code?.web_search ||
        curWeb?.roleOverrides?.worker_code?.web_fetch ||
        curWeb?.roleOverrides?.worker_code?.web_research ||
        curWeb?.roleOverrides?.worker_code?.web ||
        curWeb?.roleOverrides?.worker_code?.enabled ||
        curWeb?.roleOverrides?.worker_code?.all,
    );

    const [preferred, setPreferred] = useState(existingPreferred);
    const [allowDomainsText, setAllowDomainsText] = useState(existingAllow);
    const [blockDomainsText, setBlockDomainsText] = useState(existingBlock);

    useEffect(() => {
      let alive = true;
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      void (async () => {
        try {
          const res = await callWeb(
            rt,
            "GET",
            "/v1/plugins/web/providers",
            undefined,
            ac ? { signal: ac.signal } : undefined,
          );
          if (alive && !ac?.signal?.aborted) setWorkspace(res);
        } catch (e) {
          if (ac?.signal?.aborted || e?.name === "AbortError") return;
          if (alive) setWorkspace(null);
        }
      })();
      return () => {
        alive = false;
        ac?.abort();
      };
    }, []);

    const allowWorkerCodeWeb = Boolean(workspace?.allowNonAirGappedWorkers);
    const configuredSearchOptions = (workspace?.providers ?? []).filter(
      (p) => p.enabled && (p.capabilities ?? []).includes("search"),
    );

    const emitChange = (next) => {
      if (typeof onChangeAll !== "function") return;
      const base = allExtensions && typeof allExtensions === "object" ? { ...allExtensions } : {};
      if (!next.enabled) {
        base[PLUGIN_NAME] = { enabled: false };
        onChangeAll(base);
        return;
      }
      const enabledIds = [
        ...(next.preferred ? [`provider:${next.preferred}`] : []),
        ...splitDomains(next.allowText).map((d) => `allow:${d}`),
      ];
      const disabledIds = splitDomains(next.blockText).map((d) => `block:${d}`);
      const hasWorkerOptIn = Boolean(allowWorkerCodeWeb && next.workerOptIn);

      if (enabledIds.length === 0 && disabledIds.length === 0 && !hasWorkerOptIn) {
        delete base[PLUGIN_NAME];
        onChangeAll(Object.keys(base).length > 0 ? base : undefined);
        return;
      }

      base[PLUGIN_NAME] = {
        enabled: true,
        inheritWorkspaceDefaults: !hasWorkerOptIn,
        ...(enabledIds.length > 0 ? { enabledIds } : {}),
        ...(disabledIds.length > 0 ? { disabledIds } : {}),
        ...(hasWorkerOptIn
          ? {
              roleOverrides: {
                worker_code: { web_search: true, web_fetch: true, web_research: true },
              },
            }
          : {}),
      };
      onChangeAll(base);
    };

    const showWorkerWarning = campaignEnabled && allowWorkerCodeWeb && workerCodeOptIn;

    return h(
      "div",
      {
        "data-testid": "campaign-web-advanced-section",
        className:
          "flex min-w-0 flex-col gap-3 rounded-md border border-border bg-background p-3.5",
      },
      h(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2" },
        h(
          "div",
          { className: "min-w-0" },
          h(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            ICONS.globe(h),
            h("span", { className: "text-xs font-semibold text-foreground" }, "Web search & fetch"),
            h(
              M.Status,
              {
                tone: !campaignEnabled ? "none" : showWorkerWarning ? "needs" : "good",
              },
              !campaignEnabled
                ? "Disabled for campaign"
                : showWorkerWarning
                  ? "Teacher + Code workers (non-air-gapped)"
                  : "Teacher & Research only",
            ),
          ),
          h(
            "p",
            { className: "mt-0.5 text-xs text-quiet" },
            "Controls external research for this campaign. Inherits workspace provider priority from Setup › Web unless overridden below.",
          ),
        ),
        h(
          "div",
          { className: "flex items-center gap-2" },
          h("label", { htmlFor: "campaign-web-enable", className: "text-xs text-soft" }, "Enabled"),
          h(P.Switch, {
            id: "campaign-web-enable",
            disabled: Boolean(ctx?.disabled),
            checked: campaignEnabled,
            onCheckedChange: (checked) =>
              emitChange({
                enabled: checked,
                preferred,
                allowText: allowDomainsText,
                blockText: blockDomainsText,
                workerOptIn: checked && workerCodeOptIn,
              }),
          }),
        ),
      ),

      campaignEnabled &&
        h(
          "div",
          { className: "flex flex-col gap-3 border-t border-border pt-3" },
          h(
            "div",
            { className: "grid grid-cols-1 gap-3 sm:grid-cols-2" },
            h(
              M.Field,
              {
                label: "Preferred search provider",
                help: "Overrides the workspace search chain for this campaign only.",
                htmlFor: "campaign-web-provider",
              },
              h(
                M.Select,
                {
                  id: "campaign-web-provider",
                  disabled: Boolean(ctx?.disabled),
                  value: preferred,
                  onChange: (e) => {
                    const nextVal = e.target.value;
                    setPreferred(nextVal);
                    emitChange({
                      enabled: campaignEnabled,
                      preferred: nextVal,
                      allowText: allowDomainsText,
                      blockText: blockDomainsText,
                      workerOptIn: workerCodeOptIn,
                    });
                  },
                  className: "max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs",
                },
                h(
                  P.NativeSelectOption,
                  { value: "" },
                  `Inherit workspace chain (${configuredSearchOptions[0]?.name ?? "Direct Fetch"})`,
                ),
                ...configuredSearchOptions.map((opt) =>
                  h(P.NativeSelectOption, { key: opt.id, value: opt.id }, opt.name),
                ),
              ),
            ),
            h(
              M.Field,
              {
                label: "Domain allowlist (optional)",
                help: "Comma-separated hostnames permitted for web_fetch. Leave blank for any public host.",
                htmlFor: "campaign-web-allow-domains",
              },
              h(M.TextInput, {
                id: "campaign-web-allow-domains",
                disabled: Boolean(ctx?.disabled),
                value: allowDomainsText,
                onChange: (e) => {
                  const nextVal = e.target.value;
                  setAllowDomainsText(nextVal);
                  emitChange({
                    enabled: campaignEnabled,
                    preferred,
                    allowText: nextVal,
                    blockText: blockDomainsText,
                    workerOptIn: workerCodeOptIn,
                  });
                },
                placeholder: "docs.nvidia.com, arxiv.org",
                className: "h-8 max-w-none font-mono text-base sm:text-xs",
              }),
            ),
          ),

          h(
            M.Field,
            {
              label: "Domain blocklist (optional)",
              help: "Comma-separated hostnames structurally blocked for this campaign.",
              htmlFor: "campaign-web-block-domains",
            },
            h(M.TextInput, {
              id: "campaign-web-block-domains",
              disabled: Boolean(ctx?.disabled),
              value: blockDomainsText,
              onChange: (e) => {
                const nextVal = e.target.value;
                setBlockDomainsText(nextVal);
                emitChange({
                  enabled: campaignEnabled,
                  preferred,
                  allowText: allowDomainsText,
                  blockText: nextVal,
                  workerOptIn: workerCodeOptIn,
                });
              },
              placeholder: "pastebin.com, example-benchmark-answers.org",
              className: "h-8 max-w-none font-mono text-base sm:text-xs",
            }),
          ),

          h(
            "div",
            {
              "data-testid": "campaign-worker-breakglass-box",
              className: "flex flex-col gap-2.5 rounded-md border border-border bg-sidebar p-3",
            },
            h(
              "div",
              { className: "flex items-start gap-2.5" },
              h(P.Checkbox, {
                id: "campaign-web-worker-code-optin",
                disabled: Boolean(ctx?.disabled) || !allowWorkerCodeWeb,
                checked: allowWorkerCodeWeb && workerCodeOptIn,
                onCheckedChange: (checked) =>
                  emitChange({
                    enabled: campaignEnabled,
                    preferred,
                    allowText: allowDomainsText,
                    blockText: blockDomainsText,
                    workerOptIn: checked === true,
                  }),
                className: "mt-0.5",
              }),
              h(
                "div",
                { className: "min-w-0 flex-1" },
                h(
                  "label",
                  {
                    htmlFor: "campaign-web-worker-code-optin",
                    className: `block text-xs font-semibold ${
                      allowWorkerCodeWeb ? "cursor-pointer text-foreground" : "text-quiet"
                    }`,
                  },
                  "Allow web search & fetch for code workers (non-air-gapped)",
                ),
                !allowWorkerCodeWeb
                  ? h(
                      "p",
                      { className: "mt-0.5 text-xs text-quiet" },
                      "Locked by workspace policy. Code workers remain air-gapped and can still ask Teacher for external research via ",
                      h("span", { className: "font-mono" }, "request_research"),
                      ". ",
                      h(
                        "button",
                        {
                          type: "button",
                          onClick: () =>
                            (ctx?.navigate ?? rt.navigate)?.(`#/setup/${SETUP_SLOT_ID}`),
                          className:
                            "cursor-pointer font-medium text-foreground underline underline-offset-2 hover:text-brand-accent",
                        },
                        "Unlock in Setup › Web",
                      ),
                    )
                  : h(
                      "p",
                      { className: "mt-0.5 text-xs text-soft" },
                      "Workspace break-glass is unlocked. Opting in grants code-editing worker lanes ",
                      h("span", { className: "font-mono" }, "web_search"),
                      " and ",
                      h("span", { className: "font-mono" }, "web_fetch"),
                      " (judge-side Reviewer/Auditor/Combiner remain air-gapped).",
                    ),
              ),
            ),

            showWorkerWarning &&
              h(
                M.Callout,
                {
                  tone: "needs",
                  eyebrow: "NON-AIR-GAPPED CODE WORKERS",
                  title: "Code-editing workers on this run will have external web access",
                  "data-testid": "non-airgapped-worker-warning",
                },
                h(
                  "ul",
                  { className: "mt-1 list-disc space-y-1 pl-4 text-xs text-soft" },
                  h(
                    "li",
                    null,
                    h("span", { className: "font-medium text-foreground" }, "Reproducibility: "),
                    "live web pages can drift between runs and affect future replayability.",
                  ),
                  h(
                    "li",
                    null,
                    h("span", { className: "font-medium text-foreground" }, "Benchmark hygiene: "),
                    "workers may encounter reference solutions or tuned parameters outside your repository.",
                  ),
                  h(
                    "li",
                    null,
                    h("span", { className: "font-medium text-foreground" }, "Untrusted content: "),
                    "fetched pages enter worker context wrapped as untrusted text (indirect prompt-injection surface).",
                  ),
                  h(
                    "li",
                    null,
                    h(
                      "span",
                      { className: "font-medium text-foreground" },
                      "Search credits & provenance: ",
                    ),
                    "worker tool calls use your workspace web provider keys and this run displays a ",
                    h("span", { className: "font-mono text-needs" }, "Workers: web"),
                    " indicator.",
                  ),
                ),
              ),
          ),
        ),
    );
  };
}

export function registerWebUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};

  const SetupSection = makeSetupWebSection(rt);
  const CampaignSection = makeCampaignWebAdvancedSection(rt);

  const undoSetup = rt.registerSlot({
    id: SETUP_SLOT_ID,
    slot: "setup.section",
    label: "Web",
    pluginName: PLUGIN_NAME,
    order: 35,
    width: "wide",
    render: (ctx) => rt.React.createElement(SetupSection, ctx),
  });

  const undoCampaign = rt.registerSlot({
    id: CAMPAIGN_SLOT_ID,
    slot: "campaign.advanced.section",
    label: "Web search & fetch",
    pluginName: PLUGIN_NAME,
    order: 15,
    render: (ctx) => rt.React.createElement(CampaignSection, ctx),
  });

  return () => {
    undoSetup?.();
    undoCampaign?.();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerWebUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
