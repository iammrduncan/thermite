// Zero-bare-import browser ESM module served at /v1/plugins/skills-mcp/ui.js.
// Consumes React, Magnesium parts/primitives, client, and registerSlot from window.__THERMITE_PLUGIN_RUNTIME__.

const PLUGIN_NAME = "skills-mcp";
const SETUP_SLOT_ID = "skills-mcp";
const CAMPAIGN_SLOT_ID = "skills-mcp-campaign-advanced";
const APPROVALS_SETTING_KEY = "agent_extension_approvals";

const AGENT_ROLES = [
  { id: "worker_code", label: "Worker (Code)" },
  { id: "worker_research", label: "Research" },
  { id: "teacher", label: "Teacher" },
  { id: "reviewer", label: "Reviewer" },
  { id: "auditor", label: "Auditor" },
];

function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

function formatBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  const kib = n / 1024;
  return kib >= 10 ? `${kib.toFixed(0)} KiB` : `${kib.toFixed(1)} KiB`;
}

function isToolWriteOrDestructive(tool) {
  return tool?.writes === true || tool?.destructiveHint === true || tool?.readOnlyHint === false;
}

function isMcpRoleBlocked(entry, roleId) {
  if (entry.kind === "skill_package") return false;
  if (roleId === "worker_code" || roleId === "reviewer" || roleId === "auditor") return true;
  if ((entry.kind === "stdio_mcp" || entry.usesSecrets) && roleId !== "teacher") return true;
  return false;
}

function mcpBlockReason(entry, roleId) {
  if (entry.kind === "stdio_mcp" || entry.usesSecrets) {
    return "Local Stdio and secret-authenticated MCP servers can only be enabled on Teacher.";
  }
  const roleLabel =
    roleId === "worker_code" ? "Worker (Code)" : roleId === "reviewer" ? "Reviewer" : "Auditor";
  return `${roleLabel} stays air-gapped from external MCP tools.`;
}

function transportLabel(entry) {
  if (entry.kind === "stdio_mcp") return "Stdio";
  return entry.usesSecrets ? "HTTP · API key" : "HTTP";
}

function parseCommandLine(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  const argv = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        argv.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) argv.push(cur);
  return argv;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function callPlugin(rt, method, path, body) {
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
  } catch {
    data = { message: txt };
  }
  if (!res.ok) {
    throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function fetchApprovals(rt) {
  try {
    if (typeof rt?.client?.call === "function") {
      const res = await rt.client.call("settings.get", { section: APPROVALS_SETTING_KEY });
      const raw = res?.settings?.[APPROVALS_SETTING_KEY];
      return Array.isArray(raw) ? raw : [];
    }
  } catch {
    return [];
  }
  return [];
}

async function saveApprovals(rt, nextList) {
  if (typeof rt?.client?.call === "function") {
    const res = await rt.client.call("settings.update", {
      patch: { [APPROVALS_SETTING_KEY]: nextList },
    });
    const raw = res?.settings?.[APPROVALS_SETTING_KEY];
    return Array.isArray(raw) ? raw : nextList;
  }
  const res = await fetch("/v1/settings", {
    method: "PATCH",
    credentials: "same-origin",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ patch: { [APPROVALS_SETTING_KEY]: nextList } }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  const raw = data?.settings?.[APPROVALS_SETTING_KEY];
  return Array.isArray(raw) ? raw : nextList;
}

function isEntryOwnerApproved(entry, approvals) {
  if (entry.kind !== "stdio_mcp" && !entry.usesSecrets) return true;
  if (!Array.isArray(approvals)) return false;
  return approvals.some(
    (rec) =>
      rec &&
      rec.pluginName === PLUGIN_NAME &&
      rec.entryId === entry.id &&
      rec.transport === entry.kind &&
      rec.targetHash === entry.targetHash,
  );
}

function lockIcon(h, className) {
  return h(
    "svg",
    {
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "2",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      className: className || "size-3.5",
      "aria-hidden": "true",
    },
    h("rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2" }),
    h("path", { d: "M7 11V7a5 5 0 0 1 10 0v4" }),
  );
}

function makeSetupSection(rt) {
  const { createElement: h, useState, useEffect, useCallback } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;

  function AddSkillModal({ open, onOpenChange, onInstalled, offlineMode }) {
    const [method, setMethod] = useState("upload");
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [sourceUrl, setSourceUrl] = useState("");
    const [skillMd, setSkillMd] = useState("# Custom Skill\n\nStatic reference checklist.\n");
    const [extraPath, setExtraPath] = useState("");
    const [extraContent, setExtraContent] = useState("");
    const [zipBase64, setZipBase64] = useState("");
    const [zipFilename, setZipFilename] = useState("");
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");

    const reset = () => {
      setName("");
      setDescription("");
      setSourceUrl("");
      setSkillMd("# Custom Skill\n\nStatic reference checklist.\n");
      setExtraPath("");
      setExtraContent("");
      setZipBase64("");
      setZipFilename("");
      setErr("");
    };

    const onFileChange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      setErr("");
      try {
        const buf = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith(".zip")) {
          setZipBase64(arrayBufferToBase64(buf));
          setZipFilename(file.name);
        } else {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
          setZipBase64("");
          setZipFilename("");
          setSkillMd(text);
        }
        if (!name.trim()) {
          setName(file.name.replace(/\.(?:zip|md|txt)$/i, ""));
        }
      } catch (readErr) {
        setErr(errMsg(readErr));
      }
    };

    const onSubmit = async (e) => {
      e.preventDefault();
      const cleanName = name.trim();
      if (!cleanName) return;
      setBusy(true);
      setErr("");
      try {
        if (method === "source") {
          const res = await callPlugin(rt, "POST", "/v1/plugins/skills-mcp/entries", {
            kind: "skill_package",
            name: cleanName,
            description: description.trim(),
            source: sourceUrl.trim(),
          });
          onInstalled(res.entry);
        } else if (zipBase64) {
          const res = await callPlugin(rt, "POST", "/v1/plugins/skills-mcp/skills/upload", {
            name: cleanName,
            description: description.trim(),
            source: zipFilename ? `Uploaded (${zipFilename})` : "Uploaded package (.zip)",
            zipBase64,
          });
          onInstalled(res.entry);
        } else {
          const files = [{ path: "SKILL.md", contentUtf8: skillMd }];
          if (extraPath.trim()) {
            files.push({ path: extraPath.trim(), contentUtf8: extraContent });
          }
          const res = await callPlugin(rt, "POST", "/v1/plugins/skills-mcp/skills/upload", {
            name: cleanName,
            description: description.trim(),
            source: "Local static package",
            files,
          });
          onInstalled(res.entry);
        }
        reset();
        onOpenChange(false);
      } catch (submitErr) {
        setErr(errMsg(submitErr));
      } finally {
        setBusy(false);
      }
    };

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: "Add skill",
        description:
          "Install a static UTF-8 skill package (SKILL.md plus references, templates, or scripts; scripts are never executed).",
      },
      h(
        "form",
        {
          onSubmit: (e) => void onSubmit(e),
          "data-testid": "add-skill-form",
          className: "flex flex-col gap-3",
        },
        err &&
          h(
            M.Callout,
            { tone: "wrong", className: "py-2" },
            h("span", { className: "text-xs" }, err),
          ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h("span", { className: "text-xs font-medium text-foreground" }, "Source"),
          h(M.Segmented, {
            small: true,
            label: "Skill install method",
            chosen: method,
            onChoose: (v) => {
              setMethod(v);
              setErr("");
            },
            options: [
              { value: "upload", label: "Upload files / .zip" },
              { value: "source", label: "Git / Registry URL" },
            ],
          }),
        ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h(
            "label",
            { htmlFor: "skills-mcp-skill-name", className: "text-xs font-medium text-foreground" },
            "Skill name",
          ),
          h(P.Input, {
            id: "skills-mcp-skill-name",
            "data-testid": "add-skill-name",
            required: true,
            value: name,
            onChange: (e) => setName(e.target.value),
            placeholder: "e.g. kernel-profiling",
            className: "h-8 font-mono text-base sm:text-xs",
          }),
        ),
        method === "source"
          ? h(
              "div",
              { className: "flex flex-col gap-1" },
              h(
                "label",
                {
                  htmlFor: "skills-mcp-skill-url",
                  className: "text-xs font-medium text-foreground",
                },
                "HTTPS URL or skills.sh slug",
              ),
              h(P.Input, {
                id: "skills-mcp-skill-url",
                value: sourceUrl,
                onChange: (e) => setSourceUrl(e.target.value),
                placeholder: "skills.sh/org/skill or https://example.com/skill.zip",
                disabled: offlineMode,
                className: "h-8 font-mono text-base sm:text-xs",
              }),
              offlineMode &&
                h(
                  "span",
                  { className: "text-xs text-muted-foreground" },
                  "Offline mode is active — use Upload files / .zip for local packages.",
                ),
            )
          : h(
              "div",
              { className: "flex flex-col gap-3" },
              h(
                "div",
                { className: "flex flex-col gap-1" },
                h(
                  "label",
                  {
                    htmlFor: "skills-mcp-zip-input",
                    className: "text-xs font-medium text-foreground",
                  },
                  "Upload .zip archive or SKILL.md (optional)",
                ),
                h("input", {
                  id: "skills-mcp-zip-input",
                  type: "file",
                  accept: ".zip,.md,.txt",
                  onChange: (e) => void onFileChange(e),
                  className: "text-xs text-muted-foreground",
                }),
                zipFilename &&
                  h(
                    "span",
                    { className: "font-mono text-xs text-good" },
                    `Loaded archive: ${zipFilename}`,
                  ),
              ),
              !zipBase64 &&
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    {
                      htmlFor: "skills-mcp-skill-md",
                      className: "text-xs font-medium text-foreground",
                    },
                    "SKILL.md content",
                  ),
                  h(P.Textarea, {
                    id: "skills-mcp-skill-md",
                    rows: 5,
                    value: skillMd,
                    onChange: (e) => setSkillMd(e.target.value),
                    className: "font-mono text-base sm:text-xs",
                  }),
                ),
              !zipBase64 &&
                h(
                  "div",
                  { className: "flex flex-col gap-1" },
                  h(
                    "label",
                    {
                      htmlFor: "skills-mcp-extra-path",
                      className: "text-xs font-medium text-foreground",
                    },
                    "Optional supporting file path (e.g. references/notes.md)",
                  ),
                  h(P.Input, {
                    id: "skills-mcp-extra-path",
                    value: extraPath,
                    onChange: (e) => setExtraPath(e.target.value),
                    placeholder: "references/notes.md",
                    className: "h-8 font-mono text-base sm:text-xs",
                  }),
                  extraPath.trim() &&
                    h(P.Textarea, {
                      rows: 3,
                      value: extraContent,
                      onChange: (e) => setExtraContent(e.target.value),
                      placeholder: "Static UTF-8 reference file contents",
                      className: "font-mono text-base sm:text-xs",
                    }),
                ),
            ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h(
            "label",
            { htmlFor: "skills-mcp-skill-desc", className: "text-xs font-medium text-foreground" },
            "Description (optional)",
          ),
          h(P.Input, {
            id: "skills-mcp-skill-desc",
            value: description,
            onChange: (e) => setDescription(e.target.value),
            placeholder: "Short summary of when agents should use this skill",
            className: "h-8 text-base sm:text-xs",
          }),
        ),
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
              "data-testid": "add-skill-submit",
              disabled:
                busy || !name.trim() || (method === "source" && (offlineMode || !sourceUrl.trim())),
            },
            busy ? "Installing…" : "Install skill",
          ),
        ),
      ),
    );
  }

  function AddMcpModal({ open, onOpenChange, onAdded }) {
    const [name, setName] = useState("");
    const [kind, setKind] = useState("http_mcp");
    const [endpointUrl, setEndpointUrl] = useState("");
    const [commandText, setCommandText] = useState("");
    const [apiKey, setApiKey] = useState("");
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");

    const onSubmit = async (e) => {
      e.preventDefault();
      const cleanName = name.trim();
      if (!cleanName) return;
      setBusy(true);
      setErr("");
      try {
        const payload =
          kind === "stdio_mcp"
            ? {
                kind: "stdio_mcp",
                name: cleanName,
                command: parseCommandLine(commandText),
              }
            : {
                kind,
                name: cleanName,
                endpointUrl: endpointUrl.trim(),
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              };
        const res = await callPlugin(rt, "POST", "/v1/plugins/skills-mcp/entries", payload);
        onAdded(res.entry);
        setName("");
        setEndpointUrl("");
        setCommandText("");
        setApiKey("");
        onOpenChange(false);
      } catch (submitErr) {
        setErr(errMsg(submitErr));
      } finally {
        setBusy(false);
      }
    };

    const teacherOnly = kind === "stdio_mcp" || apiKey.trim().length > 0;

    return h(
      M.ResponsiveDialog,
      {
        open,
        onOpenChange,
        title: "Add MCP server",
        description:
          "Connect a read-only remote HTTP MCP or local Stdio MCP server, then enable individual tools. For web search, configure providers in Setup › Web.",
      },
      h(
        "form",
        {
          onSubmit: (e) => void onSubmit(e),
          "data-testid": "add-mcp-form",
          className: "flex flex-col gap-3",
        },
        err &&
          h(
            M.Callout,
            { tone: "wrong", className: "py-2" },
            h("span", { className: "text-xs" }, err),
          ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h(
            "label",
            { htmlFor: "skills-mcp-srv-name", className: "text-xs font-medium text-foreground" },
            "Server name",
          ),
          h(P.Input, {
            id: "skills-mcp-srv-name",
            "data-testid": "add-mcp-name",
            required: true,
            value: name,
            onChange: (e) => setName(e.target.value),
            placeholder: "e.g. arxiv-paper-search",
            className: "h-8 font-mono text-base sm:text-xs",
          }),
        ),
        h(
          "div",
          { className: "flex flex-col gap-1" },
          h("span", { className: "text-xs font-medium text-foreground" }, "Transport"),
          h(M.Segmented, {
            small: true,
            label: "MCP transport",
            chosen: kind,
            onChoose: (v) => {
              setKind(v);
              setErr("");
            },
            options: [
              { value: "http_mcp", label: "Remote HTTP" },
              { value: "stdio_mcp", label: "Local Stdio" },
            ],
          }),
        ),
        kind === "stdio_mcp"
          ? h(
              "div",
              { className: "flex flex-col gap-1" },
              h(
                "label",
                { htmlFor: "skills-mcp-srv-cmd", className: "text-xs font-medium text-foreground" },
                "Command & arguments (executed with shell: false)",
              ),
              h(P.Input, {
                id: "skills-mcp-srv-cmd",
                required: true,
                value: commandText,
                onChange: (e) => setCommandText(e.target.value),
                placeholder: "npx -y @org/my-mcp --read-only",
                className: "h-8 font-mono text-base sm:text-xs",
              }),
            )
          : h(
              rt.React.Fragment,
              null,
              h(
                "div",
                { className: "flex flex-col gap-1" },
                h(
                  "label",
                  {
                    htmlFor: "skills-mcp-srv-url",
                    className: "text-xs font-medium text-foreground",
                  },
                  "Public HTTPS endpoint URL",
                ),
                h(P.Input, {
                  id: "skills-mcp-srv-url",
                  required: true,
                  value: endpointUrl,
                  onChange: (e) => setEndpointUrl(e.target.value),
                  placeholder: "https://mcp.example.com/v1",
                  className: "h-8 font-mono text-base sm:text-xs",
                }),
              ),
              h(
                "div",
                { className: "flex flex-col gap-1" },
                h(
                  "label",
                  {
                    htmlFor: "skills-mcp-srv-key",
                    className: "text-xs font-medium text-foreground",
                  },
                  "API key / Bearer token (optional)",
                ),
                h(P.Input, {
                  id: "skills-mcp-srv-key",
                  type: "password",
                  value: apiKey,
                  onChange: (e) => setApiKey(e.target.value),
                  placeholder: "Stored sealed (AES-256-GCM)",
                  className: "h-8 font-mono text-base sm:text-xs",
                }),
              ),
            ),
        teacherOnly &&
          h(
            "p",
            { className: "text-xs text-muted-foreground" },
            "Local Stdio and secret-authenticated servers require explicit Owner approval and can only be enabled on ",
            h("strong", { className: "text-foreground" }, "Teacher"),
            ".",
          ),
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
              "data-testid": "add-mcp-submit",
              disabled:
                busy ||
                !name.trim() ||
                (kind === "stdio_mcp" ? !commandText.trim() : !endpointUrl.trim()),
            },
            busy ? "Adding…" : "Add server",
          ),
        ),
      ),
    );
  }

  return function SkillsMcpSetupSection() {
    const [entries, setEntries] = useState([]);
    const [legacyWebSearchIgnored, setLegacyWebSearchIgnored] = useState(0);
    const [offlineMode, setOfflineMode] = useState(false);
    const [approvals, setApprovals] = useState([]);
    const [loading, setLoading] = useState(true);
    const [addSkillOpen, setAddSkillOpen] = useState(false);
    const [addMcpOpen, setAddMcpOpen] = useState(false);
    const [expandedSkills, setExpandedSkills] = useState({});
    const [previewFile, setPreviewFile] = useState({});
    const [expandedMcps, setExpandedMcps] = useState({});
    const [testNotes, setTestNotes] = useState({});
    const [busyId, setBusyId] = useState("");
    const [notice, setNotice] = useState("");
    const [error, setError] = useState("");

    const loadAll = useCallback(async () => {
      try {
        const [data, appr] = await Promise.all([
          callPlugin(rt, "GET", "/v1/plugins/skills-mcp/entries"),
          fetchApprovals(rt),
        ]);
        setEntries(Array.isArray(data?.entries) ? data.entries : []);
        setLegacyWebSearchIgnored(Number(data?.legacyWebSearchIgnored ?? 0) || 0);
        setOfflineMode(Boolean(data?.offlineMode));
        setApprovals(appr);
        setError("");
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setLoading(false);
      }
    }, []);

    useEffect(() => {
      void loadAll();
    }, [loadAll]);

    const skills = entries.filter((e) => e.kind === "skill_package");
    const mcps = entries.filter((e) => e.kind !== "skill_package");

    const replaceEntry = (updated) => {
      setEntries((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
    };

    const onDeleteEntry = async (entry) => {
      setBusyId(entry.id);
      setError("");
      try {
        await callPlugin(
          rt,
          "DELETE",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}`,
        );
        setEntries((prev) => prev.filter((e) => e.id !== entry.id));
        setNotice(`Removed "${entry.name}".`);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onToggleEnabled = async (entry) => {
      setBusyId(entry.id);
      setError("");
      try {
        const res = await callPlugin(
          rt,
          "PATCH",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}`,
          { enabled: !entry.enabled },
        );
        replaceEntry(res.entry);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onTestEntry = async (entry) => {
      setBusyId(entry.id);
      setError("");
      try {
        const res = await callPlugin(
          rt,
          "POST",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}/test`,
          {},
        );
        if (res?.entry) replaceEntry(res.entry);
        setTestNotes((prev) => ({ ...prev, [entry.id]: res?.summary || "Connected" }));
        setExpandedMcps((prev) => ({ ...prev, [entry.id]: true }));
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onToggleTool = async (entry, toolName) => {
      setBusyId(entry.id);
      setError("");
      const cur = new Set(entry.enabledTools ?? []);
      if (cur.has(toolName)) cur.delete(toolName);
      else cur.add(toolName);
      try {
        const res = await callPlugin(
          rt,
          "PATCH",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}/tools`,
          { enabledTools: [...cur] },
        );
        replaceEntry(res.entry);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onSetAllTools = async (entry, action) => {
      setBusyId(entry.id);
      setError("");
      try {
        const res = await callPlugin(
          rt,
          "PATCH",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}/tools`,
          { action },
        );
        replaceEntry(res.entry);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onToggleRole = async (entry, roleId) => {
      if (isMcpRoleBlocked(entry, roleId)) return;
      setBusyId(entry.id);
      setError("");
      const cur = new Set(entry.roles ?? []);
      if (cur.has(roleId)) cur.delete(roleId);
      else cur.add(roleId);
      try {
        const res = await callPlugin(
          rt,
          "PATCH",
          `/v1/plugins/skills-mcp/entries/${encodeURIComponent(entry.id)}/roles`,
          { roles: [...cur] },
        );
        replaceEntry(res.entry);
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    const onToggleOwnerApproval = async (entry) => {
      setBusyId(entry.id);
      setError("");
      try {
        const approved = isEntryOwnerApproved(entry, approvals);
        const filtered = approvals.filter(
          (rec) => !(rec?.pluginName === PLUGIN_NAME && rec?.entryId === entry.id),
        );
        const nextList = approved
          ? filtered
          : [
              ...filtered,
              {
                pluginName: PLUGIN_NAME,
                entryId: entry.id,
                transport: entry.kind,
                targetHash: entry.targetHash,
                approvedBy: "owner",
                approvedAt: new Date().toISOString(),
              },
            ];
        const saved = await saveApprovals(rt, nextList);
        setApprovals(saved);
        setNotice(
          approved
            ? `Revoked Teacher approval for "${entry.name}".`
            : `Approved "${entry.name}" for Teacher.`,
        );
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setBusyId("");
      }
    };

    return h(
      "div",
      { className: "flex flex-col gap-6", "data-testid": "skills-mcp-setup-section" },
      h(
        "div",
        { className: "border-b border-border pb-3" },
        h("h2", { className: "text-base font-semibold text-foreground" }, "Skills & MCP"),
        h(
          "p",
          { className: "mt-1 text-xs text-muted-foreground" },
          "Manage static multi-file skill packages and read-only MCP servers, choose active tools per server, and set default access per agent role.",
        ),
      ),
      offlineMode &&
        h(
          M.Callout,
          { tone: "needs", className: "py-2" },
          h(
            "span",
            { className: "text-xs text-foreground" },
            "Offline mode is on — remote MCP servers are paused (0 outbound calls). Installed static skill packages stay active.",
          ),
        ),
      legacyWebSearchIgnored > 0 &&
        h(
          M.Callout,
          { tone: "neutral", className: "py-2" },
          h(
            "span",
            { className: "text-xs text-soft" },
            `${legacyWebSearchIgnored} legacy web_search entry row${legacyWebSearchIgnored === 1 ? " was" : "s were"} ignored safely. Configure web search and fetch providers in Setup › Web.`,
          ),
        ),
      error &&
        h(
          M.Callout,
          { tone: "wrong", className: "py-2" },
          h("span", { className: "text-xs font-medium text-wrong" }, error),
        ),
      notice &&
        h(
          M.Callout,
          { tone: "good", className: "py-2" },
          h("span", { className: "text-xs font-medium text-good" }, notice),
        ),

      // 1. Skills (multi-file static packages)
      h(
        "section",
        { className: "flex flex-col gap-3", "data-testid": "skills-list-section" },
        h(
          "div",
          { className: "flex flex-wrap items-center justify-between gap-2" },
          h(
            "div",
            null,
            h(
              "h3",
              { className: "text-sm font-semibold text-foreground" },
              `Skills (${skills.length})`,
            ),
            h(
              "p",
              { className: "text-xs text-muted-foreground" },
              "Verified static UTF-8 skill packages (",
              h("code", { className: "font-mono" }, "SKILL.md"),
              " plus references, templates, and non-executable scripts).",
            ),
          ),
          h(
            P.Button,
            {
              type: "button",
              size: "xs",
              variant: "outline",
              "data-testid": "add-skill-btn",
              onClick: () => setAddSkillOpen(true),
            },
            "+ Add skill",
          ),
        ),
        h(
          "div",
          {
            className:
              "divide-y divide-border overflow-hidden rounded-md border border-border bg-card",
          },
          loading
            ? h(
                "div",
                { className: "px-4 py-6 text-center text-xs text-muted-foreground" },
                "Loading skills…",
              )
            : skills.length === 0
              ? h(
                  "div",
                  { className: "px-4 py-6 text-center text-xs text-muted-foreground" },
                  "No skills installed yet.",
                )
              : skills.map((skill) => {
                  const expanded = Boolean(expandedSkills[skill.id]);
                  const selectedPath = previewFile[skill.id] || skill.files?.[0]?.path || "";
                  const activeFileObj = (skill.files ?? []).find((f) => f.path === selectedPath);
                  return h(
                    "div",
                    { key: skill.id, "data-testid": `skill-item-${skill.id}` },
                    h(
                      "div",
                      {
                        className:
                          "flex flex-col gap-2 px-4 py-3 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3",
                      },
                      h(
                        "div",
                        { className: "min-w-0 flex-1" },
                        h(
                          "div",
                          { className: "flex flex-wrap items-center gap-2" },
                          h(
                            "strong",
                            { className: "font-mono text-xs font-semibold text-foreground" },
                            skill.name,
                          ),
                          h(
                            "span",
                            { className: "font-mono text-xs text-quiet tabular-nums" },
                            `${(skill.files ?? []).length} files · ${formatBytes(skill.totalBytes)}`,
                          ),
                          skill.manifestSha256 &&
                            h(
                              "span",
                              { className: "font-mono text-xs text-quiet" },
                              `sha256:${skill.manifestSha256.slice(0, 10)}`,
                            ),
                        ),
                        skill.description &&
                          h("p", { className: "mt-1 text-muted-foreground" }, skill.description),
                        skill.source &&
                          h(
                            "div",
                            { className: "mt-1 font-mono text-xs break-all text-quiet" },
                            skill.source,
                          ),
                      ),
                      h(
                        "div",
                        { className: "flex flex-wrap items-center gap-2 sm:shrink-0" },
                        h(P.Switch, {
                          size: "sm",
                          "aria-label": `Toggle skill ${skill.name}`,
                          checked: Boolean(skill.enabled),
                          disabled: busyId === skill.id,
                          onCheckedChange: () => void onToggleEnabled(skill),
                        }),
                        h(
                          P.Button,
                          {
                            type: "button",
                            size: "xs",
                            variant: expanded ? "secondary" : "outline",
                            "data-testid": `skill-files-toggle-${skill.id}`,
                            onClick: () =>
                              setExpandedSkills((prev) => ({ ...prev, [skill.id]: !expanded })),
                          },
                          `Files (${(skill.files ?? []).length})`,
                        ),
                        h(
                          P.Button,
                          {
                            type: "button",
                            size: "xs",
                            variant: "ghost",
                            disabled: busyId === skill.id,
                            onClick: () => void onDeleteEntry(skill),
                            className: "text-muted-foreground hover:text-wrong",
                          },
                          "Remove",
                        ),
                      ),
                    ),
                    expanded &&
                      h(
                        "div",
                        {
                          "data-testid": `skill-files-list-${skill.id}`,
                          className: "border-t border-border bg-sidebar px-4 py-3 space-y-2",
                        },
                        h(
                          "div",
                          { className: "flex flex-wrap gap-2" },
                          (skill.files ?? []).map((f) =>
                            h(
                              P.Button,
                              {
                                key: f.path,
                                type: "button",
                                size: "xs",
                                variant: selectedPath === f.path ? "secondary" : "outline",
                                onClick: () =>
                                  setPreviewFile((prev) => ({ ...prev, [skill.id]: f.path })),
                              },
                              `${f.path} (${formatBytes(f.utf8Bytes)})`,
                            ),
                          ),
                        ),
                        activeFileObj &&
                          h(
                            "div",
                            { className: "space-y-1" },
                            activeFileObj.path.startsWith("scripts/") &&
                              h(
                                "div",
                                { className: "font-mono text-xs text-muted-foreground" },
                                "Read-only static reference text (scripts/ are never executed on Control or runners).",
                              ),
                            h(
                              "pre",
                              {
                                className:
                                  "max-h-60 overflow-auto rounded-sm border border-border bg-background p-2 font-mono text-xs whitespace-pre-wrap text-foreground",
                              },
                              activeFileObj.contentUtf8 || "(empty file)",
                            ),
                          ),
                      ),
                  );
                }),
        ),
      ),

      // 2. MCP Servers (with per-tool allowlist & Teacher approval)
      h(
        "section",
        { className: "flex flex-col gap-3", "data-testid": "mcp-list-section" },
        h(
          "div",
          { className: "flex flex-wrap items-center justify-between gap-2" },
          h(
            "div",
            null,
            h(
              "h3",
              { className: "text-sm font-semibold text-foreground" },
              `MCP Servers (${mcps.length})`,
            ),
            h(
              "p",
              { className: "text-xs text-muted-foreground" },
              "Read-only HTTP and Stdio MCP servers. Newly discovered tools default disabled until toggled on (web search now lives in Setup › Web).",
            ),
          ),
          h(
            P.Button,
            {
              type: "button",
              size: "xs",
              variant: "outline",
              "data-testid": "add-mcp-btn",
              onClick: () => setAddMcpOpen(true),
            },
            "+ Add MCP server",
          ),
        ),
        h(
          "div",
          {
            className:
              "divide-y divide-border overflow-hidden rounded-md border border-border bg-card",
          },
          mcps.length === 0
            ? h(
                "div",
                { className: "px-4 py-6 text-center text-xs text-muted-foreground" },
                "No MCP servers configured.",
              )
            : mcps.map((server) => {
                const expanded = Boolean(expandedMcps[server.id]);
                const discovered = server.discoveredTools ?? [];
                const enabledSet = new Set(server.enabledTools ?? []);
                const activeTools = discovered.filter(
                  (t) => enabledSet.has(t.name) && !isToolWriteOrDestructive(t),
                ).length;
                const pausedOffline = offlineMode && server.kind !== "stdio_mcp";
                const needsApproval = server.kind === "stdio_mcp" || server.usesSecrets;
                const approved = isEntryOwnerApproved(server, approvals);
                const endpointText =
                  server.kind === "stdio_mcp"
                    ? (server.command ?? []).join(" ")
                    : server.endpointUrl;

                return h(
                  "div",
                  { key: server.id, "data-testid": `mcp-item-${server.id}` },
                  h(
                    "div",
                    {
                      className:
                        "flex flex-col gap-2 px-4 py-3 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3",
                    },
                    h(
                      "div",
                      { className: "min-w-0 flex-1" },
                      h(
                        "div",
                        { className: "flex flex-wrap items-center gap-2" },
                        h(
                          "strong",
                          { className: "font-mono text-xs font-semibold text-foreground" },
                          server.name,
                        ),
                        h(
                          "span",
                          { className: "font-mono text-xs text-quiet" },
                          transportLabel(server),
                        ),
                        h(
                          M.Status,
                          { tone: pausedOffline ? "needs" : server.enabled ? "good" : "none" },
                          pausedOffline
                            ? "Offline paused"
                            : !server.enabled
                              ? "Disabled"
                              : `${activeTools}/${discovered.length} tools active`,
                        ),
                        needsApproval &&
                          h(
                            M.Status,
                            { tone: approved ? "good" : "needs" },
                            approved ? "Teacher approved" : "Teacher approval required",
                          ),
                      ),
                      h(
                        "div",
                        { className: "mt-1 font-mono text-xs break-all text-quiet" },
                        endpointText,
                      ),
                      testNotes[server.id] &&
                        h(
                          "div",
                          { className: "mt-1 font-mono text-xs text-good" },
                          testNotes[server.id],
                        ),
                    ),
                    h(
                      "div",
                      { className: "flex flex-wrap items-center gap-2 sm:shrink-0" },
                      h(P.Switch, {
                        size: "sm",
                        "aria-label": `Toggle server ${server.name}`,
                        checked: Boolean(server.enabled),
                        disabled: busyId === server.id,
                        onCheckedChange: () => void onToggleEnabled(server),
                      }),
                      needsApproval &&
                        h(
                          P.Button,
                          {
                            type: "button",
                            size: "xs",
                            variant: approved ? "secondary" : "outline",
                            disabled: busyId === server.id,
                            "data-testid": `mcp-approve-${server.id}`,
                            onClick: () => void onToggleOwnerApproval(server),
                          },
                          approved ? "Revoke approval" : "Approve for Teacher",
                        ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "xs",
                          variant: expanded ? "secondary" : "outline",
                          "data-testid": `mcp-tools-toggle-${server.id}`,
                          onClick: () =>
                            setExpandedMcps((prev) => ({ ...prev, [server.id]: !expanded })),
                        },
                        `Tools (${activeTools}/${discovered.length})`,
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "xs",
                          variant: "outline",
                          disabled: pausedOffline || busyId === server.id,
                          onClick: () => void onTestEntry(server),
                        },
                        "Test",
                      ),
                      h(
                        P.Button,
                        {
                          type: "button",
                          size: "xs",
                          variant: "ghost",
                          disabled: busyId === server.id,
                          onClick: () => void onDeleteEntry(server),
                          className: "text-muted-foreground hover:text-wrong",
                        },
                        "Remove",
                      ),
                    ),
                  ),
                  expanded &&
                    h(
                      "div",
                      {
                        "data-testid": `mcp-tools-panel-${server.id}`,
                        className: "border-t border-border bg-sidebar px-4 py-3",
                      },
                      h(
                        "div",
                        { className: "mb-2 flex items-center justify-between gap-2 text-xs" },
                        h(
                          "span",
                          { className: "font-semibold text-foreground" },
                          `Active tools on ${server.name}`,
                        ),
                        h(
                          "div",
                          { className: "flex items-center gap-3" },
                          h(
                            "button",
                            {
                              type: "button",
                              disabled: busyId === server.id || discovered.length === 0,
                              onClick: () => void onSetAllTools(server, "enable_all"),
                              className:
                                "text-xs text-muted-foreground hover:text-foreground hover:underline",
                            },
                            "Enable all",
                          ),
                          h(
                            "button",
                            {
                              type: "button",
                              disabled: busyId === server.id || discovered.length === 0,
                              onClick: () => void onSetAllTools(server, "disable_all"),
                              className:
                                "text-xs text-muted-foreground hover:text-foreground hover:underline",
                            },
                            "Disable all",
                          ),
                        ),
                      ),
                      discovered.length === 0
                        ? h(
                            "div",
                            { className: "py-2 text-xs text-muted-foreground" },
                            "No tools discovered yet. Click Test to run tools/list.",
                          )
                        : h(
                            "div",
                            { className: "divide-y divide-border" },
                            discovered.map((tool) => {
                              const blocked = isToolWriteOrDestructive(tool);
                              const active = !blocked && enabledSet.has(tool.name);
                              return h(
                                "div",
                                {
                                  key: tool.name,
                                  className: "flex items-center justify-between gap-3 py-2 text-xs",
                                },
                                h(
                                  "div",
                                  { className: "min-w-0 flex-1" },
                                  h(
                                    "div",
                                    { className: "flex flex-wrap items-center gap-2" },
                                    h(
                                      "span",
                                      { className: "font-mono font-semibold text-foreground" },
                                      tool.name,
                                    ),
                                    blocked &&
                                      h(
                                        "span",
                                        { className: "font-mono text-xs text-muted-foreground" },
                                        "Blocked · read-only tools only",
                                      ),
                                  ),
                                  tool.description &&
                                    h(
                                      "div",
                                      { className: "text-xs text-muted-foreground" },
                                      tool.description,
                                    ),
                                ),
                                h(P.Switch, {
                                  size: "sm",
                                  "aria-label": `Toggle ${tool.name} on ${server.name}`,
                                  "data-testid": `mcp-tool-switch-${server.id}-${tool.name}`,
                                  checked: active,
                                  disabled: blocked || busyId === server.id,
                                  onCheckedChange: () => void onToggleTool(server, tool.name),
                                }),
                              );
                            }),
                          ),
                    ),
                );
              }),
        ),
      ),

      // 3. Agent Role × Skill / MCP Access Matrix
      h(
        "section",
        { className: "flex flex-col gap-3", "data-testid": "agent-access-matrix-section" },
        h(
          "div",
          null,
          h("h3", { className: "text-sm font-semibold text-foreground" }, "Agent Access Matrix"),
          h(
            "p",
            { className: "text-xs text-muted-foreground" },
            "Default skills and MCP servers enabled for each agent role. Campaigns inherit these unless overridden in ",
            h("strong", { className: "text-foreground" }, "Campaigns › Advanced"),
            ".",
          ),
        ),
        h(
          "div",
          { className: "overflow-x-auto rounded-md border border-border bg-card" },
          h(
            "table",
            {
              "aria-label": "Agent role access matrix for skills and MCP servers",
              className: "w-full min-w-[640px] border-collapse text-left text-xs",
            },
            h(
              "thead",
              null,
              h(
                "tr",
                {
                  className:
                    "border-b border-border bg-surface-header text-xs text-muted-foreground",
                },
                h(
                  "th",
                  { scope: "col", className: "px-4 py-2 font-semibold" },
                  "Skill / MCP server",
                ),
                AGENT_ROLES.map((r) =>
                  h(
                    "th",
                    {
                      key: r.id,
                      scope: "col",
                      className: "w-24 px-2 py-2 text-center font-semibold",
                    },
                    r.label,
                  ),
                ),
              ),
            ),
            h(
              "tbody",
              { className: "divide-y divide-border" },
              h(
                "tr",
                { className: "bg-sidebar" },
                h(
                  "td",
                  {
                    colSpan: AGENT_ROLES.length + 1,
                    className:
                      "px-4 py-1.5 font-mono text-xs font-semibold text-muted-foreground uppercase",
                  },
                  "Skills",
                ),
              ),
              skills.map((skill) =>
                h(
                  "tr",
                  { key: skill.id, "data-testid": `matrix-row-${skill.id}` },
                  h(
                    "td",
                    { className: "px-4 py-2" },
                    h("span", { className: "font-mono font-medium text-foreground" }, skill.name),
                    h(
                      "span",
                      { className: "ml-2 font-mono text-xs text-quiet" },
                      `${(skill.files ?? []).length} files`,
                    ),
                  ),
                  AGENT_ROLES.map((role) =>
                    h(
                      "td",
                      { key: role.id, className: "px-2 py-2 text-center" },
                      h(
                        "div",
                        { className: "inline-flex items-center justify-center" },
                        h(P.Checkbox, {
                          "aria-label": `Enable ${skill.name} for ${role.label}`,
                          "data-testid": `bind-${skill.id}-${role.id}`,
                          checked: (skill.roles ?? []).includes(role.id),
                          disabled: busyId === skill.id,
                          onCheckedChange: () => void onToggleRole(skill, role.id),
                        }),
                      ),
                    ),
                  ),
                ),
              ),
              h(
                "tr",
                { className: "bg-sidebar" },
                h(
                  "td",
                  {
                    colSpan: AGENT_ROLES.length + 1,
                    className:
                      "px-4 py-1.5 font-mono text-xs font-semibold text-muted-foreground uppercase",
                  },
                  "MCP Servers",
                ),
              ),
              mcps.map((server) => {
                const discovered = server.discoveredTools ?? [];
                const enabledSet = new Set(server.enabledTools ?? []);
                const activeCount = discovered.filter(
                  (t) => enabledSet.has(t.name) && !isToolWriteOrDestructive(t),
                ).length;
                return h(
                  "tr",
                  { key: server.id, "data-testid": `matrix-row-${server.id}` },
                  h(
                    "td",
                    { className: "px-4 py-2" },
                    h("span", { className: "font-mono font-medium text-foreground" }, server.name),
                    h(
                      "span",
                      { className: "ml-2 font-mono text-xs text-quiet" },
                      `${activeCount}/${discovered.length} tools`,
                    ),
                  ),
                  AGENT_ROLES.map((role) => {
                    const blocked = isMcpRoleBlocked(server, role.id);
                    return h(
                      "td",
                      { key: role.id, className: "px-2 py-2 text-center" },
                      blocked
                        ? h(
                            "span",
                            {
                              title: mcpBlockReason(server, role.id),
                              className:
                                "inline-flex items-center justify-center text-muted-foreground",
                            },
                            lockIcon(h, "size-3.5"),
                            h("span", { className: "sr-only" }, `Blocked for ${role.label}`),
                          )
                        : h(
                            "div",
                            { className: "inline-flex items-center justify-center" },
                            h(P.Checkbox, {
                              "aria-label": `Enable ${server.name} for ${role.label}`,
                              "data-testid": `bind-${server.id}-${role.id}`,
                              checked: (server.roles ?? []).includes(role.id),
                              disabled: busyId === server.id,
                              onCheckedChange: () => void onToggleRole(server, role.id),
                            }),
                          ),
                    );
                  }),
                );
              }),
            ),
          ),
        ),
      ),

      h(AddSkillModal, {
        open: addSkillOpen,
        onOpenChange: setAddSkillOpen,
        offlineMode,
        onInstalled: (created) => {
          setEntries((prev) => [...prev, created]);
          setNotice(`Installed skill "${created.name}" (${(created.files ?? []).length} files).`);
        },
      }),
      h(AddMcpModal, {
        open: addMcpOpen,
        onOpenChange: setAddMcpOpen,
        onAdded: (created) => {
          setEntries((prev) => [...prev, created]);
          setExpandedMcps((prev) => ({ ...prev, [created.id]: true }));
          setNotice(`Added MCP server "${created.name}". Run Test to discover tools.`);
        },
      }),
    );
  };
}

function makeCampaignOverrideCard(rt) {
  const { createElement: h, useState, useEffect } = rt.React;
  const M = rt.magnesium.parts;
  const P = rt.magnesium.primitives;

  return function SkillsMcpCampaignOverrideCard(ctx) {
    const [entries, setEntries] = useState([]);
    const [loading, setLoading] = useState(true);

    const allExtensions = ctx?.extensions ?? ctx?.campaignExtensions ?? undefined;
    const onChangeAll = ctx?.onChangeExtensions ?? ctx?.onCampaignExtensionsChange;
    const currentOverride = allExtensions?.[PLUGIN_NAME];
    const overrideMode =
      Boolean(currentOverride) &&
      (currentOverride.inheritWorkspaceDefaults === false ||
        currentOverride.enabled === false ||
        Boolean(
          currentOverride.roleOverrides && Object.keys(currentOverride.roleOverrides).length > 0,
        ));

    useEffect(() => {
      let alive = true;
      void (async () => {
        try {
          const data = await callPlugin(rt, "GET", "/v1/plugins/skills-mcp/actions/list").catch(
            () => callPlugin(rt, "GET", "/v1/plugins/skills-mcp/entries"),
          );
          if (alive) setEntries(Array.isArray(data?.entries) ? data.entries : []);
        } catch {
          if (alive) setEntries([]);
        } finally {
          if (alive) setLoading(false);
        }
      })();
      return () => {
        alive = false;
      };
    }, []);

    const emitPluginOverride = (nextPluginOverride) => {
      if (typeof onChangeAll !== "function") return;
      const base = allExtensions && typeof allExtensions === "object" ? { ...allExtensions } : {};
      if (!nextPluginOverride) {
        delete base[PLUGIN_NAME];
      } else {
        base[PLUGIN_NAME] = nextPluginOverride;
      }
      onChangeAll(Object.keys(base).length > 0 ? base : undefined);
    };

    const skills = entries.filter((e) => e.kind === "skill_package" && e.enabled);
    const mcps = entries.filter((e) => e.kind !== "skill_package" && e.enabled);

    const effectiveFor = (entry, roleId) => {
      if (isMcpRoleBlocked(entry, roleId)) return false;
      if (!overrideMode) return (entry.roles ?? []).includes(roleId);
      const explicit = currentOverride?.roleOverrides?.[entry.id]?.[roleId];
      if (explicit !== undefined) return Boolean(explicit);
      if (currentOverride?.inheritWorkspaceDefaults === false) return false;
      return (entry.roles ?? []).includes(roleId);
    };

    const toggleOverrideSwitch = (checked) => {
      if (!checked) {
        emitPluginOverride(undefined);
        return;
      }
      const roleOverrides = {};
      for (const entry of [...skills, ...mcps]) {
        const map = {};
        for (const role of AGENT_ROLES) {
          if (!isMcpRoleBlocked(entry, role.id)) {
            map[role.id] = (entry.roles ?? []).includes(role.id);
          }
        }
        roleOverrides[entry.id] = map;
      }
      emitPluginOverride({
        enabled: true,
        inheritWorkspaceDefaults: false,
        roleOverrides,
      });
    };

    const toggleCell = (entry, roleId) => {
      if (isMcpRoleBlocked(entry, roleId)) return;
      const prevMap = currentOverride?.roleOverrides ?? {};
      const nextChecked = !effectiveFor(entry, roleId);
      emitPluginOverride({
        enabled: true,
        inheritWorkspaceDefaults: false,
        roleOverrides: {
          ...prevMap,
          [entry.id]: {
            ...(prevMap[entry.id] ?? {}),
            [roleId]: nextChecked,
          },
        },
      });
    };

    const summaryItems = [
      ...skills
        .map((s) => {
          const roles = AGENT_ROLES.filter((r) => effectiveFor(s, r.id)).map((r) => r.label);
          return roles.length > 0 ? `${s.name} (${roles.join(", ")})` : null;
        })
        .filter(Boolean),
      ...mcps
        .map((m) => {
          const roles = AGENT_ROLES.filter((r) => effectiveFor(m, r.id)).map((r) => r.label);
          const active = (m.enabledTools ?? []).length;
          const total = (m.discoveredTools ?? []).length;
          return roles.length > 0
            ? `${m.name} [${active}/${total} tools] (${roles.join(", ")})`
            : null;
        })
        .filter(Boolean),
    ];

    return h(
      "div",
      {
        "data-testid": "skills-mcp-campaign-advanced-slot",
        className: "flex flex-col gap-3 rounded-md border border-border bg-card p-3 text-xs",
      },
      h(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2" },
        h(
          "div",
          { className: "min-w-0 flex-1" },
          h("div", { className: "font-semibold text-foreground" }, "Skills & MCP access"),
          h(
            "div",
            { className: "mt-1 text-muted-foreground" },
            overrideMode
              ? "Overriding workspace defaults for this campaign."
              : "Inheriting workspace defaults from Setup › Skills & MCP.",
          ),
        ),
        h(
          "div",
          { className: "flex flex-wrap items-center gap-2" },
          overrideMode &&
            h(
              P.Button,
              {
                type: "button",
                size: "xs",
                variant: "outline",
                disabled: Boolean(ctx?.disabled),
                onClick: () => emitPluginOverride(undefined),
              },
              "Reset to workspace defaults",
            ),
          h(
            M.Act,
            {
              href: `#/setup/${SETUP_SLOT_ID}`,
              look: "plain",
              className: "h-7 px-2 text-xs",
            },
            "Edit defaults",
          ),
          h(
            "div",
            { className: "inline-flex items-center gap-1.5" },
            h(P.Switch, {
              size: "sm",
              "aria-label": "Override workspace Skills and MCP defaults for this campaign",
              checked: overrideMode,
              disabled: Boolean(ctx?.disabled),
              onCheckedChange: toggleOverrideSwitch,
            }),
            h("span", { className: "text-xs font-medium text-foreground" }, "Override"),
          ),
        ),
      ),
      loading
        ? h(
            "div",
            { className: "font-mono text-xs text-muted-foreground" },
            "Loading Skills & MCP defaults…",
          )
        : !overrideMode
          ? h(
              "div",
              { className: "font-mono text-xs text-muted-foreground" },
              summaryItems.length > 0
                ? summaryItems.join(" · ")
                : "None enabled in Setup › Skills & MCP",
            )
          : h(
              "div",
              { className: "overflow-x-auto rounded-sm border border-border" },
              h(
                "table",
                { className: "w-full min-w-[560px] border-collapse text-left text-xs" },
                h(
                  "thead",
                  null,
                  h(
                    "tr",
                    {
                      className:
                        "border-b border-border bg-surface-header text-xs text-muted-foreground",
                    },
                    h(
                      "th",
                      { scope: "col", className: "px-2 py-1.5 font-semibold" },
                      "Skill / MCP server",
                    ),
                    AGENT_ROLES.map((r) =>
                      h(
                        "th",
                        {
                          key: r.id,
                          scope: "col",
                          className: "px-2 py-1.5 text-center font-semibold",
                        },
                        r.label,
                      ),
                    ),
                  ),
                ),
                h(
                  "tbody",
                  { className: "divide-y divide-border" },
                  [...skills, ...mcps].map((entry) =>
                    h(
                      "tr",
                      { key: entry.id },
                      h(
                        "td",
                        { className: "px-2 py-1.5 font-mono font-medium text-foreground" },
                        entry.name,
                      ),
                      AGENT_ROLES.map((role) => {
                        const blocked = isMcpRoleBlocked(entry, role.id);
                        const checked = effectiveFor(entry, role.id);
                        return h(
                          "td",
                          { key: role.id, className: "px-2 py-1.5 text-center" },
                          blocked
                            ? h(
                                "span",
                                {
                                  title: mcpBlockReason(entry, role.id),
                                  className:
                                    "inline-flex items-center justify-center text-muted-foreground",
                                },
                                lockIcon(h, "size-3"),
                                h("span", { className: "sr-only" }, `Blocked for ${role.label}`),
                              )
                            : h(P.Checkbox, {
                                "aria-label": `Campaign override ${entry.name} for ${role.label}`,
                                checked,
                                disabled: Boolean(ctx?.disabled),
                                onCheckedChange: () => toggleCell(entry, role.id),
                              }),
                        );
                      }),
                    ),
                  ),
                ),
              ),
            ),
    );
  };
}

export function registerSkillsMcpUi(runtime) {
  const rt =
    runtime ?? (typeof window !== "undefined" ? window.__THERMITE_PLUGIN_RUNTIME__ : undefined);
  if (!rt) return () => {};

  const SetupSection = makeSetupSection(rt);
  const CampaignOverrideCard = makeCampaignOverrideCard(rt);

  const undoSetup = rt.registerSlot({
    id: SETUP_SLOT_ID,
    slot: "setup.section",
    label: "Skills & MCP",
    pluginName: PLUGIN_NAME,
    order: 40,
    width: "wide",
    render: (ctx) => rt.React.createElement(SetupSection, ctx),
  });

  const undoCampaign = rt.registerSlot({
    id: CAMPAIGN_SLOT_ID,
    slot: "campaign.advanced.section",
    label: "Skills & MCP access",
    pluginName: PLUGIN_NAME,
    order: 20,
    render: (ctx) => rt.React.createElement(CampaignOverrideCard, ctx),
  });

  return () => {
    undoSetup?.();
    undoCampaign?.();
  };
}

if (typeof window !== "undefined" && window.__THERMITE_PLUGIN_RUNTIME__) {
  registerSkillsMcpUi(window.__THERMITE_PLUGIN_RUNTIME__);
}
