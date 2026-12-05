// Zero-bare-import browser ESM module served at /v1/plugins/machinelearning-models/ui.js.
// Reads React, Magnesium parts/primitives, client, and slot/tab registries from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "machinelearning-models";
const TAB_ID = "ml-models";
const SETUP_SLOT_ID = "machinelearning-models";

const errMsg = (e) => (e instanceof Error ? e.message : String(e));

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
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

function makeModelsWorkspace(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;

  return function MlModelsWorkspace() {
    const [items, setItems] = useState([]);
    const [summary, setSummary] = useState(null);
    const [filter, setFilter] = useState("all");
    const [q, setQ] = useState("");
    const [selectedSlug, setSelectedSlug] = useState("");
    const [detail, setDetail] = useState(null);
    const [detailTab, setDetailTab] = useState("files");
    const [pinOpen, setPinOpen] = useState(false);
    const [pinKind, setPinKind] = useState("huggingface");
    const [pinRepo, setPinRepo] = useState("");
    const [pinRev, setPinRev] = useState("main");
    const [pinUrl, setPinUrl] = useState("");
    const [pinFiles, setPinFiles] = useState("");
    const [resolved, setResolved] = useState(null);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [note, setNote] = useState("");

    const loadList = useCallback(async () => {
      try {
        const params = new URLSearchParams();
        if (filter === "huggingface" || filter === "local") params.set("source", filter);
        if (filter === "active") params.set("activeOnly", "true");
        if (q.trim()) params.set("q", q.trim());
        const qs = params.toString();
        const res = await apiJson("GET", `/v1/ml/models${qs ? `?${qs}` : ""}`);
        setItems(res.items ?? []);
        setSummary(res.cacheSummary ?? null);
      } catch (e) {
        setErr(errMsg(e));
      }
    }, [filter, q]);

    const loadDetail = useCallback(async (slug) => {
      if (!slug) {
        setDetail(null);
        return;
      }
      try {
        const res = await apiJson("GET", `/v1/ml/models/${encodeURIComponent(slug)}`);
        setDetail(res);
      } catch {
        setDetail(null);
      }
    }, []);

    useEffect(() => {
      void loadList();
    }, [loadList]);

    useEffect(() => {
      void loadDetail(selectedSlug);
    }, [selectedSlug, loadDetail]);

    const handleResolve = async () => {
      setBusy(true);
      setErr("");
      try {
        const files = pinFiles
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const body =
          pinKind === "huggingface"
            ? {
                sourceKind: "huggingface",
                repoId: pinRepo.trim(),
                revision: pinRev.trim() || "main",
                ...(files.length ? { files } : {}),
              }
            : { sourceKind: "url", url: pinUrl.trim() };
        const res = await apiJson("POST", "/v1/ml/models/resolve", body);
        setResolved(res);
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handlePin = async () => {
      setBusy(true);
      setErr("");
      setNote("");
      try {
        const files = pinFiles
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const body =
          pinKind === "huggingface"
            ? {
                sourceKind: "huggingface",
                repoId: pinRepo.trim(),
                revision: resolved?.commitSha || pinRev.trim() || "main",
                ...(files.length ? { files } : {}),
              }
            : { sourceKind: "url", url: pinUrl.trim() };
        const res = await apiJson("POST", "/v1/ml/models/pin", body);
        setPinOpen(false);
        setResolved(null);
        setPinRepo("");
        setPinUrl("");
        setPinFiles("");
        setSelectedSlug(res.model?.slug ?? "");
        setNote(`Pinned ${res.model?.slug ?? "model"}.`);
        await loadList();
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    const handleUnpin = async (slug) => {
      setBusy(true);
      setErr("");
      try {
        await apiJson("DELETE", `/v1/ml/models/${encodeURIComponent(slug)}`);
        if (selectedSlug === slug) setSelectedSlug("");
        setNote(`Unpinned ${slug}.`);
        await loadList();
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    return h(
      "div",
      { className: "flex min-w-0 flex-1 flex-col gap-4 p-4 md:p-6" },
      h(
        "div",
        { className: "flex min-w-0 flex-wrap items-center justify-between gap-3" },
        h(
          "div",
          { className: "min-w-0" },
          h("h1", { className: "text-lg font-semibold text-ink" }, "Models"),
          h(
            "p",
            { className: "text-xs text-soft" },
            summary
              ? `${summary.totalModels} models · ${summary.pinnedCount} pinned · ${summary.localCount} local · ${formatBytes(summary.totalCachedBytes)} cached`
              : "Pinned Hugging Face & URL weights staged read-only for offline walls.",
          ),
        ),
        h(
          M.Acts,
          null,
          h(M.Act, { type: "button", onClick: () => void loadList() }, "Refresh"),
          h(
            M.Act,
            { look: "main", type: "button", onClick: () => setPinOpen((v) => !v) },
            pinOpen ? "Close pin form" : "+ Add / Pin model",
          ),
        ),
      ),
      err && h(M.Wrong, { said: err }),
      note && h("p", { role: "status", className: "text-xs font-medium text-good" }, note),
      pinOpen &&
        h(
          M.Group,
          {
            title: "Pin model artifact",
            about: "Resolves immutable commit SHA & SHA-256 digests before staging.",
          },
          h(M.Segmented, {
            label: "Model source",
            chosen: pinKind,
            onChoose: (v) => {
              setPinKind(v);
              setResolved(null);
            },
            options: [
              { value: "huggingface", label: "Hugging Face Repo" },
              { value: "url", label: "Direct HTTPS URL" },
            ],
          }),
          pinKind === "huggingface"
            ? h(
                "div",
                { className: "grid gap-3 md:grid-cols-2" },
                h(
                  M.Field,
                  { label: "Hugging Face repo ID", help: "e.g. Qwen/Qwen2.5-7B-Instruct-GGUF" },
                  h(M.TextInput, {
                    value: pinRepo,
                    placeholder: "org/model-repo",
                    onChange: (e) => setPinRepo(e.target.value),
                  }),
                ),
                h(
                  M.Field,
                  {
                    label: "Revision / commit SHA",
                    help: "Floating branch names are resolved to 40-char commitSha.",
                  },
                  h(M.TextInput, {
                    value: pinRev,
                    placeholder: "main",
                    onChange: (e) => setPinRev(e.target.value),
                  }),
                ),
                h(
                  M.Field,
                  {
                    label: "File filter globs (optional)",
                    help: "Comma-separated, e.g. *Q4_K_M*.gguf, config.json",
                  },
                  h(M.TextInput, {
                    value: pinFiles,
                    placeholder: "*.safetensors, config.json",
                    onChange: (e) => setPinFiles(e.target.value),
                  }),
                ),
              )
            : h(
                M.Field,
                {
                  label: "Direct HTTPS artifact URL",
                  help: "HTTPS only; embedded credentials are rejected.",
                },
                h(M.TextInput, {
                  value: pinUrl,
                  placeholder: "https://example.org/weights/model.gguf",
                  onChange: (e) => setPinUrl(e.target.value),
                }),
              ),
          resolved &&
            h(
              "div",
              {
                className:
                  "rounded-md border border-border bg-surface-header px-3 py-2 text-xs text-soft",
              },
              `Resolved ${resolved.format} · ${resolved.files?.length ?? 0} file(s) · ${formatBytes(resolved.totalBytes)}`,
              resolved.commitSha ? ` · commit ${resolved.commitSha.slice(0, 12)}` : "",
              resolved.hasPickleWeights ? " · Legacy pickle weights detected" : "",
            ),
          h(
            M.Acts,
            null,
            h(
              M.Act,
              { type: "button", disabled: busy, onClick: () => void handleResolve() },
              "Resolve metadata",
            ),
            h(
              M.Act,
              { look: "main", type: "button", disabled: busy, onClick: () => void handlePin() },
              "Pin model",
            ),
          ),
        ),
      h(
        "div",
        { className: "flex min-w-0 flex-wrap items-center justify-between gap-2" },
        h(M.Segmented, {
          label: "Filter models",
          small: true,
          chosen: filter,
          onChoose: setFilter,
          options: [
            { value: "all", label: "All" },
            { value: "huggingface", label: "Pinned HF" },
            { value: "local", label: "On-Disk Local" },
            { value: "active", label: "Active in Runs" },
          ],
        }),
        h(
          "div",
          { className: "w-full sm:w-64" },
          h(M.TextInput, {
            value: q,
            placeholder: "Search slug, repo, format…",
            onChange: (e) => setQ(e.target.value),
          }),
        ),
      ),
      h(
        "div",
        { className: "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_410px]" },
        h(
          "div",
          { className: "min-w-0 overflow-x-auto rounded-md border border-border bg-surface" },
          items.length === 0
            ? h(
                "div",
                { className: "p-6" },
                h(M.Nothing, null, "No ML models pinned or discovered yet."),
              )
            : h(
                "table",
                { className: "w-full border-collapse text-left text-xs" },
                h(
                  "thead",
                  { className: "border-b border-border bg-surface-header text-quiet" },
                  h(
                    "tr",
                    null,
                    h("th", { className: "px-3 py-2 font-medium" }, "Model"),
                    h("th", { className: "px-3 py-2 font-medium" }, "Format"),
                    h("th", { className: "px-3 py-2 font-medium text-right" }, "Size"),
                    h("th", { className: "px-3 py-2 font-medium text-right" }, "Runners"),
                  ),
                ),
                h(
                  "tbody",
                  { className: "divide-y divide-border" },
                  ...items.map((item) => {
                    const isSelected = selectedSlug === item.slug;
                    return h(
                      "tr",
                      {
                        key: item.slug,
                        onClick: () => setSelectedSlug(item.slug),
                        className: `cursor-pointer hover:bg-surface-hover ${isSelected ? "bg-surface-selected shadow-[inset_2px_0_0_var(--brand-accent)]" : ""}`,
                      },
                      h(
                        "td",
                        { className: "px-3 py-2" },
                        h("div", { className: "font-mono text-ink" }, item.slug),
                        h(
                          "div",
                          { className: "text-quiet" },
                          item.repoId || item.sourceUrl || item.sourceKind,
                        ),
                      ),
                      h(
                        "td",
                        { className: "px-3 py-2 font-mono text-soft" },
                        item.format,
                        item.hasPickleWeights ? " · pickle" : "",
                      ),
                      h(
                        "td",
                        { className: "px-3 py-2 text-right font-mono tabular-nums text-soft" },
                        formatBytes(item.totalBytes),
                      ),
                      h(
                        "td",
                        { className: "px-3 py-2 text-right font-mono tabular-nums text-soft" },
                        `${item.machines?.length ?? 0}${item.activeRunCount > 0 ? ` (${item.activeRunCount} active)` : ""}`,
                      ),
                    );
                  }),
                ),
              ),
        ),
        h(
          "div",
          { className: "min-w-0 rounded-md border border-border bg-surface p-4" },
          !detail
            ? h(M.Nothing, null, "Select a model to inspect files, machines, and manifest.json.")
            : h(
                "div",
                { className: "flex min-w-0 flex-col gap-3" },
                h(
                  "div",
                  { className: "flex items-start justify-between gap-2" },
                  h(
                    "div",
                    { className: "min-w-0" },
                    h(
                      "div",
                      { className: "truncate font-mono text-sm font-semibold text-ink" },
                      detail.model.slug,
                    ),
                    h(
                      "div",
                      { className: "truncate text-xs text-quiet" },
                      detail.model.repoId || detail.model.sourceUrl || "Local",
                    ),
                  ),
                  h(
                    M.Act,
                    {
                      look: "red",
                      type: "button",
                      disabled: busy,
                      onClick: () => void handleUnpin(detail.model.slug),
                    },
                    "Unpin",
                  ),
                ),
                h(M.Segmented, {
                  label: "Inspector tab",
                  small: true,
                  chosen: detailTab,
                  onChoose: setDetailTab,
                  options: [
                    { value: "files", label: `Files (${detail.files?.length ?? 0})` },
                    { value: "machines", label: `Machines (${detail.machines?.length ?? 0})` },
                    { value: "manifest", label: "Manifest" },
                  ],
                }),
                detailTab === "files" &&
                  h(
                    "div",
                    { className: "flex flex-col divide-y divide-border text-xs" },
                    ...(detail.files ?? []).map((f) =>
                      h(
                        "div",
                        {
                          key: f.path,
                          className: "flex items-center justify-between gap-2 py-1.5",
                        },
                        h("span", { className: "truncate font-mono text-ink" }, f.path),
                        h(
                          "span",
                          { className: "shrink-0 font-mono tabular-nums text-quiet" },
                          formatBytes(f.sizeBytes),
                        ),
                      ),
                    ),
                  ),
                detailTab === "machines" &&
                  ((detail.machines ?? []).length === 0
                    ? h(M.Nothing, null, "Not staged on any runner yet.")
                    : h(
                        "div",
                        { className: "flex flex-col divide-y divide-border text-xs" },
                        ...(detail.machines ?? []).map((m) =>
                          h(
                            "div",
                            {
                              key: m.machineId,
                              className: "flex items-center justify-between gap-2 py-1.5",
                            },
                            h("span", { className: "font-mono text-ink" }, m.machineId),
                            h(
                              "span",
                              { className: "text-quiet" },
                              `${m.storageTarget} · ${m.status}`,
                            ),
                          ),
                        ),
                      )),
                detailTab === "manifest" &&
                  h(
                    "pre",
                    {
                      className:
                        "max-h-72 overflow-auto rounded border border-border bg-surface-header p-2 font-mono text-[11px] text-soft",
                    },
                    JSON.stringify(detail.manifestPreview, null, 2),
                  ),
              ),
        ),
      ),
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
      { className: "flex min-w-0 flex-col gap-3 rounded-md border border-border bg-surface p-3" },
      h(
        "div",
        { className: "flex items-center justify-between gap-2" },
        h(
          "span",
          { className: "text-xs font-semibold text-ink" },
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
                className: `flex items-center justify-between gap-2 py-1.5 ${editingIdx === idx ? "bg-surface-selected px-2 shadow-[inset_2px_0_0_var(--brand-accent)]" : ""}`,
              },
              h(
                "div",
                { className: "min-w-0" },
                h(
                  "div",
                  { className: "truncate font-mono text-ink" },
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
    const mlArtifacts = (machine?.artifacts ?? []).filter(
      (a) => a.provider === PLUGIN_NAME || String(a.name ?? "").startsWith("ml/"),
    );
    const used = machine?.runtimeCapabilities?.artifactCacheUsedBytes ?? 0;
    const limit = machine?.runtimeCapabilities?.artifactCacheLimitBytes ?? 0;
    return h(
      "div",
      { className: "flex min-w-0 items-center justify-between gap-2 text-xs text-soft" },
      h("span", null, `ML Models: ${mlArtifacts.length} cached`),
      limit > 0 &&
        h(
          "span",
          { className: "font-mono tabular-nums text-quiet" },
          `${formatBytes(used)} / ${formatBytes(limit)}`,
        ),
    );
  };
}

function makeMachineDetailSlot(rt) {
  const { createElement: h, useState } = rt.React;
  const M = rt.magnesium.parts;

  return function MlMachineDetailSlot(ctx) {
    const machine = ctx?.machine;
    const machineId = machine?.machineId ?? "";
    const storageTarget = machine?.runtimeCapabilities?.artifactStorage ?? "container_volume";
    const mlArtifacts = (machine?.artifacts ?? []).filter(
      (a) => a.provider === PLUGIN_NAME || String(a.name ?? "").startsWith("ml/"),
    );
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState("");
    const [err, setErr] = useState("");

    const runAction = async (label, path, body) => {
      setBusy(true);
      setErr("");
      setMsg("");
      try {
        await apiJson("POST", path, body);
        setMsg(`${label} queued.`);
        ctx?.onRefresh?.();
      } catch (e) {
        setErr(errMsg(e));
      } finally {
        setBusy(false);
      }
    };

    return h(
      M.Group,
      {
        title: "ML Models & Cache",
        about:
          storageTarget === "container_volume"
            ? "Container volumes mode: verified weights stay inside engine-managed named volumes (local host scanRoots disabled)."
            : "Runner host mode: sharded CAS snapshots + opt-in bounded local scanRoots.",
      },
      err && h(M.Wrong, { said: err }),
      msg && h("p", { role: "status", className: "text-xs font-medium text-good" }, msg),
      h(
        M.Acts,
        null,
        h(
          M.Act,
          {
            type: "button",
            disabled: busy || !machineId,
            onClick: () =>
              void runAction("Scan", `/v1/ml/machines/${encodeURIComponent(machineId)}/scan`, {}),
          },
          "Rescan",
        ),
        h(
          M.Act,
          {
            type: "button",
            disabled: busy || !machineId,
            onClick: () => void runAction("Prune", "/v1/ml/cache/prune", { machineId, all: true }),
          },
          "Prune unused",
        ),
        h(
          M.Act,
          { look: "text", type: "button", onClick: () => ctx?.navigate?.(`#/plugins/${TAB_ID}`) },
          "Manage in Models →",
        ),
      ),
      mlArtifacts.length === 0
        ? h(M.Nothing, null, "No ML model artifacts cached on this machine.")
        : h(
            "div",
            { className: "flex flex-col divide-y divide-border text-xs" },
            ...mlArtifacts.map((a) =>
              h(
                "div",
                { key: a.name, className: "flex items-center justify-between gap-2 py-2" },
                h(
                  "div",
                  { className: "min-w-0" },
                  h("div", { className: "truncate font-mono text-ink" }, a.name),
                  h(
                    "div",
                    { className: "text-quiet" },
                    `${a.format ?? "model"} · ${a.storageTarget ?? storageTarget}`,
                  ),
                ),
                h(
                  "span",
                  { className: "font-mono tabular-nums text-soft" },
                  formatBytes(a.sizeBytes ?? 0),
                ),
              ),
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
          h("span", { className: "text-sm text-ink" }, "Show 'Models' in left navigation"),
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
          h("span", { className: "text-sm text-ink" }, "Require SHA-256 verification before mount"),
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
      .catch(() => {});
  }

  return () => {
    disposed = true;
    for (const fn of cleanups) fn();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerMachineLearningModelsUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
