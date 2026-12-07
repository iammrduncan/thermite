// Zero-bare-import browser ESM module served at /v1/plugins/knowledge-semantic/ui.js.
// Consumes React, Magnesium parts/primitives, client, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "knowledge-semantic";
const WRAP = "flex min-w-0 items-center gap-2 text-xs text-soft";
const LABEL = "inline-flex items-center gap-1.5 font-mono text-xs text-soft";

async function callSemantic(rt, method, path, body) {
  if (typeof rt?.client?.callPlugin === "function") {
    return rt.client.callPlugin(method, path, body);
  }
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const txt = await res.text();
  let data = {};
  try {
    data = txt ? JSON.parse(txt) : {};
  } catch (err) {
    void err;
    data = { message: txt };
  }
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data;
}

function makeToolbar(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;

  return function KnowledgeSemanticToolbar(ctx) {
    const [status, setStatus] = useState(null);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");

    const loadStatus = useCallback(async () => {
      try {
        const res = await callSemantic(rt, "GET", "/v1/plugins/knowledge-semantic/status");
        setStatus(res);
        setErr("");
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    }, []);

    useEffect(() => {
      void loadStatus();
    }, [loadStatus]);

    const onReindex = async () => {
      setBusy(true);
      setErr("");
      try {
        await callSemantic(rt, "POST", "/v1/plugins/knowledge-semantic/reindex", {});
        await loadStatus();
        ctx?.onRefresh?.();
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    };

    const mode = status?.mode ?? "off";
    const tone = err
      ? "wrong"
      : mode === "off"
        ? "none"
        : status?.healthy === false
          ? "wrong"
          : "good";
    const text = err
      ? "Semantic error"
      : !status
        ? "Semantic…"
        : mode === "off"
          ? "Semantic off"
          : `Semantic · ${Number(status.embeddedChunks ?? 0)} chunks`;

    return h(
      "div",
      { className: WRAP },
      h(
        "span",
        { className: LABEL, title: err || `${mode} · ${status?.model ?? ""}` },
        h(M.Dot, { tone, className: "size-1.5 shrink-0" }),
        text,
      ),
      mode !== "off" &&
        h(
          M.Act,
          {
            look: "text",
            type: "button",
            disabled: busy,
            className: "h-7 px-2 text-xs",
            onClick: () => void onReindex(),
          },
          busy ? "Reindexing…" : "Reindex",
        ),
    );
  };
}

export function registerKnowledgeSemanticUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};
  const Toolbar = makeToolbar(rt);
  return rt.registerSlot({
    id: "knowledge-semantic-toolbar",
    slot: "knowledge.toolbar",
    label: "Semantic search",
    pluginName: PLUGIN_NAME,
    order: 20,
    render: (ctx) => rt.React.createElement(Toolbar, ctx),
  });
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerKnowledgeSemanticUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
