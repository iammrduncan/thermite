// Zero-bare-import browser ESM module served at /v1/plugins/knowledge-ingest-pdf/ui.js.
// Consumes React, Magnesium parts, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "knowledge-ingest-pdf";
const LABEL = "inline-flex items-center gap-1.5 font-mono text-xs text-soft";

function makeToolbar(rt) {
  const { createElement: h } = rt.React;
  const M = rt.magnesium.parts;

  return function KnowledgeIngestPdfToolbar() {
    return h(
      "span",
      {
        className: LABEL,
        title: "Document extraction active for PDF, HTML, XHTML, and DOCX uploads.",
      },
      h(M.Dot, { tone: "good", className: "size-1.5 shrink-0" }),
      "PDF · HTML · DOCX ingest",
    );
  };
}

export function registerKnowledgeIngestPdfUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};
  const Toolbar = makeToolbar(rt);
  return rt.registerSlot({
    id: "knowledge-ingest-pdf-toolbar",
    slot: "knowledge.toolbar",
    label: "Document ingest",
    pluginName: PLUGIN_NAME,
    order: 30,
    render: (ctx) => rt.React.createElement(Toolbar, ctx),
  });
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerKnowledgeIngestPdfUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
